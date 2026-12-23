import { deepStrictEqual as assertEquals } from 'node:assert';
import { addMonthsClamped, bookingView, monthlyChargeCents, offerExpired, overAttemptLimit, stayText, subscriptionCancelAt, usesMonthlyBilling } from '../_shared/booking.ts';

const ts = (s: string) => Math.floor(Date.parse(s) / 1000);
const iso = (n: number) => new Date(n * 1000).toISOString();

Deno.test('stay text', () => {
  assertEquals(stayText({ stay_months: 3, stay_nights: null, check_in: '2026-11-01', check_out: null }), 'Nov 2026 – Jan 2027 (3 months)');
  assertEquals(stayText({ stay_months: 1, stay_nights: null, check_in: '2027-01-01', check_out: null }), 'Jan 2027 (1 month)');
  assertEquals(stayText({ stay_months: null, stay_nights: null, check_in: '2027-04-10', check_out: '2027-04-13' }), 'Apr 10 – Apr 13, 2027 (3 nights)');
});

Deno.test('month math matches Stripe billing periods', () => {
  assertEquals(iso(addMonthsClamped(ts('2027-01-31T15:00:00Z'), 1)), '2027-02-28T15:00:00.000Z');
  assertEquals(iso(addMonthsClamped(ts('2027-01-31T15:00:00Z'), 2)), '2027-03-31T15:00:00.000Z');
  assertEquals(iso(addMonthsClamped(ts('2026-12-20T08:00:00Z'), 3)), '2027-03-20T08:00:00.000Z');
  // cancel one hour before the renewal that would start month 4
  assertEquals(iso(subscriptionCancelAt(ts('2026-12-20T08:00:00Z'), 3)), '2027-03-20T07:00:00.000Z');
});

Deno.test('monthly charge and billing mode', () => {
  assertEquals(monthlyChargeCents({ monthly_cents: 195000, amount_due_cents: 585000, stay_months: 3 }), 195000);
  assertEquals(monthlyChargeCents({ monthly_cents: 195000, amount_due_cents: 540000, stay_months: 3 }), 180000); // host-edited total
  assertEquals(usesMonthlyBilling({ billing: 'monthly', stay_months: 1 }), false);
  assertEquals(usesMonthlyBilling({ billing: 'monthly', stay_months: 2 }), true);
});

Deno.test('attempt limit', () => {
  const now = Date.parse('2027-01-01T12:00:00Z');
  assertEquals(overAttemptLimit({ checkout_count: 20, last_checkout_at: '2027-01-01T10:00:00Z' }, now), true);
  assertEquals(overAttemptLimit({ checkout_count: 20, last_checkout_at: '2026-12-30T10:00:00Z' }, now), false);
  assertEquals(overAttemptLimit({ checkout_count: 3, last_checkout_at: '2027-01-01T10:00:00Z' }, now), false);
});

Deno.test('pay page view hides internals', () => {
  const v = bookingView({ id: 7, name: 'Jordan Shore', email: 'jordan@example.com', check_in: '2027-01-01', check_out: null,
    stay_nights: null, stay_months: 2, guests: 2, status: 'confirmed', pay_token: 'x', amount_due_cents: 390000, monthly_cents: 195000,
    billing: 'monthly', currency: 'usd', payment_status: 'unpaid', paid_cents: 0, months_paid: 0, stripe_checkout_session_id: null,
    stripe_subscription_id: null, checkout_count: 0, last_checkout_at: null });
  assertEquals(v.firstName, 'Jordan');
  assertEquals(v.emailHint, 'j••••@example.com');
  assertEquals(v.monthlyCents, 195000);
  assertEquals('pay_token' in v, false);
});

Deno.test('offerExpired: only after the window and only when nothing is paid', () => {
  const now = Date.parse('2027-01-10T00:00:00Z');
  assertEquals(offerExpired({ offer_expires_at: '2027-01-09T00:00:00Z', paid_cents: 0 }, now), true);
  assertEquals(offerExpired({ offer_expires_at: '2027-01-11T00:00:00Z', paid_cents: 0 }, now), false);
  assertEquals(offerExpired({ offer_expires_at: '2027-01-09T00:00:00Z', paid_cents: 195000 }, now), false);
  assertEquals(offerExpired({ offer_expires_at: null, paid_cents: 0 }, now), false);
});
