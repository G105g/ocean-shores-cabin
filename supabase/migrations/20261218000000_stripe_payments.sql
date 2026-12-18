-- OceanShoresCabin · Stripe payments
-- Run once in Supabase → SQL Editor → New query → paste → Run. Safe to re-run.
--
-- What it adds:
--   rates     : long_stay_discount (extra % off for 2+ month stays, default 0)
--               multi_month_billing ('monthly' = auto-charge each month, 'upfront' = whole stay at once)
--   bookings  : pay_token (secret part of the guest's pay link), locked amount, payment status, Stripe IDs
--   booking_payments : ledger of every payment / refund / dispute (written only by the webhook)
--   stripe_events    : log of processed Stripe webhook events (dedupe)
--   functions : osc_quote, osc_lock_amount (trigger), osc_record_payment, osc_block_stay

begin;

-- ───────────────────────── 1. rates ─────────────────────────
alter table public.rates
  add column if not exists long_stay_discount  numeric not null default 0,
  add column if not exists multi_month_billing text    not null default 'monthly';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'rates_long_stay_discount_chk') then
    alter table public.rates add constraint rates_long_stay_discount_chk
      check (long_stay_discount >= 0 and long_stay_discount < 0.9);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'rates_multi_month_billing_chk') then
    alter table public.rates add constraint rates_multi_month_billing_chk
      check (multi_month_billing in ('monthly', 'upfront'));
  end if;
end $$;

