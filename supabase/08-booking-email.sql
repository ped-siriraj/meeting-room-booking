-- Install after 07-calendar-booking-details.sql.
begin;

create table if not exists public.booking_email_settings (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false,
  admin_email text
);
insert into public.booking_email_settings(singleton) values (true) on conflict do nothing;

create table if not exists public.booking_email_outbox (
  id uuid primary key default gen_random_uuid(),
  event_key text not null unique,
  kind text not null check (kind in ('requested', 'approved')),
  recipient text not null,
  items jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  due_at timestamptz not null default clock_timestamp(),
  started_at timestamptz,
  attempts integer not null default 0,
  lease_id uuid,
  lease_until timestamptz,
  sent_at timestamptz,
  failed_at timestamptz,
  last_error text
);
create index if not exists booking_email_outbox_due on public.booking_email_outbox(due_at)
  where sent_at is null and failed_at is null;
alter table public.booking_email_settings enable row level security;
alter table public.booking_email_outbox enable row level security;
revoke all on public.booking_email_settings, public.booking_email_outbox from public, anon, authenticated, service_role;

create or replace function public.admin_get_booking_email_settings()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.require_booking_role(true);
  return (select jsonb_build_object('enabled', enabled, 'admin_email', admin_email)
    from public.booking_email_settings where singleton);
end;
$$;

create or replace function public.admin_save_booking_email_settings(p_enabled boolean, p_admin_email text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_email text := nullif(lower(btrim(p_admin_email)), '');
begin
  perform public.require_booking_role(true);
  if p_enabled is null then raise exception 'กรุณาระบุสถานะการแจ้งเตือน'; end if;
  if (p_enabled or v_email is not null) and not exists (
    select 1 from public.users u join auth.users a on a.id = u.id
    where u.role = 'admin' and lower(a.email) = v_email
  ) then raise exception 'กรุณาใช้อีเมลของบัญชีผู้ดูแลระบบที่มีอยู่'; end if;
  update public.booking_email_settings set enabled = p_enabled, admin_email = v_email where singleton;
end;
$$;

-- Deferred so the optional title added by submit_booking/admin_edit_booking is available.
create or replace function public.enqueue_booking_email()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_booking public.bookings%rowtype;
  v_recipient text;
  v_kind text;
  v_event_key text;
  v_item jsonb;
begin
  select * into v_booking from public.bookings where id = new.id;
  if not found then return null; end if;

  if tg_op = 'INSERT' then
    if v_booking.status not in ('pending', 'conflict_pending') then return null; end if;
    select s.admin_email into v_recipient from public.booking_email_settings s
    where s.singleton and s.enabled and exists (
      select 1 from public.users u join auth.users a on a.id = u.id
      where u.role = 'admin' and lower(a.email) = s.admin_email
    );
    v_kind := 'requested';
    v_event_key := concat('request/', v_booking.user_id, '/', v_booking.request_id);
  else
    if v_booking.status <> 'approved' then return null; end if;
    select v_booking.email into v_recipient from public.booking_email_settings where singleton and enabled;
    v_kind := 'approved';
    -- Group all slots for the same request and recipient approved in this transaction.
    v_event_key := concat('approval/', v_booking.user_id, '/', v_booking.request_id,
      '/', pg_current_xact_id(), '/', lower(v_recipient));
  end if;
  if v_recipient is null then return null; end if;

  select jsonb_build_object(
    'id', v_booking.id, 'room', r.name, 'date', v_booking.booking_date,
    'start', to_char(v_booking.start_time, 'HH24:MI'), 'end', to_char(v_booking.end_time, 'HH24:MI'),
    'title', coalesce(v_booking.display_title, v_booking.purpose_other, v_booking.purpose::text),
    'booker', v_booking.booker_name, 'status', v_booking.status
  ) into v_item from public.rooms r where r.id = v_booking.room_id;

  insert into public.booking_email_outbox as queued(event_key, kind, recipient, items)
  values (v_event_key, v_kind, v_recipient, jsonb_build_array(v_item))
  on conflict (event_key) do update set items = queued.items || excluded.items
  where queued.attempts = 0 and queued.recipient = excluded.recipient
    and not queued.items @> jsonb_build_array(jsonb_build_object('id', v_booking.id));
  return null;
end;
$$;

drop trigger if exists booking_email_on_request on public.bookings;
create constraint trigger booking_email_on_request after insert on public.bookings
deferrable initially deferred for each row
when (new.status in ('pending', 'conflict_pending')) execute function public.enqueue_booking_email();

drop trigger if exists booking_email_on_approval on public.bookings;
create constraint trigger booking_email_on_approval after update on public.bookings
deferrable initially deferred for each row
when (old.status is distinct from new.status and new.status = 'approved')
execute function public.enqueue_booking_email();

create or replace function public.claim_booking_emails()
returns table(id uuid, lease_id uuid, kind text, recipient text, items jsonb)
language plpgsql security definer set search_path = '' as $$
begin
  -- Bound retries within the provider's 24-hour idempotency window.
  update public.booking_email_outbox q
  set failed_at = clock_timestamp(), last_error = 'retry_window_expired', lease_id = null, lease_until = null
  where q.sent_at is null and q.failed_at is null and q.started_at < now() - interval '23 hours'
    and (q.lease_until is null or q.lease_until <= now());

  return query with due as (
    select q.id from public.booking_email_outbox q
    where q.sent_at is null and q.failed_at is null and q.due_at <= now()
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

create or replace function public.finish_booking_email(p_id uuid, p_lease uuid, p_result text)
returns void language sql security definer set search_path = '' as $$
  update public.booking_email_outbox q set
    sent_at = case when p_result = 'sent' then clock_timestamp() end,
    failed_at = case when p_result = 'permanent' then clock_timestamp() end,
    due_at = clock_timestamp() + make_interval(mins => least(60, 1 << least(q.attempts, 6))),
    last_error = case when p_result <> 'sent' then p_result end,
    lease_id = null, lease_until = null
  where q.id = p_id and q.lease_id = p_lease and p_result in ('sent', 'retry', 'permanent');
$$;

revoke all on function public.enqueue_booking_email(), public.admin_get_booking_email_settings(),
  public.admin_save_booking_email_settings(boolean,text), public.claim_booking_emails(),
  public.finish_booking_email(uuid,uuid,text) from public, anon, authenticated, service_role;
grant execute on function public.admin_get_booking_email_settings(),
  public.admin_save_booking_email_settings(boolean,text) to authenticated;
grant execute on function public.claim_booking_emails(), public.finish_booking_email(uuid,uuid,text) to service_role;

notify pgrst, 'reload schema';
commit;
