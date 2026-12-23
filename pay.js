/* OceanShoresCabin · pay.html — Stripe Payment Element (Checkout Sessions, ui_mode "elements") */
"use strict";
(function () {
  var FN_URL = "https://pdprtrixbrfdkwyppkca.supabase.co/functions/v1/create-checkout";
  var SB_KEY = "sb_publishable_9p7qOLfRXvacWlmpZwvRmQ_ZX7V6M9w";

  // Matches the site's palette (index.html :root) so the card form looks native.
  var APPEARANCE = {
    theme: "night",
    variables: {
      colorPrimary: "#7c5cff",
      colorBackground: "#161927",
      colorText: "#e6e8f0",
      colorTextSecondary: "#9aa1b9",
      colorTextPlaceholder: "#6b7290",
      colorDanger: "#f87171",
      colorSuccess: "#34d399",
      fontFamily: '"Segoe UI", system-ui, sans-serif',
      fontSizeBase: "16px",
      borderRadius: "9px",
      spacingUnit: "4px"
    },
    rules: {
      ".Input": { border: "1px solid #333a5c", boxShadow: "none" },
      ".Input:focus": { border: "1px solid #7c5cff", boxShadow: "0 0 0 2px rgba(124,92,255,.45)" },
      ".Label": { color: "#9aa1b9", fontSize: "0.85rem" },
      ".Tab": { border: "1px solid #333a5c", backgroundColor: "#1d2135", boxShadow: "none" },
      ".Tab:hover": { borderColor: "#2dd4bf" },
      ".Tab--selected": { borderColor: "#7c5cff", backgroundColor: "#2a2f4a" },
      ".AccordionItem": { border: "1px solid #333a5c", backgroundColor: "#1d2135", boxShadow: "none" }
    }
  };

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function money(cents, cur) {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: (cur || "usd").toUpperCase(),
      minimumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);
  }
  function call(payload) {
    return fetch(FN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SB_KEY },
      body: JSON.stringify(payload)
    }).then(function (r) { return r.json().catch(function () { return { error: "bad_response" }; }); });
  }

  function showState(kind, title, text) {
    $("pay-ui").classList.add("hidden");
    $("lede").classList.add("hidden");
    var card = $("state-card");
    card.classList.remove("hidden", "ok", "warn");
    if (kind) card.classList.add(kind);
    $("state-icon").textContent = kind === "ok" ? "✓" : kind === "warn" ? "!" : "⏳";
    $("state-title").textContent = title;
    $("state-text").textContent = text;
  }

  function renderSummary(b) {
    var rows = [["Guest", b.firstName], ["Stay", b.stay]];
    if (b.guests) rows.push(["Guests", b.guests]);
    if (b.billing === "monthly" && b.monthlyCents) {
      rows.push(["Monthly", money(b.monthlyCents, b.currency) + " × " + b.months]);
      rows.push(["Stay total", money(b.amountDueCents, b.currency)]);
    }
    if (b.dealNote) rows.push(["Special offer", b.dealNote]);
    var h = rows.map(function (r) {
      return '<div class="row"><span>' + esc(r[0]) + "</span><span>" + esc(r[1]) + "</span></div>";
    }).join("");
    h += '<div class="row total"><span>' + (b.billing === "monthly" ? "Due today" : "Total") +
         '</span><span id="due-today">' + esc(b.billing === "monthly" ? money(b.monthlyCents, b.currency) : money(b.amountDueCents, b.currency)) + "</span></div>";
    if (b.billing === "monthly") {
      h += '<p class="note">Today pays your first month. Your card is then charged ' + esc(money(b.monthlyCents, b.currency)) +
           " on the same day each month for the remaining " + esc(b.months - 1) + " month" + (b.months - 1 === 1 ? "" : "s") +
           ", and stops automatically after that.</p>";
    }
    if (b.emailHint) h += '<p class="note">Receipt goes to ' + esc(b.emailHint) + ".</p>";
    $("rows").innerHTML = h;
  }

  function setBusy(on, label) {
    var btn = $("pay-btn");
    btn.classList.toggle("busy", on);
    if (label) $("pay-label").textContent = label;
    if (on) btn.disabled = true;
  }
  function showError(m) { var el = $("pay-msg"); el.textContent = m; el.classList.add("show"); }
  function clearError() { $("pay-msg").classList.remove("show"); }

  var STATES = {
    not_found: ["warn", "We couldn't find this booking", "Please use the payment link from your confirmation email, or send us a request on the site."],
    not_confirmed: ["", "Not confirmed yet", "We haven't confirmed these dates yet. You'll get an email with your payment link as soon as we do, usually the same day."],
    not_ready: ["", "Almost ready", "We're finishing your booking details. Please try this link again a little later, or reply to our email."],
    processing: ["", "Payment processing", "Your payment is on its way. Some bank payments take a few days to clear. We'll email you when it's done."],
    paid: ["ok", "You're all paid", "This stay is paid. Thank you! We'll be in touch with check-in details."],
    expired: ["warn", "This offer has expired", "The time to pay for these dates has run out. Reply to our email and we'll check the dates are still free and send you a fresh link."],
    too_many_attempts: ["warn", "Too many attempts", "For your security this link is paused for a few hours. Please reply to our email if you need help."]
  };

  function start(token) {
    call({ token: token }).then(function (res) {
      if (res.booking) renderSummary(res.booking);
      if (res.state !== "ready") {
        var s = STATES[res.state] || ["warn", "Something went wrong", "We couldn't start the payment. Please try again in a minute."];
        showState(s[0], s[1], s[2]);
        return;
      }
      mountStripe(res);
    }).catch(function () {
      showState("warn", "Connection problem", "We couldn't reach the payment service. Check your connection and refresh the page.");
    });
  }

  function mountStripe(res) {
    if (typeof Stripe !== "function") { showError("The secure payment form didn't load. Please refresh the page."); return; }
    var stripe, checkout;
    try {
    stripe = Stripe(res.publishableKey);
    checkout = stripe.initCheckoutElementsSdk({
      clientSecret: res.clientSecret,
      elementsOptions: { appearance: APPEARANCE }
    });
    } catch (err) { showError("Payment setup error: " + (err && err.message ? err.message : err)); return; }
    var actionsPromise = checkout.loadActions();

    checkout.on("change", function (session) {
      // Stripe requires the live total to be shown before confirming.
      var amount = session.total && session.total.total && session.total.total.amount;
      if (amount) {
        var due = $("due-today"); if (due) due.textContent = amount;
        $("pay-label").textContent = "Pay " + amount;
      }
      if (!$("pay-btn").classList.contains("busy")) $("pay-btn").disabled = !session.canConfirm;
    });

    var pe = checkout.createPaymentElement();
    pe.on && pe.on("loaderror", function (ev) {
      showError("The card form couldn't load: " + ((ev && ev.error && ev.error.message) || "unknown error") + ". Please refresh.");
    });
    pe.mount("#payment-element");
    var ready = false;
    pe.on && pe.on("ready", function () { ready = true; });
    setTimeout(function () { if (!ready) showError("The card form is taking too long to load. Please refresh the page; if it keeps happening, send us a screenshot."); }, 15000);

    actionsPromise.catch(function (err) { showError("Payment setup error: " + (err && err.message ? err.message : err)); });
    actionsPromise.then(function (r) {
      if (r.type === "error") { showError(r.error.message); return; }
      var s = r.actions.getSession();
      var amount = s.total && s.total.total && s.total.total.amount;
      if (amount) $("pay-label").textContent = "Pay " + amount;

      $("pay-form").addEventListener("submit", function (e) {
        e.preventDefault();
        clearError();
        setBusy(true, "Processing…");
        r.actions.confirm().then(function (result) {
          // Only reached on an immediate error; on success Stripe redirects to the return page.
          if (result.type === "error") showError(result.error.message);
          setBusy(false, amount ? "Pay " + amount : "Pay");
          $("pay-btn").disabled = false;
        });
      });
    });
  }

  function returned(token, sessionId) {
    $("pay-ui").classList.add("hidden");
    call({ token: token, action: "status", session_id: sessionId }).then(function (res) {
      if (res.state !== "returned") { var s = STATES[res.state] || STATES.not_found; showState(s[0], s[1], s[2]); return; }
      var b = res.booking || {};
      if (res.sessionStatus === "complete" && res.paymentStatus !== "unpaid") {
        showState("ok", "Payment received. See you at the shore!",
          (b.billing === "monthly" ? "Your first month is paid and the rest are scheduled. " : "") +
          "Stripe is emailing your receipt" + (b.emailHint ? " to " + b.emailHint : "") + ". We'll follow up with check-in details.");
      } else if (res.sessionStatus === "complete") {
        showState("", STATES.processing[1], STATES.processing[2]);
      } else {
        showState("warn", "Payment not completed", "Nothing was charged. Use the button below to go back and try again.");
        var a = document.querySelector("#state-card .btn");
        a.textContent = "Try again"; a.href = "pay.html?t=" + encodeURIComponent(token);
      }
    }).catch(function () {
      showState("warn", "Connection problem", "We couldn't check your payment. Refresh this page in a moment.");
    });
  }

  var q = new URLSearchParams(location.search);
  var token = q.get("t") || "";
  if (!/^[0-9a-f-]{36}$/i.test(token)) {
    showState("warn", "This link is incomplete", "Please open the payment link exactly as it appears in your confirmation email.");
  } else if (q.get("session_id")) {
    returned(token, q.get("session_id"));
  } else {
    start(token);
  }
})();
