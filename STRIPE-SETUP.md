# Stripe payments: setup guide

How it works: a guest sends a request → you mark it **confirmed** in the host desk (this locks the price) → you click **Email link** → the guest pays on `pay.html`, which is styled like the site → Stripe tells the `stripe-webhook` function → the booking shows **paid** and the dates are blocked on the calendar.

- Stays of 1 month or nightly stays: one payment.
- Stays of 2+ months: first month at booking, then charged automatically each month, ending after the booked months. You can switch this to "all upfront" in the host desk.

**Never put a secret key (`sk_…` / `rk_…`) in this repo or in chat.** The repo is public. Secret keys live only in Supabase secrets.

Do the steps in order. The site changes assume step 1 has run.

## 1. Database (2 min)
Supabase → **SQL Editor** → New query → paste `supabase/migrations/20261218000000_stripe_payments.sql` → **Run**. It's safe to run twice.

## 2. Stripe key for the server (sandbox first)
Stripe → Developers → **API keys** → *Create restricted key* → "Building your own integration", with these permissions:
- Checkout Sessions: **Write**
- Subscriptions: **Write**
- Charges: **Read**

If a function log later says a permission is missing, add that one. Also **roll** the full secret key that was pasted in chat (⋯ → Roll key).

## 3. Deploy the two functions
On a computer with Node:
```bash
npx supabase login
npx supabase link --project-ref pdprtrixbrfdkwyppkca
npx supabase functions deploy create-checkout --no-verify-jwt
npx supabase functions deploy stripe-webhook --no-verify-jwt
```
(Or connect the Supabase connector in Claude and ask Claude to deploy them.)

## 4. Stripe webhook
Stripe → Developers → **Webhooks** → Add destination → Your account → events:
`checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
`invoice.paid`, `invoice.payment_failed`, `customer.subscription.deleted`,
`charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`
→ Webhook endpoint URL: `https://pdprtrixbrfdkwyppkca.supabase.co/functions/v1/stripe-webhook` → copy the **signing secret** (`whsec_…`).

## 5. Supabase secrets
Supabase → Edge Functions → **Secrets** → add:

| Name | Value |
|---|---|
| `STRIPE_SECRET_KEY` | the restricted key from step 2 (`rk_test_…`) |
| `STRIPE_PUBLISHABLE_KEY` | `pk_test_…` |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` from step 4 |
| `SITE_URL` | `https://oceanshorescabin.com` |

## 6. Stripe settings worth a minute
- Settings → Business → **Public details**: name *OceanShoresCabin*, support email, and site URL.
- Settings → **Customer emails**: turn on receipts for successful payments.
- Settings → **Payment methods**: keep Cards, Apple Pay, Google Pay and Link on.

## 7. Test (sandbox)
Send yourself a request on the site → confirm it in the host desk → **Copy pay link** → pay with card `4242 4242 4242 4242`, any future date and any CVC → the host desk shows **paid** and the dates turn "booked". Card `4000 0000 0000 9995` tests a decline.

## 8. Go live
After Stripe activation is done, create a **live** restricted key and a **live** webhook (same events and URL), then swap the three Stripe secrets in Supabase for the live values. No code changes are needed.

## Notes
- **Taxes:** stays under 30 nights in Washington may owe state and local sales/lodging tax. Nothing is added automatically. Ask your accountant; Stripe Tax needs a registration before it collects anything.
- **Refunds:** issue them in the Stripe Dashboard. The host desk updates by itself.
- **Long-stay discount:** the host desk's new "Long-stay discount" field is now the only discount applied to 2+ month stays (it starts at 0%). The older "monthly vs 30 nights" figure is informational only.
