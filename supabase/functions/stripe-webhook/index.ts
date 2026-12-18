// stripe-webhook — receives signed events from Stripe and updates bookings.
// Events to send (Stripe → Developers → Webhooks → add destination):
//   checkout.session.completed, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed,
//   invoice.paid, invoice.payment_failed, customer.subscription.deleted,
//   charge.refunded, charge.dispute.created, charge.dispute.closed
// Secrets: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET. Deploy with JWT verification OFF.

import Stripe from 'npm:stripe@^23.2.0';
import { withSupabase } from 'npm:@supabase/server@1.10.0';
import { subscriptionCancelAt } from '../_shared/booking.ts';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') ?? '', { maxNetworkRetries: 2 });
const WEBHOOK_SECRET = Deno.env.get('STRIPE_WEBHOOK_SECRET') ?? '';
const cryptoProvider = Stripe.createSubtleCryptoProvider();

// deno-lint-ignore no-explicit-any
type Db = any;
type Ref = { token: string; stay_months: number | null; payment_status: string; months_paid: number } | null;

const idOf = (x: string | { id: string } | null | undefined) => (typeof x === 'string' ? x : x?.id ?? null);

async function findBooking(db: Db, column: string, value: string | null | undefined): Promise<Ref> {
  if (!value) return null;
  const { data } = await db.from('bookings')
    .select('pay_token,stay_months,payment_status,months_paid').eq(column, value).limit(1).maybeSingle();
  return data ? { token: data.pay_token, stay_months: data.stay_months, payment_status: data.payment_status, months_paid: data.months_paid } : null;
}

async function firstBooking(db: Db, lookups: Array<[string, string | null | undefined]>): Promise<Ref> {
  for (const [col, val] of lookups) {
    const b = await findBooking(db, col, val);
    if (b) return b;
  }
  return null;
}

