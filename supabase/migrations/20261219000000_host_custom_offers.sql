-- Let the signed-in host create custom offers (a booking made straight from the host desk).
-- The host could already read, update and delete bookings; this adds insert.
drop policy if exists bookings_host_insert on public.bookings;
create policy bookings_host_insert on public.bookings
  for insert to authenticated with check (true);