-- ───────────────────────── 2. bookings ─────────────────────────
alter table public.bookings
  add column if not exists pay_token                  uuid        not null default gen_random_uuid(),
  add column if not exists amount_due_cents           integer,
  add column if not exists monthly_cents              integer,
  add column if not exists billing                    text,
  add column if not exists currency                   text        not null default 'usd',
  add column if not exists payment_status             text        not null default 'unpaid',
  add column if not exists paid_cents                 integer     not null default 0,
  add column if not exists months_paid                integer     not null default 0,
  add column if not exists paid_at                    timestamptz,
  add column if not exists stripe_checkout_session_id text,
  add column if not exists stripe_payment_intent_id   text,
  add column if not exists stripe_subscription_id     text,
  add column if not exists stripe_customer_id         text,
  add column if not exists checkout_count             integer     not null default 0,
  add column if not exists last_checkout_at           timestamptz,
  add column if not exists deal_note                  text;          -- custom deal message shown to the guest

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'bookings_billing_chk') then
    alter table public.bookings add constraint bookings_billing_chk
      check (billing is null or billing in ('upfront', 'monthly'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'bookings_payment_status_chk') then
    alter table public.bookings add constraint bookings_payment_status_chk
      check (payment_status in ('unpaid', 'processing', 'partially_paid', 'paid', 'past_due',
                                'failed', 'refunded', 'disputed', 'canceled'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'bookings_amount_due_chk') then
    alter table public.bookings add constraint bookings_amount_due_chk
      check (amount_due_cents is null or amount_due_cents >= 0);
  end if;
end $$;

create unique index if not exists bookings_pay_token_key     on public.bookings (pay_token);
create index        if not exists bookings_stripe_session_idx on public.bookings (stripe_checkout_session_id);
create index        if not exists bookings_stripe_sub_idx     on public.bookings (stripe_subscription_id);
create index        if not exists bookings_stripe_pi_idx      on public.bookings (stripe_payment_intent_id);
create index        if not exists bookings_stripe_cus_idx     on public.bookings (stripe_customer_id);

-- ───────────────────────── 3. payments ledger + event log ─────────────────────────
-- booking_id copies the type of bookings.id (uuid or bigint), whichever your table uses.
do $$
declare id_type text;
begin
  select format_type(a.atttypid, a.atttypmod) into id_type
    from pg_attribute a
   where a.attrelid = 'public.bookings'::regclass and a.attname = 'id' and not a.attisdropped;
  if id_type is null then
    raise exception 'public.bookings.id not found';
  end if;
  if to_regclass('public.booking_payments') is null then
    execute format($f$
      create table public.booking_payments (
        id               bigint generated always as identity primary key,
        booking_id       %s references public.bookings (id) on delete set null,
        stripe_object_id text        not null unique,   -- pi_…, in_…, ch_… (refunds), dp_…/du_… (disputes)
        kind             text        not null check (kind in ('payment', 'invoice', 'refund', 'dispute')),
        amount_cents     integer     not null,          -- negative for refunds and disputes
        currency         text        not null default 'usd',
        created_at       timestamptz not null default now()
      )$f$, id_type);
  end if;
end $$;

create index if not exists booking_payments_booking_idx on public.booking_payments (booking_id);

create table if not exists public.stripe_events (
  id          text primary key,
  type        text not null,
  received_at timestamptz not null default now()
);

-- Only the Edge Functions (service role) touch these two tables.
alter table public.booking_payments enable row level security;
alter table public.stripe_events    enable row level security;
revoke all on public.booking_payments from anon, authenticated;
revoke all on public.stripe_events    from anon, authenticated;

-- ───────────────────────── 4. pricing (single source of truth) ─────────────────────────
-- Monthly: per-month price = monthly_base × (1 − long_stay_discount if 2+ months), rounded to the cent.
-- Nightly: nights × nightly_base.
create or replace function public.osc_quote(p_months integer, p_nights integer)
returns table (total_cents integer, monthly_cents integer)
language plpgsql stable security definer set search_path = public as $$
declare
  r record;
  per_month integer;
begin
  select monthly_base::numeric                     as mb,
         nightly_base::numeric                     as nb,
         coalesce(long_stay_discount, 0)::numeric  as lsd
    into r
    from public.rates where id = 1;
  if not found then
    raise exception 'rates row id = 1 is missing';
  end if;

  if coalesce(p_months, 0) > 0 then
    per_month := round(r.mb * 100 * (1 - case when p_months >= 2 then r.lsd else 0 end))::integer;
    return query select per_month * p_months, per_month;
  elsif coalesce(p_nights, 0) > 0 then
    return query select round(r.nb * 100)::integer * p_nights, null::integer;
  else
    return query select 0, null::integer;
  end if;
end $$;

-- When the host marks a request "confirmed", lock in today's price unless a custom deal amount is already set.
create or replace function public.osc_lock_amount()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  q            record;
  v_months     integer;
  v_nights     integer;
  billing_pref text;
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
  end if;
  return new;
end $$;

drop trigger if exists osc_lock_amount on public.bookings;
create trigger osc_lock_amount
  before insert or update of status on public.bookings
  for each row execute function public.osc_lock_amount();

-- ───────────────────────── 5. called by the stripe-webhook function ─────────────────────────
-- Records one ledger line (idempotent per Stripe object) and recomputes the booking's payment summary.
create or replace function public.osc_record_payment(
  p_pay_token    uuid,
  p_object_id    text,
  p_kind         text,
  p_amount_cents integer,
  p_currency     text default 'usd')
returns void
language plpgsql security definer set search_path = public as $$
declare
  b        record;
  v_paid   integer;
  v_months integer;
  v_disp   boolean;
  v_refund boolean;
begin
  select * into b from public.bookings where pay_token = p_pay_token for update;
  if not found then
    raise exception 'no booking for pay token %', p_pay_token;
  end if;

  insert into public.booking_payments (booking_id, stripe_object_id, kind, amount_cents, currency)
  values (b.id, p_object_id, p_kind, p_amount_cents, coalesce(p_currency, 'usd'))
  on conflict (stripe_object_id) do update set amount_cents = excluded.amount_cents;

  select coalesce(sum(amount_cents), 0),
         count(*) filter (where kind in ('payment', 'invoice') and amount_cents > 0),
         bool_or(kind = 'dispute' and amount_cents < 0),
         bool_or(kind = 'refund'  and amount_cents < 0)
    into v_paid, v_months, v_disp, v_refund
    from public.booking_payments
   where booking_id = b.id;

  update public.bookings
     set paid_cents     = v_paid,
         months_paid    = case when billing = 'monthly' then v_months else months_paid end,
         paid_at        = coalesce(paid_at, case when v_paid > 0 then now() end),
         payment_status = case
           when coalesce(v_disp, false)                                then 'disputed'
           when v_paid <= 0 and coalesce(v_refund, false)              then 'refunded'
           when v_paid > 0 and v_paid >= coalesce(amount_due_cents, 0) then 'paid'
           when v_paid > 0                                             then 'partially_paid'
           else payment_status
         end
   where id = b.id;
end $$;

-- Blocks the stay's dates on the public calendar once it is paid (skips dates already blocked).
create or replace function public.osc_block_stay(p_pay_token uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  b  record;
  i  integer;
  m  text;
  n  integer;
begin
  select * into b from public.bookings where pay_token = p_pay_token;
  if not found or b.check_in is null then
    return;
  end if;

  if coalesce(b.stay_months, 0) > 0 then
    for i in 0 .. b.stay_months - 1 loop
      m := to_char(date_trunc('month', b.check_in::date) + make_interval(months => i), 'YYYY-MM');
      insert into public.blocked_months (ym)
      select m where not exists (select 1 from public.blocked_months where ym::text = m);
    end loop;
  else
    n := greatest(coalesce(nullif(b.stay_nights, 0), b.check_out::date - b.check_in::date, 1), 1);
    insert into public.blocked_nights (day, nights)
    select b.check_in::date, n
     where not exists (select 1 from public.blocked_nights where day::text = b.check_in::date::text);
  end if;
end $$;

-- Lock the helper functions down: the browser may read quotes, only the server may write.
-- (Supabase grants new functions to anon/authenticated by default, so revoke from them explicitly.)
revoke all on function public.osc_quote(integer, integer)                           from public;
revoke all on function public.osc_record_payment(uuid, text, text, integer, text)   from public, anon, authenticated;
revoke all on function public.osc_block_stay(uuid)                                  from public, anon, authenticated;
revoke all on function public.osc_lock_amount()                                     from public, anon, authenticated;
grant execute on function public.osc_quote(integer, integer)                         to anon, authenticated, service_role;
grant execute on function public.osc_record_payment(uuid, text, text, integer, text) to service_role;
grant execute on function public.osc_block_stay(uuid)                                to service_role;

commit;
