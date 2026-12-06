begin;

create or replace function public.calendar_booking_details(p_date date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.require_booking_role();
  if p_date is null or not isfinite(p_date) then
    raise exception 'วันที่ไม่ถูกต้อง';
  end if;

  return coalesce((
    select jsonb_agg(to_jsonb(detail) order by detail.start_time, detail.end_time, detail.id)
    from (
      select b.id, b.room_id, b.start_time, b.end_time, b.status, b.booker_name, b.phone,
        b.actual_user, coalesce(b.display_title, b.purpose_other, b.purpose::text) as title
      from public.bookings b
      where b.booking_date = p_date and b.status <> 'cancelled'
    ) detail
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.calendar_booking_details(date) from public, anon, authenticated;
grant execute on function public.calendar_booking_details(date) to authenticated;
notify pgrst, 'reload schema';
commit;
