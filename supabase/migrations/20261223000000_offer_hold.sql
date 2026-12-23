-- Pay links stay open for a set number of days (default 10) after the host confirms or makes an offer.
-- After that the pay page says the offer expired; confirming again (or "Reopen" in the host desk) restarts the clock.
alter table public.rates    add column if not exists offer_hold_days integer not null default 10;
alter table public.bookings add column if not exists offer_expires_at timestamptz;

create or replace function public.osc_lock_amount()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  q            record;
  v_months     integer;
  v_nights     integer;
  billing_pref text;
  hold_days    integer;
begin
  if new.status = 'confirmed' and coalesce(new.payment_status, 'unpaid') = 'unpaid' then
    v_months := nullif(new.stay_months, 0);
    if new.amount_due_cents is null then          -- no custom deal: lock today's price
      v_nights := coalesce(nullif(new.stay_nights, 0),
                           case when new.check_in is not null and new.check_out is not null
                                then new.check_out::date - new.check_in::date end);
      select * into q from public.osc_quote(v_months, v_nights);
      new.amount_due_cents := q.total_cents;
      new.monthly_cents    := q.monthly_cents;
    end if;
    if new.billing is null then
      if coalesce(v_months, 0) >= 2 then
        select multi_month_billing into billing_pref from public.rates where id = 1;
        new.billing := coalesce(billing_pref, 'monthly');
      else
        new.billing := 'upfront';
      end if;
    end if;
    -- (re)start the hold window every time the stay is confirmed
    select offer_hold_days into hold_days from public.rates where id = 1;
    new.offer_expires_at := now() + make_interval(days => greatest(coalesce(hold_days, 10), 1));
  end if;
  return new;
end $$;
revoke all on function public.osc_lock_amount() from public, anon, authenticated;

-- Offers already sent get the 10 days from when they were made.
update public.bookings set offer_expires_at = created_at + interval '10 days'
 where status = 'confirmed' and payment_status = 'unpaid' and offer_expires_at is null;
