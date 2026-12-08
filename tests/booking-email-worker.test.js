import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('Edge Function จำกัดคำสั่งและสร้างเนื้อหาอีเมลจากคิวในฐานข้อมูล', async (t) => {
  const env = {
    BOOKING_EMAIL_WORKER_TOKEN: 'fixture-worker-token-with-more-than-32-characters',
    SUPABASE_URL: 'https://database.example.test',
    SUPABASE_SERVICE_ROLE_KEY: 'fixture-server-role',
    BOOKING_APP_URL: 'https://site.example.test/rooms/',
  };
  const slot = { room: 'ห้องตัวอย่าง', date: '2099-03-02', start: '09:00', end: '10:00',
    title: 'ประชุมทดสอบ', booker: 'ผู้จองตัวอย่าง', status: 'conflict_pending' };
  const id = '00000000-0000-0000-0000-000000000001';
  const lease = '00000000-0000-0000-0000-000000000002';
  const jobs = [
    { id, lease_id: lease, kind: 'requested', recipient: 'admin@example.test', items: [slot] },
    { id, lease_id: lease, kind: 'approved', recipient: 'user@example.test', items: [{ ...slot, status: 'approved' }] },
  ];
  let handler;
  globalThis.Deno = { env: { get: (key) => env[key] }, serve: (fn) => { handler = fn; } };
  t.after(() => { delete globalThis.Deno; });
  const finished = [];
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.hostname, 'database.example.test');
    if (url.pathname.endsWith('/claim_booking_emails')) return Response.json(jobs);
    if (url.pathname.endsWith('/booking_email_queue_status')) return Response.json({ pending: 2, failed: 0 });
    const args = JSON.parse(options.body);
    assert.equal(args.p_id, id);
    assert.equal(args.p_lease, lease);
    if (url.pathname.endsWith('/begin_booking_email_delivery')) return Response.json(true);
    assert.ok(url.pathname.endsWith('/finish_booking_email'));
    finished.push(args.p_result);
    return new Response(null, { status: 204 });
  });
  await import('../supabase/functions/send-booking-emails/index.ts');
  const request = (body, token = env.BOOKING_EMAIL_WORKER_TOKEN) => handler(new Request('https://worker.example.test', {
    method: 'POST', headers: { 'X-Booking-Email-Token': token }, body: JSON.stringify(body),
  }));
  assert.equal((await request({ action: 'claim' }, 'bad-token')).status, 401);
  assert.equal((await request({ action: 'finish', id, lease, result: 'unsupported' })).status, 400);
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.deepEqual(await (await request({ action: 'check' })).json(), { pending: 2, failed: 0 });
  const { jobs: claimed } = await (await request({ action: 'claim' })).json();
  assert.deepEqual(claimed.map((item) => item.to), ['admin@example.test', 'user@example.test']);
  assert.match(claimed[0].text, /รอพิจารณาสลับห้อง/);
  assert.match(claimed[0].text, /rooms\/\?view=queue/);
  assert.match(claimed[1].text, /rooms\/\?view=history/);
  assert.deepEqual(await (await request({ action: 'begin', id, lease })).json(), { started: true });
  await request({ action: 'finish', id, lease, result: 'sent' });
  assert.deepEqual(finished, ['sent']);
});

test('Apps Script ใช้ MailApp หลังได้รับสิทธิ์ส่ง และไม่ส่งซ้ำเมื่อบันทึกผลขัดข้อง', async () => {
  const source = await readFile(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');
  const boundaries = [];
  const deliveries = [];
  const done = [];
  const jobs = [
    { id: 'skipped', lease: 'a', to: 'skip@example.test' },
    { id: 'sent', lease: 'b', to: 'admin@example.test' },
    { id: 'quota', lease: 'c', to: 'quota@example.test' },
  ].map((item) => ({ ...item, subject: 'ทดสอบ', text: 'รายละเอียดทดสอบ' }));
  let finishCalls = 0;
  const context = {
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => boundaries.push('unlocked') }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (key) => key === 'BOOKING_EMAIL_ENDPOINT'
      ? 'https://project.supabase.co/functions/v1/send-booking-emails' : 'fixture-worker-token-with-more-than-32-characters' }) },
    MailApp: { getRemainingDailyQuota: () => 1, sendEmail: (mail) => deliveries.push(mail.to) },
    Utilities: { sleep: () => {} },
    UrlFetchApp: { fetch: (_, input) => {
      const body = JSON.parse(input.payload);
      boundaries.push(body.action);
      if (body.action === 'claim') return response(200, { jobs });
      if (body.action === 'begin') return response(200, { started: body.id !== 'skipped' });
      if (body.id === 'sent' && ++finishCalls === 1) return response(503, {});
      done.push([body.id, body.result]);
      return response(200, { ok: true });
    } },
  };
  const response = (status, body) => ({ getResponseCode: () => status, getContentText: () => JSON.stringify(body) });
  runInNewContext(source + '\nsendQueuedBookingEmails();', context);
  assert.deepEqual(deliveries, ['admin@example.test']);
  assert.deepEqual(done, [['sent', 'sent'], ['quota', 'retry']]);
  assert.deepEqual(boundaries, ['claim', 'begin', 'begin', 'finish', 'finish', 'finish', 'unlocked']);
});
