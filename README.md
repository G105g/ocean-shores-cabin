# OceanShoresCabin — project folder (started 2026-12-06)

Private ocean-shore cabin, booked direct. **Monthly stay first**, nightly availability optional.

## Live
- Site: https://g105g.github.io/ocean-shores-cabin/ (GitHub Pages, public repo G105g/ocean-shores-cabin)
- Domain: owner acquiring (wire custom domain later via Pages settings)

## What's in the MVP (index.html, single file, no build step)
- Stay-mode toggle: Monthly (default) / Nightly
- Availability calendar: monthly holds + nightly ranges, booked states struck through
- Price card: monthly base $2,400 (−10% at 2+ months), nightly $129
- Book direct: request form → mailto draft + clipboard summary (no backend yet)
- Concierge agent widget: rule-based KB (rates, wifi, pets, check-in, availability, reviews, platforms)
- Reviews with per-review share links + copy-link/share buttons (deep links #review-rN)
- Palette derived from LearntoNotes app: dark indigo #11131b/#2a2f4a, violet #7c5cff, teal #2dd4bf, mint #5eead4, amber #f59e0b

## Context sources
- Owner directive 2026-12-06: calendar, messaging, booking, agent capabilities; monthly first with daily availability
- Airbnb public site positioning ("Vacation Rentals, Cabins, Beach Houses, Unique Homes"); REA CDP web lane
  could not reach this rig's loopback (provider in a different namespace) — noted as limitation
- No prior short-term-rental endeavor files found on this rig (checked AgentMemory, BotCorp/memory, team-brain)

## Roadmap (owner-gated)
1. Real backend for messaging + booking holds (owner domain + hosting choice)
2. Distribution listings (shore distributors / marketplaces) — marketing bonus task, later
3. Share-link reviews already live; add og-image per review later
4. Concierge agent → real LLM-backed agent once gateway routing approved

## Change log
- 2026-12-06: MVP built and published (this folder = source of truth)
## Payments (Stripe) — added 2026-12-18
- `pay.html` + `pay.js`: guest payment page (Stripe Payment Element, styled like the site)
- `supabase/functions/create-checkout`, `supabase/functions/stripe-webhook`: server side (secrets live in Supabase only)
- `supabase/migrations/20261218000000_stripe_payments.sql`: run once before deploying
- Host desk: price locks on "confirmed"; Copy/Email pay link; payment status per request
- Fixed: Months dropdown reset to 1 (multi-month requests were saved as 1 month); 2+ month discount no longer reuses the "monthly vs nightly" figure
- Setup steps: see `STRIPE-SETUP.md`
