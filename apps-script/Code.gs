function checkBookingEmailSetup() {
  const status = callBookingQueue_(bookingEmailSettings_(), { action: 'check' });
  console.log('เชื่อมต่อคิวอีเมลได้ รอส่ง %s รายการ ส่งไม่สำเร็จ %s รายการ โควตาผู้รับที่เหลือวันนี้ %s',
    status.pending, status.failed, MailApp.getRemainingDailyQuota());
}

function sendQueuedBookingEmails() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const settings = bookingEmailSettings_();
    let quota = MailApp.getRemainingDailyQuota();
    if (quota <= 0) return;

    const { jobs } = callBookingQueue_(settings, { action: 'claim' });
    for (const job of jobs) {
      const reference = { id: job.id, lease: job.lease };
      if (quota <= 0) {
        finishBookingEmail_(settings, reference, 'retry');
        continue;
      }
      if (!callBookingQueue_(settings, { action: 'begin', ...reference }).started) continue;
      let result = 'sent';
      try {
        quota--;
        MailApp.sendEmail({ to: job.to, subject: job.subject, body: job.text, name: 'ระบบจองห้องประชุม' });
      } catch {
        // MailApp cannot confirm whether a failed call reached the mail system.
        // Retain the outbox record for review without sending a possible duplicate.
        result = 'permanent';
        console.warn('MailApp แจ้งข้อผิดพลาด ตรวจรายการคิว %s', job.id);
      }
      finishBookingEmail_(settings, reference, result);
    }
  } finally {
    lock.releaseLock();
  }
}

function bookingEmailSettings_() {
  const properties = PropertiesService.getScriptProperties();
  const endpoint = properties.getProperty('BOOKING_EMAIL_ENDPOINT');
  const token = properties.getProperty('BOOKING_EMAIL_WORKER_TOKEN');
  if (!endpoint || !/^https:\/\/[a-z0-9]+\.supabase\.co\/functions\/v1\/send-booking-emails$/.test(endpoint)
    || !token || token.length < 32) {
    throw new Error('ตรวจ BOOKING_EMAIL_ENDPOINT และ BOOKING_EMAIL_WORKER_TOKEN ใน Script properties');
  }
  return { endpoint, token };
}

function callBookingQueue_(settings, body) {
  const response = UrlFetchApp.fetch(settings.endpoint, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Booking-Email-Token': settings.token },
    payload: JSON.stringify(body),
    followRedirects: false,
    muteHttpExceptions: true,
  });
  const status = response.getResponseCode();
  if (status !== 200) throw new Error('ตัวเชื่อมคิวอีเมลตอบ HTTP ' + status);
  return JSON.parse(response.getContentText());
}

function finishBookingEmail_(settings, reference, result) {
  const command = { action: 'finish', ...reference, result };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      callBookingQueue_(settings, command);
      return;
    } catch (error) {
      if (attempt === 2) throw error;
      Utilities.sleep(500 * (attempt + 1));
    }
  }
}
