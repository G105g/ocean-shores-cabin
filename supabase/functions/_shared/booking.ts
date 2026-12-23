// Pure helpers shared by create-checkout and stripe-webhook (no network, easy to test).

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Booking {
  id: string | number;
  name: string | null;
  email: string | null;
  check_in: string | null; // YYYY-MM-DD
  check_out: string | null;
  stay_nights: number | null;
  stay_months: number | null;
  guests: number | null;
  status: string | null;
  pay_token: string;
  amount_due_cents: number | null;
  monthly_cents: number | null;
  billing: 'upfront' | 'monthly' | null;
  currency: string | null;
  payment_status: string;
  paid_cents: number;
  months_paid: number;
  stripe_checkout_session_id: string | null;
  stripe_subscription_id: string | null;
  checkout_count: number;
  last_checkout_at: string | null;
  deal_note?: string | null;
  offer_expires_at?: string | null;
}

export const BOOKING_COLUMNS =
  'id,name,email,check_in,check_out,stay_nights,stay_months,guests,status,pay_token,' +
  'amount_due_cents,monthly_cents,billing,currency,payment_status,paid_cents,months_paid,' +
  'stripe_checkout_session_id,stripe_subscription_id,checkout_count,last_checkout_at,deal_note,offer_expires_at';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function parseDay(s: string): { y: number; m: number; d: number } {
  const [y, m, d] = s.slice(0, 10).split('-').map(Number);
  return { y, m: m - 1, d: d || 1 };
}

export function nightsOf(b: Pick<Booking, 'stay_nights' | 'check_in' | 'check_out'>): number {
  if (b.stay_nights && b.stay_nights > 0) return b.stay_nights;
  if (b.check_in && b.check_out) {
    const a = parseDay(b.check_in), c = parseDay(b.check_out);
    return Math.round((Date.UTC(c.y, c.m, c.d) - Date.UTC(a.y, a.m, a.d)) / 864e5);
  }
  return 0;
}

/** "Jan 2027 – Mar 2027 (3 months)" or "Apr 10 – Apr 13, 2027 (3 nights)" */
export function stayText(b: Pick<Booking, 'stay_months' | 'stay_nights' | 'check_in' | 'check_out'>): string {
  if (!b.check_in) return 'Your stay';
  const s = parseDay(b.check_in);
  const months = b.stay_months ?? 0;
  if (months > 0) {
    const endIdx = s.m + months - 1;
    const e = { y: s.y + Math.floor(endIdx / 12), m: endIdx % 12 };
    const from = `${MONTHS[s.m]} ${s.y}`;
    const to = `${MONTHS[e.m]} ${e.y}`;
    return `${months === 1 ? from : `${from} – ${to}`} (${months} month${months === 1 ? '' : 's'})`;
  }
  const n = nightsOf(b);
  if (!b.check_out) return `From ${MONTHS[s.m]} ${s.d}, ${s.y}`;
  const e = parseDay(b.check_out);
  return `${MONTHS[s.m]} ${s.d} – ${MONTHS[e.m]} ${e.d}, ${e.y} (${n} night${n === 1 ? '' : 's'})`;
}

export function maskEmail(email: string | null): string {
  if (!email || !email.includes('@')) return '';
  const [u, d] = email.split('@');
  return `${u.slice(0, 1)}${'•'.repeat(Math.max(1, Math.min(u.length - 1, 4)))}@${d}`;
}

export function isFullyPaid(b: Pick<Booking, 'payment_status'>): boolean {
  return b.payment_status === 'paid';
}

/** Per-month charge for monthly billing; falls back to an even split of the locked total. */
export function monthlyChargeCents(b: Pick<Booking, 'monthly_cents' | 'amount_due_cents' | 'stay_months'>): number {
  const months = b.stay_months ?? 0;
  if (b.monthly_cents && months > 0 && b.monthly_cents * months === b.amount_due_cents) return b.monthly_cents;
  return months > 0 && b.amount_due_cents ? Math.round(b.amount_due_cents / months) : 0;
}

export function usesMonthlyBilling(b: Pick<Booking, 'billing' | 'stay_months'>): boolean {
  return b.billing === 'monthly' && (b.stay_months ?? 0) >= 2;
}

/** What the pay page is allowed to show (no internal IDs). */
export function bookingView(b: Booking) {
  return {
    firstName: (b.name ?? '').trim().split(/\s+/)[0] || 'there',
    emailHint: maskEmail(b.email),
    stay: stayText(b),
    guests: b.guests ?? null,
    currency: b.currency ?? 'usd',
    amountDueCents: b.amount_due_cents,
    billing: usesMonthlyBilling(b) ? 'monthly' : 'upfront',
    months: b.stay_months ?? null,
    monthlyCents: usesMonthlyBilling(b) ? monthlyChargeCents(b) : null,
    paymentStatus: b.payment_status,
    monthsPaid: b.months_paid,
    dealNote: b.deal_note ?? null,
    offerExpiresAt: b.offer_expires_at ?? null,
  };
}

/**
 * Adds n calendar months to a unix timestamp the way Stripe advances a monthly billing period:
 * same day-of-month and time (UTC), clamped to the last day of shorter months.
 */
export function addMonthsClamped(unixSeconds: number, n: number): number {
  const d = new Date(unixSeconds * 1000);
  const day = d.getUTCDate();
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1,
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  const dim = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(day, dim));
  return Math.floor(t.getTime() / 1000);
}

/** End a monthly subscription one hour before the renewal that would start month n+1. */
export function subscriptionCancelAt(billingCycleAnchor: number, months: number): number {
  return addMonthsClamped(billingCycleAnchor, months) - 3600;
}

/** The host's offer window has passed and nothing has been paid yet. */
export function offerExpired(b: Pick<Booking, 'offer_expires_at' | 'paid_cents'>, now = Date.now()): boolean {
  return !!b.offer_expires_at && !(b.paid_cents > 0) && now > new Date(b.offer_expires_at).getTime();
}

/** Too many payment attempts in a day for one booking → refuse (protects against card testing). */
export function overAttemptLimit(b: Pick<Booking, 'checkout_count' | 'last_checkout_at'>, now = Date.now(), max = 20): boolean {
  if (!b.last_checkout_at) return false;
  const fresh = now - new Date(b.last_checkout_at).getTime() < 24 * 3600 * 1000;
  return fresh && b.checkout_count >= max;
}
