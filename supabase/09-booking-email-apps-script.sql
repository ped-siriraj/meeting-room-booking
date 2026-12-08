-- Run after 08-booking-email.sql. Installs the MailApp delivery guard.
begin;
alter table public.booking_email_outbox add column if not exists delivery_started_at timestamptz;

-- Stop the Resend schedule if this database previously used it.
do $$
begin
  if to_regclass('cron.job') is not null then
    if exists (select 1 from cron.job where jobname = 'send-booking-emails') then
      perform cron.unschedule('send-booking-emails');
    end if;
  end if;
end;
$$;

create or replace function public.claim_booking_emails()
returns table(id uuid, lease_id uuid, kind text, recipient text, items jsonb)
language plpgsql security definer set search_path = '' as $$
begin
  -- MailApp has no idempotency key. Never automatically resend after reaching it.
  update public.booking_email_outbox q
  set failed_at = clock_timestamp(),
    last_error = case when q.delivery_started_at is not null then 'delivery_unconfirmed' else 'retry_window_expired' end,
    lease_id = null, lease_until = null
  where q.sent_at is null and q.failed_at is null
    and (q.delivery_started_at is not null or q.started_at < now() - interval '23 hours')
    and (q.lease_until is null or q.lease_until <= now());

  return query with due as (
    select q.id from public.booking_email_outbox q
    where q.sent_at is null and q.failed_at is null and q.delivery_started_at is null and q.due_at <= now()
      and (q.lease_until is null or q.lease_until <= now())
    order by q.due_at, q.id limit 5 for update skip locked
  )
  update public.booking_email_outbox q
  set lease_id = gen_random_uuid(), lease_until = clock_timestamp() + interval '2 minutes',
    started_at = coalesce(q.started_at, clock_timestamp()), attempts = q.attempts + 1
  from due where q.id = due.id
  returning q.id, q.lease_id, q.kind, q.recipient, q.items;
end;
$$;

create or replace function public.begin_booking_email_delivery(p_id uuid, p_lease uuid)
returns boolean language sql security definer set search_path = '' as $$
  with started as (
    update public.booking_email_outbox q
    set delivery_started_at = clock_timestamp(), lease_until = clock_timestamp() + interval '10 minutes'
    where q.id = p_id and q.lease_id = p_lease and q.lease_until > now()
      and q.sent_at is null and q.failed_at is null and q.delivery_started_at is null
    returning q.id
  )
  select exists(select 1 from started);
$$;

create or replace function public.booking_email_queue_status()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'pending', count(*) filter (where sent_at is null and failed_at is null),
    'failed', count(*) filter (where failed_at is not null)
  )
  from public.booking_email_outbox;
$$;

revoke all on function public.begin_booking_email_delivery(uuid,uuid), public.booking_email_queue_status()
  from public, anon, authenticated, service_role;
grant execute on function public.begin_booking_email_delivery(uuid,uuid), public.booking_email_queue_status() to service_role;

notify pgrst, 'reload schema';
commit;
