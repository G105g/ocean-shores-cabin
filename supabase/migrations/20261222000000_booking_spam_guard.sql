-- Stop spam bots from filling the guest-requests list.
-- Bots fill a hidden "website" field, use random-letter names, and repeat themselves.
begin;

-- The site only uses create_booking(); nobody needs to insert into bookings directly as anon.
drop policy if exists bookings_anon_ins on public.bookings;

drop function if exists public.create_booking(text, text, date, date, integer, integer, integer, text);

create or replace function public.create_booking(
  p_name text, p_email text, p_check_in date, p_check_out date,
  p_stay_months integer, p_stay_nights integer, p_guests integer, p_message text,
  p_website text default null)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id    uuid;
  v_email text := lower(trim(coalesce(p_email, '')));
begin
  -- Honeypot: people never see or fill this field. Pretend it worked so bots don't adapt.
  if coalesce(trim(p_website), '') <> '' then
    return null;
  end if;
  if p_name is null or length(trim(p_name)) < 2 or length(p_name) > 80 then
    raise exception 'bad name';
  end if;
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or length(v_email) > 120 then
    raise exception 'bad email';
  end if;
  -- Bot-style names: one long word of random letters with lots of capitals (e.g. "LsghJUkYMmhVscQtqmSKaJ").
  -- Dropped quietly; real names have spaces or normal capitalisation.
  if trim(p_name) !~ '\s' and length(trim(p_name)) >= 15
     and length(regexp_replace(substr(trim(p_name), 2), '[^A-Z]', '', 'g')) >= 6 then
    return null;
  end if;
  -- Dates are optional (guests may just have a question), but must make sense when given.
  if p_check_in is not null and p_check_in < current_date - 1 then
    raise exception 'those dates have passed';
  end if;
  if p_check_out is not null and p_check_out <= p_check_in then
    raise exception 'check-out must be after check-in';
  end if;
  -- Same person sending again within 10 minutes: keep the first request only.
  select id into v_id from public.bookings
   where lower(email) = v_email and created_at > now() - interval '10 minutes'
   order by created_at limit 1;
  if found then
    return v_id;
  end if;
  -- Flood guard: at most 30 new requests per hour across the whole site.
  if (select count(*) from public.bookings where created_at > now() - interval '1 hour') >= 30 then
    raise exception 'too many requests, try again later';
  end if;

  insert into public.bookings (name, email, check_in, check_out, stay_months, stay_nights, guests, message)
  values (trim(p_name), v_email, p_check_in, p_check_out,
          nullif(least(greatest(coalesce(p_stay_months, 0), 0), 24), 0),
          nullif(least(greatest(coalesce(p_stay_nights, 0), 0), 365), 0),
          least(greatest(coalesce(p_guests, 2), 1), 8),
          left(p_message, 2000))
  returning id into v_id;
  return v_id;
end $$;

revoke all on function public.create_booking(text, text, date, date, integer, integer, integer, text, text) from public;
grant execute on function public.create_booking(text, text, date, date, integer, integer, integer, text, text) to anon, authenticated;

commit;
