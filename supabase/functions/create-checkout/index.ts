// create-checkout — called by pay.html.
//   { token }                       → starts a Stripe Checkout Session (ui_mode: 'elements') for a confirmed stay
//   { token, action: 'status', session_id } → reports how a returned session ended
// The pay token in the guest's link is the only credential; amounts always come from the database.
//
// Secrets (Supabase → Edge Functions → Secrets): STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, SITE_URL (optional)
// Deploy with JWT verification OFF (see supabase/config.toml).

import Stripe from 'npm:stripe@^23.2.0';
import { withSupabase } from 'npm:@supabase/server@1.10.0';
import {
  Booking, BOOKING_COLUMNS, UUID_RE, bookingView, isFullyPaid, monthlyChargeCents, offerExpired, overAttemptLimit,
  stayText, usesMonthlyBilling,
} from '../_shared/booking.ts';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') ?? '', { maxNetworkRetries: 2 });
const PUBLISHABLE_KEY = Deno.env.get('STRIPE_PUBLISHABLE_KEY') ?? '';
const SITE_URL = (Deno.env.get('SITE_URL') ?? 'https://oceanshorescabin.com').replace(/\/+$/, '');
// Labels these sessions in the Stripe Dashboard so this checkout flow can be tracked.
const INTEGRATION_ID = 'oceanshorescabin-stay-payment-eanxzbbz';
const SESSION_ID_RE = /^cs_(test|live)_[A-Za-z0-9]+$/;

const json = (body: unknown, status = 200) => Response.json(body, { status });

export default {
  fetch: withSupabase({ auth: 'none' }, async (req, ctx) => {
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    if (!PUBLISHABLE_KEY || !Deno.env.get('STRIPE_SECRET_KEY')) return json({ error: 'not_configured' }, 500);

    let body: { token?: unknown; action?: unknown; session_id?: unknown };
    try { body = await req.json(); } catch { return json({ error: 'bad_request' }, 400); }
    const token = String(body.token ?? '');
    if (!UUID_RE.test(token)) return json({ state: 'not_found' }, 404);

    const db = ctx.supabaseAdmin;
    const { data, error } = await db.from('bookings').select(BOOKING_COLUMNS).eq('pay_token', token).maybeSingle();
    if (error) { console.error('booking lookup failed', error.message); return json({ error: 'server' }, 500); }
    if (!data) return json({ state: 'not_found' }, 404);
    const b = data as unknown as Booking;
    const view = bookingView(b);

    // ── Return from Stripe: report the session's outcome ──
    if (body.action === 'status') {
      const sid = String(body.session_id ?? '');
      if (!SESSION_ID_RE.test(sid)) return json({ error: 'bad_request' }, 400);
      const s = await stripe.checkout.sessions.retrieve(sid);
      if (s.metadata?.pay_token !== b.pay_token) return json({ state: 'not_found' }, 404);
      return json({ state: 'returned', sessionStatus: s.status, paymentStatus: s.payment_status, booking: view });
    }

    // ── Start a payment ──
    if (isFullyPaid(b) || (usesMonthlyBilling(b) && b.stripe_subscription_id)) return json({ state: 'paid', booking: view });
    if (b.payment_status === 'processing') return json({ state: 'processing', booking: view });
    if (b.status !== 'confirmed') return json({ state: 'not_confirmed', booking: view });
    if (!b.amount_due_cents || b.amount_due_cents < 50 || !b.email) return json({ state: 'not_ready', booking: view });
    if (offerExpired(b)) return json({ state: 'expired', booking: view });
    if (overAttemptLimit(b)) return json({ state: 'too_many_attempts', booking: view }, 429);

    // One open session per booking: a second tab must not be able to pay twice.
    if (b.stripe_checkout_session_id) {
      try {
        const prev = await stripe.checkout.sessions.retrieve(b.stripe_checkout_session_id);
        if (prev.status === 'complete') {
          return json({ state: prev.payment_status === 'unpaid' ? 'processing' : 'paid', booking: view });
        }
        if (prev.status === 'open') await stripe.checkout.sessions.expire(prev.id);
      } catch (e) {
        console.warn('could not check previous session', (e as Error).message);
      }
    }

    const stay = stayText(b);
    const currency = b.currency ?? 'usd';
    const common = {
      ui_mode: 'elements' as const,
      customer_email: b.email,
      client_reference_id: String(b.id),
      metadata: { pay_token: b.pay_token, booking_id: String(b.id) },
      return_url: `${SITE_URL}/pay.html?t=${b.pay_token}&session_id={CHECKOUT_SESSION_ID}`,
      integration_identifier: INTEGRATION_ID,
      expires_at: Math.floor(Date.now() / 1000) + 60 * 60, // 1 hour
    };

    let session: Stripe.Checkout.Session;
    try {
      if (usesMonthlyBilling(b)) {
        const months = b.stay_months ?? 0;
        session = await stripe.checkout.sessions.create({
          ...common,
          mode: 'subscription',
          line_items: [{
            quantity: 1,
            price_data: {
              currency,
              unit_amount: monthlyChargeCents(b),
              recurring: { interval: 'month' },
              product_data: { name: 'Monthly stay · OceanShoresCabin', description: stay },
            },
          }],
          subscription_data: {
            description: `OceanShoresCabin — ${stay}, ${months} monthly payments`,
            metadata: { pay_token: b.pay_token, booking_id: String(b.id), months: String(months) },
          },
        });
      } else {
        session = await stripe.checkout.sessions.create({
          ...common,
          mode: 'payment',
          customer_creation: 'always',
          line_items: [{
            quantity: 1,
            price_data: {
              currency,
              unit_amount: b.amount_due_cents,
              product_data: { name: 'Stay · OceanShoresCabin', description: stay },
            },
          }],
          payment_intent_data: {
            description: `OceanShoresCabin — ${stay}`,
            metadata: { pay_token: b.pay_token, booking_id: String(b.id) },
          },
        });
      }
    } catch (e) {
      console.error('checkout session create failed', (e as Error).message);
      return json({ error: 'stripe' }, 502);
    }

    const recent = b.last_checkout_at && Date.now() - new Date(b.last_checkout_at).getTime() < 24 * 3600 * 1000;
    await db.from('bookings').update({
      stripe_checkout_session_id: session.id,
      checkout_count: recent ? b.checkout_count + 1 : 1,
      last_checkout_at: new Date().toISOString(),
    }).eq('pay_token', b.pay_token);

    return json({ state: 'ready', clientSecret: session.client_secret, publishableKey: PUBLISHABLE_KEY, booking: view });
  }),
};
