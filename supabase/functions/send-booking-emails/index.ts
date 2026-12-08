import { createHash, timingSafeEqual } from "node:crypto";

type Slot = {
  room: string;
  date: string;
  start: string;
  end: string;
  title: string;
  booker: string;
  status: "approved" | "pending" | "conflict_pending";
};

type MailJob = {
  id: string;
  lease_id: string;
  kind: "requested" | "approved";
  recipient: string;
  items: Slot[];
};

const dateLabel = new Intl.DateTimeFormat("th-TH", { dateStyle: "long", timeZone: "UTC" });

function hash(value: string) {
  return createHash("sha256").update(value).digest();
}

function makeMail(job: MailJob, appUrl: URL) {
  const requested = job.kind === "requested";
  const link = new URL(appUrl);
  link.searchParams.set("view", requested ? "queue" : "history");
  const details = [...job.items]
    .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start))
    .map((slot) => {
      const date = dateLabel.format(new Date(slot.date + "T00:00:00Z"));
      const status = slot.status === "conflict_pending" ? "\nสถานะ: รอพิจารณาสลับห้อง" : "";
      return `${date} เวลา ${slot.start}–${slot.end} น.\nห้อง: ${slot.room}\nเรื่อง: ${slot.title}\nผู้จอง: ${slot.booker}${status}`;
    });
  const subject = requested ? "มีคำขอจองห้องประชุมใหม่" : "อนุมัติการจองห้องประชุมแล้ว";
  const action = requested ? "เปิดหน้าจัดการคิว" : "เปิดประวัติการจอง";
  return {
    id: job.id,
    lease: job.lease_id,
    to: job.recipient,
    subject,
    text: [subject, ...details, action + ": " + link.href].join("\n\n"),
  };
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

Deno.serve(async (request) => {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const workerToken = Deno.env.get("BOOKING_EMAIL_WORKER_TOKEN");
  if (!workerToken || workerToken.length < 32 || !timingSafeEqual(hash(request.headers.get("X-Booking-Email-Token") ?? ""), hash(workerToken))) {
    return new Response(null, { status: 401 });
  }
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const appUrl = URL.parse(Deno.env.get("BOOKING_APP_URL") ?? "");
  if (!url || !serviceKey || appUrl?.protocol !== "https:") {
    return Response.json({ error: "missing_configuration" }, { status: 500 });
  }

  async function rpc(name: string, args: object) {
    const response = await fetch(new URL("/rest/v1/rpc/" + name, url), {
      method: "POST",
      headers: { apikey: serviceKey!, Authorization: "Bearer " + serviceKey, "Content-Type": "application/json" },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Database request failed");
    }
    return response.status === 204 ? null : response.json();
  }

  const command = await request.json().catch(() => null);
  if (!command || typeof command !== "object") return Response.json({ error: "invalid_request" }, { status: 400 });
  try {
    if (command.action === "check") {
      return Response.json(await rpc("booking_email_queue_status", {}));
    }
    if (command.action === "claim") {
      const jobs: MailJob[] = await rpc("claim_booking_emails", {});
      return Response.json({ jobs: jobs.map((job) => makeMail(job, appUrl)) }, {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (typeof command.id === "string" && uuid.test(command.id)
      && typeof command.lease === "string" && uuid.test(command.lease)) {
      const args = { p_id: command.id, p_lease: command.lease };
      if (command.action === "begin") {
        return Response.json({ started: await rpc("begin_booking_email_delivery", args) });
      }
      if (command.action === "finish" && ["sent", "retry", "permanent"].includes(command.result)) {
        await rpc("finish_booking_email", { ...args, p_result: command.result });
        return Response.json({ ok: true });
      }
    }
    return Response.json({ error: "invalid_request" }, { status: 400 });
  } catch {
    return Response.json({ error: "database_request_failed" }, { status: 503 });
  }
});
