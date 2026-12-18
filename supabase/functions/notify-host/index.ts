// notify-host — emails the host when a guest sends a booking request.
// Triggered by a Supabase Database Webhook (Database → Webhooks) on INSERT into public.bookings.
// Sends through Resend (https://resend.com, free tier). Secrets:
//   RESEND_API_KEY  — from resend.com → API Keys
//   HOST_EMAIL      — where alerts go, e.g. originfitllc@gmail.com
//   NOTIFY_SECRET   — any long random string; the webhook sends it in the x-notify-secret header
//   NOTIFY_FROM     — optional; defaults to Resend's test sender (only delivers to your own Resend account email)
// Deploy with JWT verification OFF.

import { withSupabase } from 'npm:@supabase/server@1.10.0';
import { stayText } from '../_shared/booking.ts';

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export default {
  fetch: withSupabase({ auth: 'none', cors: false }, async (req) => {
    if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
    const secret = Deno.env.get('NOTIFY_SECRET') ?? '';
    if (!secret || req.headers.get('x-notify-secret') !== secret) return new Response('forbidden', { status: 403 });

    let body: { type?: string; table?: string; record?: Record<string, unknown> };
    try { body = await req.json(); } catch { return new Response('bad request', { status: 400 }); }
    if (body.type !== 'INSERT' || body.table !== 'bookings' || !body.record) return Response.json({ skipped: true });

    const r = body.record;
    const stay = stayText({
      stay_months: (r.stay_months as number) ?? null, stay_nights: (r.stay_nights as number) ?? null,
      check_in: (r.check_in as string) ?? null, check_out: (r.check_out as string) ?? null,
    });
    const site = (Deno.env.get('SITE_URL') ?? 'https://oceanshorescabin.com').replace(/\/+$/, '');
    const html = `
      <div style="font-family:Segoe UI,Arial,sans-serif;font-size:15px;color:#1d2135">
        <h2 style="margin:0 0 12px">New stay request 🌊</h2>
        <p><b>${esc(r.name)}</b> &lt;${esc(r.email)}&gt;</p>
        <p><b>Stay:</b> ${esc(stay)}<br><b>Guests:</b> ${esc(r.guests ?? '—')}</p>
        ${r.message ? `<p><b>Message:</b><br>${esc(r.message).replace(/\n/g, '<br>')}</p>` : ''}
        <p><a href="${site}/admin.html" style="color:#7c5cff">Open the host desk</a> to confirm or decline.
        Confirming locks the price and gives you the pay link.</p>
      </div>`;

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${Deno.env.get('RESEND_API_KEY') ?? ''}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: Deno.env.get('NOTIFY_FROM') ?? 'OceanShoresCabin <onboarding@resend.dev>',
        to: [Deno.env.get('HOST_EMAIL') ?? ''],
        reply_to: typeof r.email === 'string' ? r.email : undefined,
        subject: `New request: ${String(r.name ?? 'guest')} · ${stay}`,
        html,
      }),
    });
    if (!res.ok) {
      console.error('email send failed', res.status, await res.text());
      return new Response('email failed', { status: 502 });
    }
    return Response.json({ sent: true });
  }),
};