async function rpc(db: Db, fn: string, args: Record<string, unknown>) {
  const { error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
}

async function setStatus(db: Db, token: string, payment_status: string) {
  const { error } = await db.from('bookings').update({ payment_status }).eq('pay_token', token);
  if (error) throw new Error(`status update: ${error.message}`);
}

async function onCheckoutSession(db: Db, s: Stripe.Checkout.Session, type: string) {
  const b = await firstBooking(db, [
    ['stripe_checkout_session_id', s.id],
    ['pay_token', s.metadata?.pay_token],
  ]);
  if (!b) { console.warn('no booking for session', s.id); return; }

  // Remember the Stripe objects this booking now maps to.
  const links: Record<string, string> = { stripe_checkout_session_id: s.id };
  const cus = idOf(s.customer), pi = idOf(s.payment_intent), sub = idOf(s.subscription);
  if (cus) links.stripe_customer_id = cus;
  if (pi) links.stripe_payment_intent_id = pi;
  if (sub) links.stripe_subscription_id = sub;
  await db.from('bookings').update(links).eq('pay_token', b.token);

  if (type === 'checkout.session.async_payment_failed') {
    await setStatus(db, b.token, 'failed');
    return;
  }
  if (s.payment_status === 'unpaid') {           // e.g. bank debit still clearing
    if (b.payment_status === 'unpaid') await setStatus(db, b.token, 'processing');
    return;
  }

  if (s.mode === 'subscription' && sub) {
    // Stop the subscription after the booked number of months (invoice.paid records each month).
    const months = Number(s.metadata?.months ?? b.stay_months ?? 0) || (b.stay_months ?? 0);
    const subscription = await stripe.subscriptions.retrieve(sub);
    if (months > 0 && !subscription.cancel_at) {
      await stripe.subscriptions.update(sub, {
        cancel_at: subscriptionCancelAt(subscription.billing_cycle_anchor, months),
        proration_behavior: 'none',
      });
    }
  } else if (pi) {
    await rpc(db, 'osc_record_payment', {
      p_pay_token: b.token, p_object_id: pi, p_kind: 'payment',
      p_amount_cents: s.amount_total ?? 0, p_currency: s.currency ?? 'usd',
    });
  }
  await rpc(db, 'osc_block_stay', { p_pay_token: b.token });
}

function invoiceSubscription(inv: Stripe.Invoice) {
  const d = inv.parent?.subscription_details;
  return { sub: idOf(d?.subscription as string | { id: string } | undefined), token: d?.metadata?.pay_token };
}

async function onInvoice(db: Db, inv: Stripe.Invoice, type: string) {
  const { sub, token } = invoiceSubscription(inv);
  if (!sub) return; // not one of our monthly stays
  const b = await firstBooking(db, [
    ['stripe_subscription_id', sub],
    ['pay_token', token],
    ['stripe_customer_id', idOf(inv.customer)],
  ]);
  if (!b) { console.warn('no booking for invoice', inv.id); return; }

  if (type === 'invoice.paid') {
    if (inv.amount_paid > 0) {
      await rpc(db, 'osc_record_payment', {
        p_pay_token: b.token, p_object_id: inv.id, p_kind: 'invoice',
        p_amount_cents: inv.amount_paid, p_currency: inv.currency,
      });
    }
  } else if (type === 'invoice.payment_failed' && b.payment_status !== 'disputed') {
    await setStatus(db, b.token, 'past_due');
  }
}

async function onSubscriptionDeleted(db: Db, s: Stripe.Subscription) {
  const b = await firstBooking(db, [['stripe_subscription_id', s.id], ['pay_token', s.metadata?.pay_token]]);
  if (!b) return;
  const done = (b.stay_months ?? 0) > 0 && b.months_paid >= (b.stay_months ?? 0);
  if (!done && !['disputed', 'refunded'].includes(b.payment_status)) await setStatus(db, b.token, 'canceled');
}

async function onRefund(db: Db, ch: Stripe.Charge) {
  const b = await firstBooking(db, [
    ['stripe_payment_intent_id', idOf(ch.payment_intent)],
    ['stripe_customer_id', idOf(ch.customer)],
  ]);
  if (!b) return;
  // amount_refunded is cumulative, so one ledger line per charge keeps the total right.
  await rpc(db, 'osc_record_payment', {
    p_pay_token: b.token, p_object_id: `refund_${ch.id}`, p_kind: 'refund',
    p_amount_cents: -ch.amount_refunded, p_currency: ch.currency,
  });
}

async function onDispute(db: Db, dp: Stripe.Dispute, type: string) {
  let customer: string | null = null;
  const chId = idOf(dp.charge);
  if (chId) {
    try { customer = idOf((await stripe.charges.retrieve(chId)).customer); } catch { /* fall through */ }
  }
  const b = await firstBooking(db, [
    ['stripe_payment_intent_id', idOf(dp.payment_intent)],
    ['stripe_customer_id', customer],
  ]);
  if (!b) return;
  const lost = type === 'charge.dispute.created' || dp.status === 'lost';
  await rpc(db, 'osc_record_payment', {
    p_pay_token: b.token, p_object_id: `dispute_${dp.id}`, p_kind: 'dispute',
    p_amount_cents: lost ? -dp.amount : 0, p_currency: dp.currency,
  });
}

export default {
  fetch: withSupabase({ auth: 'none', cors: false }, async (req, ctx) => {
    if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
    if (!WEBHOOK_SECRET) return new Response('webhook secret not configured', { status: 500 });

    const signature = req.headers.get('Stripe-Signature') ?? '';
    const payload = await req.text(); // raw body — required for signature checks
    let event: Stripe.Event;
    try {
      event = await stripe.webhooks.constructEventAsync(payload, signature, WEBHOOK_SECRET, undefined, cryptoProvider);
    } catch (e) {
      console.warn('signature check failed', (e as Error).message);
      return new Response('invalid signature', { status: 400 });
    }

    const db = ctx.supabaseAdmin;
    const { data: seen } = await db.from('stripe_events').select('id').eq('id', event.id).maybeSingle();
    if (seen) return Response.json({ received: true, duplicate: true });

    try {
      switch (event.type) {
        case 'checkout.session.completed':
        case 'checkout.session.async_payment_succeeded':
        case 'checkout.session.async_payment_failed':
          await onCheckoutSession(db, event.data.object, event.type);
          break;
        case 'invoice.paid':
        case 'invoice.payment_failed':
          await onInvoice(db, event.data.object, event.type);
          break;
        case 'customer.subscription.deleted':
          await onSubscriptionDeleted(db, event.data.object);
          break;
        case 'charge.refunded':
          await onRefund(db, event.data.object);
          break;
        case 'charge.dispute.created':
        case 'charge.dispute.closed':
          await onDispute(db, event.data.object, event.type);
          break;
        default:
          break; // not subscribed / nothing to do
      }
    } catch (e) {
      console.error(`handling ${event.type} ${event.id} failed`, (e as Error).message);
      return new Response('handler error', { status: 500 }); // Stripe retries later
    }

    await db.from('stripe_events').insert({ id: event.id, type: event.type });
    return Response.json({ received: true });
  }),
};
