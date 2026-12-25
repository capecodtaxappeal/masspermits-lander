// MassPermits — Stripe webhook → auto-deliver the lead bundle.
//
// Cloudflare Pages Function (deploys with the site; no separate Worker). Stripe
// calls this on payment events; we verify the signature, decide which bundle to
// send, pull it from R2, and email it via Resend — fully hands-off.
//
// Delivery logic (the value-inversion fix from the design pass):
//   checkout.session.completed, mode=payment        -> ONE-TIME Lead Pack -> MONTHLY bundle
//   checkout.session.completed, mode=subscription    -> NEW subscriber     -> MONTHLY bundle (start big)
//   invoice.paid (billing_reason=subscription_cycle) -> RENEWAL            -> WEEKLY delta bundle
//   invoice.paid (billing_reason=subscription_create)-> first invoice      -> SKIP (checkout.session already handled it)
//
// Required env (Cloudflare Pages → Settings → Variables & Secrets):
//   STRIPE_WEBHOOK_SECRET  - the signing secret from the Stripe webhook endpoint (whsec_...)
//   RESEND_API_KEY         - Resend API key (re_...)
//   FROM_EMAIL             - e.g. "MassPermits <leads@masspermits.com>" (verified Resend domain)
//   BUNDLES (R2 binding)   - R2 bucket holding latest-monthly.zip / latest-weekly.zip
//
// R2 object keys this expects (uploaded by the local weekly_refresh):
//   latest-monthly.zip , latest-weekly.zip

export async function onRequestPost(context) {
  const { request, env } = context;
  const sig = request.headers.get("stripe-signature") || "";
  const raw = await request.text();

  // 1. Verify Stripe signature (HMAC-SHA256 over `${t}.${payload}`)
  const verdict = await verifyStripeSig(raw, sig, env.STRIPE_WEBHOOK_SECRET);
  if (!verdict.ok) {
    // Minimal, non-sensitive reason for observability; no secret/HMAC material leaked.
    return json({ error: "bad signature", reason: verdict.reason }, 400);
  }

  let event;
  try { event = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }

  try {
    // Churn: deactivate weekly-feed subscribers when their subscription ends,
    // so cancelled customers stop receiving the paid bundle. (Requires the
    // Stripe webhook destination to also subscribe to customer.subscription.deleted.)
    if (event.type === "customer.subscription.deleted") {
      const o = (event.data && event.data.object) || {};
      const { n, kept } = await cancelSubscription(env, o);
      if (kept) {
        await notifyOwner(env, "One of two subscriptions was cancelled: still active",
          `<div style="font-family:sans-serif;max-width:560px">
           <p><b>${escapeHtml(kept)}</b> cancelled one subscription and still has another one open
           in Stripe, so the weekly feed keeps going.</p>
           <p style="color:#667;font-size:13px">If they meant to leave, cancel the other one in
           Stripe too.</p></div>`);
      }
      return json({ ok: true, deactivated: n, ...(kept ? { still_subscribed: true } : {}) });
    }

    // A FAILING PAYMENT WAS COMPLETELY INVISIBLE TO US. This event was not
    // handled at all, so a declined card produced no flag, no alert and no
    // record anywhere in MassPermits — the owner could only learn about it from
    // Stripe directly. Meanwhile weekly-send.js keeps delivering to every
    // subscriber with active !== false, so a customer who has stopped paying
    // goes on receiving the paid feed every Monday.
    //
    // Deliberately does NOT deactivate. One decline is usually an expired card,
    // and Stripe retries on its own dunning schedule; cutting a paying customer
    // off over a temporary failure is worse than the problem. Stripe ends
    // dunning with customer.subscription.deleted, which is handled above. This
    // marks the record and tells the owner while it is still fixable.
    if (event.type === "invoice.payment_failed") {
      const o = (event.data && event.data.object) || {};
      const who = o.customer_email || (o.customer_details && o.customer_details.email) || "";
      const marked = await flagPaymentIssue(env, o.customer, who, {
        attempt: o.attempt_count || 0,
        nextAttempt: o.next_payment_attempt
          ? new Date(o.next_payment_attempt * 1000).toISOString().slice(0, 10) : null,
        amount: o.amount_due,
      });
      await notifyOwner(env,
        `Payment FAILED: ${who || o.customer || "unknown customer"}`,
        `<div style="font-family:sans-serif;max-width:560px">
         <h2 style="color:#b45309">A subscriber payment failed</h2>
         <p><b>${escapeHtml(who || "(no email on the event)")}</b>${
           o.customer ? ` &middot; <code>${escapeHtml(o.customer)}</code>` : ""}</p>
         <p>Attempt ${o.attempt_count || "?"}${
           o.next_payment_attempt
             ? `, Stripe retries on ${new Date(o.next_payment_attempt * 1000)
                 .toISOString().slice(0, 10)}`
             : ", no further automatic retry scheduled"}.</p>
         <p>Subscriber record ${marked ? "flagged <code>payment_failing</code>" :
           "<b>NOT FOUND</b>: no record matched this customer id or email, so nothing was flagged"}.</p>
         <p style="color:#667;font-size:13px">They are still receiving the weekly feed. That is
         deliberate: one decline is usually an expired card. If Stripe gives up it will send
         customer.subscription.deleted and they are deactivated automatically.</p></div>`);
      return json({ ok: true, flagged: marked, type: event.type });
    }

    // RADAR AND FRAUD SIGNALS — hold, alert, let the owner decide. (Owner
    // decision, 2026-09-08: "hold it, email you, you decide".)
    //
    // BE HONEST ABOUT WHAT THIS CAN AND CANNOT DO. Stripe never sends
    // checkout.session.completed for a payment Radar BLOCKS, so blocked cards
    // already deliver nothing. The gap is a payment Radar puts in REVIEW, or
    // one the bank later calls fraud: those succeed first and are flagged
    // afterwards, so the first bundle may already have gone out. What this
    // stops is everything after it — the recurring weekly feed, which is the
    // part with the value — and it puts the fact in front of the owner the
    // same minute instead of leaving it in the Stripe dashboard.
    //
    // Deactivating rather than merely flagging is deliberate, and is the
    // OPPOSITE of the invoice.payment_failed policy above. A failed card is
    // usually an expired card and cutting the customer off is worse than the
    // problem; an early fraud warning or a chargeback is a third party stating
    // the charge was not authorised, and shipping a paid product against that
    // helps nobody. review.closed/approved puts them straight back.
    if (event.type === "radar.early_fraud_warning.created" ||
        event.type === "charge.dispute.created" ||
        event.type === "review.opened") {
      const o = (event.data && event.data.object) || {};
      const who = o.customer_email ||
        (o.customer_details && o.customer_details.email) ||
        (o.billing_details && o.billing_details.email) || "";
      const cust = o.customer || null;
      const label = event.type === "review.opened" ? "Radar put a payment in review"
        : event.type === "charge.dispute.created" ? "A charge was disputed (chargeback)"
        : "The bank flagged a charge as fraud";
      const stopped = await deactivateSubscriber(env, cust,
        { customer_email: who, customer_details: { email: who } });
      await flagPaymentIssue(env, cust, who,
        { radar: event.type, at: new Date().toISOString() });
      await notifyOwner(env,
        `HOLD (${label}): ${who || cust || "unknown customer"}`,
        `<div style="font-family:sans-serif;max-width:560px">
         <h2 style="color:#b91c1c">${escapeHtml(label)}</h2>
         <p><b>${escapeHtml(who || "(no email on the event)")}</b>${
           cust ? ` &middot; <code>${escapeHtml(cust)}</code>` : ""}</p>
         <p>Stripe event <code>${escapeHtml(event.type)}</code>${
           o.reason ? ` &middot; reason <b>${escapeHtml(String(o.reason))}</b>` : ""}.</p>
         <p>${stopped ? `<b>Weekly feed STOPPED</b> for ${stopped} subscriber record(s).`
                      : "<b>No subscriber record matched</b>, so nothing was stopped. " +
                        "This may be a one-time pack buyer, who is not on the feed."}</p>
         <p style="color:#667;font-size:13px">Nothing further ships to them until you decide.
         If the payment is legitimate, set <code>active: true</code> on their row in
         subscribers.json. For a review, approving it in Stripe sends review.closed.
         If a bundle had already been emailed before this event arrived, it is out; this
         stops everything after it.</p></div>`);
      return json({ ok: true, held: event.type, stopped });
    }

    // A review closed as APPROVED is Stripe saying the payment is fine. Undo
    // the hold rather than leaving a good customer switched off.
    if (event.type === "review.closed") {
      const o = (event.data && event.data.object) || {};
      const who = o.customer_email || "";
      if ((o.closed_reason || "") === "approved") {
        await clearPaymentIssue(env, o.customer, who);
        await notifyOwner(env, `Radar review APPROVED: ${who || o.customer || "customer"}`,
          `<div style="font-family:sans-serif;max-width:560px">
           <p>Stripe closed the review as <b>approved</b>; the payment flag is cleared.</p>
           <p style="color:#667;font-size:13px">If the hold had stopped their weekly feed,
           set <code>active: true</code> on their row in subscribers.json to resume it.</p>
           </div>`);
      }
      return json({ ok: true, review_closed: o.closed_reason || "unknown" });
    }

    // Payment recovered — clear the flag so a resolved card does not leave a
    // subscriber marked as failing forever.
    if (event.type === "invoice.paid" || event.type === "invoice.payment_succeeded") {
      const o = (event.data && event.data.object) || {};
      try {
        await clearPaymentIssue(env, o.customer,
          o.customer_email || (o.customer_details && o.customer_details.email) || "");
      } catch { /* a stale flag is harmless; a renewal that gets no file is not */ }
    }

    const decision = decideDelivery(event);
    if (!decision) return json({ ok: true, skipped: event.type });

    const { email, bundleKey, kind, ref } = decision;
    if (!email) return json({ ok: true, note: "no email on event", type: event.type });

    // A $0 invoice ships ONLY to somebody already on OUR subscriber list. See
    // the note in decideDelivery: this is what separates a referral month from
    // the sibling product's cheap events, without the price-ID allowlist we
    // cannot build until the Stripe ids are read out of the dashboard.
    if (decision.requireKnownSubscriber) {
      let known = false;
      try {
        const cur = await env.BUNDLES.get("subscribers.json");
        const list = cur ? JSON.parse(await cur.text()) : [];
        known = list.some((s) => (s.email || "").toLowerCase() === email.toLowerCase() &&
                                 s.active !== false);
      } catch (e) { known = false; }
      if (!known) {
        return json({ ok: true, skipped: event.type,
                      note: "zero-amount invoice for an email that is not an active " +
                            "MassPermits subscriber, so not ours" });
      }
    }

    // ENROL FIRST. The Monday list is the product; the welcome file is a courtesy.
    // Anything below may fail and be retried by Stripe, and the retry finds the
    // same row, so a buyer is on the list from the first event that can be saved.
    let dlToken = "";
    if (kind === "monthly" && ((event.data && event.data.object) || {}).mode === "subscription") {
      let row;
      try {
        row = await addSubscriber(env, email, event);
      } catch (e) {
        await notifyOwner(env, "ACTION: a paying signup could not be saved",
          `<div style="font-family:sans-serif;max-width:560px">
           <h2 style="color:#b91c1c">A paying signup is not on the Monday list yet</h2>
           <p><b>${escapeHtml(email)}</b> paid, and the subscriber list could not be saved.</p>
           <p>Stripe tries again by itself for up to three days, and no welcome email goes out
           until it works. If this message keeps coming, check that they are on the list before
           Monday.</p></div>`);
        throw e;   // 500, so Stripe retries. No customer mail has gone out.
      }
      dlToken = row.token;
      if (row.doubled) {
        await notifyOwner(env, "A subscriber may be paying twice",
          `<div style="font-family:sans-serif;max-width:560px">
           <p><b>${escapeHtml(email)}</b> was already an active subscriber and has just started a
           second subscription.</p>
           <p style="color:#667;font-size:13px">Check in Stripe that both are meant. Cancelling
           either one keeps their weekly feed going on the other.</p></div>`);
      }
    }

    const file = await env.BUNDLES.get(bundleKey);
    if (!file) return json({ ok: false, error: `bundle ${bundleKey} not in R2` }, 500);
    const bytes = await file.arrayBuffer();

    // Referral loop — NEW purchases only. Renewal emails (kind="weekly", existing
    // subscribers) deliberately carry no referral block yet, per owner decision.
    let myCode = "";
    if (kind === "monthly") {
      try { myCode = await mintReferralCode(env, email); } catch (e) { /* non-fatal */ }
    }

    await sendEmail(env, email, kind, ref, bytes, bundleKey, myCode, dlToken);
    // Black-box the delivery to R2 (same pattern as feed-send-log.json): when a
    // subscriber says "I never got my emails", this is the only place that
    // records the signup-bundle attempt. A Resend rejection throws before this
    // line -> 500 -> Stripe retries, so a logged entry means Resend ACCEPTED
    // the mail — anything missing after that is filtering on the receiving end.
    try {
      const lo = await env.BUNDLES.get("delivery-log.json");
      const log = lo ? JSON.parse(await lo.text()) : [];
      log.unshift({ at: new Date().toISOString(), to: email, kind, bundle: bundleKey });
      await env.BUNDLES.put("delivery-log.json", JSON.stringify(log.slice(0, 50)));
    } catch (_) { /* logging must never fail the delivery */ }
    // if this buyer arrived via someone's referral link, credit the referrer
    if (kind === "monthly" && ref && ref.startsWith("ref-")) {
      try { await creditReferrer(env, ref.slice(4), email); } catch (e) { /* non-fatal */ }
    }
    return json({ ok: true, delivered: kind, to: email, bundle: bundleKey });
  } catch (e) {
    return json({ ok: false, error: String(e && e.message || e) }, 500);
  }
}

// This Stripe account is SHARED with another product (IRWatch, ~$4.35/mo). Its
// invoice.paid / checkout.session.completed events hit THIS endpoint too, so
// without a filter we email MassPermits data to IRWatch customers. MassPermits'
// CHEAPEST real charge is the FIRST90 promo (90% off $99 = $9.90 = 990¢); its
// regular tiers are $49 (pack) / $99 (weekly feed). IRWatch bills $4.35 (435¢).
// The floor must sit BETWEEN those two, so $5.00 separates them cleanly while
// letting the $9.90 promo through — the old $10 floor silently dropped every
// FIRST90 sale (customer charged, no bundle delivered). Follow-up: swap to an
// explicit MassPermits price-ID allowlist to also cover a hypothetical IRWatch
// annual plan (12×$4.35=$52.20 would clear this floor).
const MIN_CENTS = 500;

// Decide which bundle (if any) to send for this event.
function decideDelivery(event) {
  const o = event.data && event.data.object || {};
  if (event.type === "checkout.session.completed") {
    // $0 + subscription = a FREE-TRIAL start (Farm Town Permit Radar's 7-day
    // trial). IRWatch has no trials and bills $4.35 (never $0), so this stays
    // cleanly separated from the shared-account floor below. If IRWatch ever
    // adds $0 trials, switch to a price-ID allowlist.
    const isTrialStart = o.mode === "subscription" && (o.amount_total || 0) === 0;
    if ((o.amount_total || 0) < MIN_CENTS && !isTrialStart) return null; // not a MassPermits product
    const email = o.customer_details?.email || o.customer_email || "";
    const ref = o.client_reference_id || "";
    // subscription OR one-time both get the big MONTHLY batch as the first send
    return { email, ref, bundleKey: "latest-monthly.zip", kind: "monthly" };
  }
  if (event.type === "invoice.paid") {
    // Only RENEWALS here — the very first subscription invoice is covered by
    // checkout.session.completed, so skip billing_reason=subscription_create.
    if (o.billing_reason !== "subscription_cycle") return null;
    const email = o.customer_email || (o.customer_address && o.customer_address.email) || "";
    const paid = o.amount_paid || o.total || 0;
    if (paid < MIN_CENTS) {
      // THE REFERRAL PROGRAMME PAID OUT IN COUPONS AND THEN ATE THE MONTH.
      // creditReferrer() rewards a referral with a 100%-off coupon. Stripe then
      // renews that subscription with amount_paid = 0, which fell under
      // MIN_CENTS and returned null — so the customer we had just thanked got
      // NO leads for the month they earned. Perfectly silent: no error, no log,
      // and subscribers.json still says active, so nothing anywhere disagreed.
      //
      // Widening the floor is NOT the fix; the floor exists to keep the shared
      // Stripe account's other product ($4.35 IRWatch) out of this one. So a $0
      // invoice is admitted ONLY for an email that is already an ACTIVE
      // MassPermits subscriber. An IRWatch customer is by definition not on our
      // list, so the two stay separated by IDENTITY instead of by price — which
      // is what the price-ID allowlist would achieve, without needing the
      // Stripe ids nobody has read out of the dashboard yet.
      // The caller performs that lookup: decideDelivery has no env.
      if (paid === 0 && email) {
        return { email, ref: "", bundleKey: "latest-weekly.zip", kind: "weekly",
                 requireKnownSubscriber: "zero-amount renewal (100%-off coupon)" };
      }
      return null; // not a MassPermits product
    }
    return { email, ref: "", bundleKey: "latest-weekly.zip", kind: "weekly" };
  }
  return null;
}

// Every roster writer in this file goes through here. It uses the body and etag from the same read. A failed
// condition means another writer won; discard our list and recompute its change
// on the new snapshot. Keep the work bounded so contention is retryable before
// any caller reaches customer mail.
async function updateSubscriberRoster(env, change, { create = false, missing } = {}) {
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const cur = await env.BUNDLES.get("subscribers.json");
      if (!cur && !create) return missing;
      const list = cur ? JSON.parse(await cur.text()) : [];
      if (!Array.isArray(list)) throw new Error("invalid subscriber roster");
      if (cur && (typeof cur.etag !== "string" || !cur.etag)) {
        throw new Error("missing subscriber roster version");
      }
      const result = change(list);
      if (!result.changed) return result.value;
      const saved = await env.BUNDLES.put("subscribers.json", JSON.stringify(list), {
        onlyIf: cur ? { etagMatches: cur.etag } : { etagDoesNotMatch: "*" },
      });
      if (saved === null) continue;
      if (!saved) throw new Error("missing subscriber roster write result");
      return result.value;
    }
  } catch {
    throw new Error("subscriber roster update unavailable");
  }
  throw new Error("subscriber roster update unavailable");
}

// Maintain the weekly-feed subscriber list in R2 (read by /api/weekly-send).
// RETURNS the subscriber's download token so the purchase email can link to
// /api/my-leads. It used to return nothing and run AFTER the email was sent,
// which is the whole reason every purchase email could only say "see attached".
async function addSubscriber(env, email, event) {
  try {
    const o = (event.data && event.data.object) || {};
    const subId = stripeId(o.subscription);
    const customer = stripeId(o.customer);
    return await updateSubscriberRoster(env, (list) => {
      // Trimmed and case-insensitive, like every other lookup here and in
      // weekly-send.js. If an old duplicate is on file, the row that is not
      // cancelled wins, so a stale row is never revived over a live one.
      const key = String(email || "").trim().toLowerCase();
      const same = list.filter((s) => s && String(s.email || "").trim().toLowerCase() === key);
      const existing = same.find((s) => s.active !== false) || same[0];
      if (existing) {
        // Which Stripe subscriptions pay for this row. Read BEFORE the row is
        // reactivated or moved to the new customer below.
        const noted = noteSubscription(existing, subId, customer);
        // Re-subscribe after a cancellation, or a second checkout. Reactivate and
        // backfill anything missing rather than creating a duplicate row.
        let changed = noted.changed;
        if (existing.active === false) { existing.active = true; delete existing.cancelled; changed = true; }
        if (!existing.token) { existing.token = crypto.randomUUID().replace(/-/g, ""); changed = true; }
        // REPLACE the Stripe customer id, do not merely backfill a missing one.
        //
        // A re-subscription after a cancellation arrives as a NEW Stripe customer
        // id for the SAME email. The old form only filled the field when it was
        // absent, so the row went on naming the DEAD customer. When Stripe later
        // cancelled that dead customer, deactivateSubscriber matched this row by
        // its stale id and switched off someone who was paying under the new one.
        // That is exactly what happened on 2026-08-31: a subscriber who had
        // re-subscribed on 08-18 was dropped from the 08-31, 09-07 and 09-14
        // sends while still being billed, and nothing in the system disagreed.
        //
        // The newest completed checkout is the most recent truth about which
        // Stripe customer this email pays as, so it wins.
        if (customer && existing.customer !== customer) {
          existing.customer = customer;
          changed = true;
        }
        return { changed, value: { token: existing.token || "", doubled: noted.doubled } };
      }
      const token = crypto.randomUUID().replace(/-/g, "");
      list.push({
        email,
        name: (o.customer_details && o.customer_details.name) || "",
        customer, // Stripe customer id — used to match cancellations
        ...(subId ? { subscriptions: [{ id: subId, customer }] } : {}),
        since: new Date().toISOString().slice(0, 10),
        active: true,
        // self-serve download token for the /api/my-leads fallback link
        token,
      });
      return { changed: true, value: { token, doubled: false } };
    }, { create: true });
  } catch {
    // The caller has not attempted customer mail yet. Keep this retryable.
    throw new Error("subscriber enrollment unavailable");
  }
}

const stripeId = (v) => (typeof v === "string" ? v : (v && v.id) || "");

// Record that this subscription pays for this row. `doubled` is true when an
// ACTIVE row gains a second one. Rows written before this field existed carry
// only a customer id: when a live row like that is paid for by a NEW customer,
// the old customer's subscription (id unknown) is kept as an entry too, because
// it is still billing until Stripe says it ended.
function noteSubscription(row, subId, customer) {
  if (!subId) return { changed: false, doubled: false };
  const subs = Array.isArray(row.subscriptions) ? row.subscriptions : [];
  if (subs.some((x) => x && x.id === subId)) return { changed: false, doubled: false };
  if (!subs.length && row.active !== false && row.customer && row.customer !== customer) {
    subs.push({ id: "", customer: row.customer });
  }
  const doubled = row.active !== false && subs.length > 0;
  subs.push({ id: subId, customer });
  row.subscriptions = subs;
  return { changed: true, doubled };
}

// customer.subscription.deleted. A person can hold two subscriptions (they paid
// twice, or re-subscribed while an old card was still being retried). Ending one
// must not switch off the person still paying for the other, so a row that lists
// its subscriptions is switched off only when the last one ends. Rows without the
// list behave exactly as before (matchesForRevoke).
// Returns { n: rows switched off, kept: email of a row that stays on, or "" }.
async function cancelSubscription(env, o) {
  const customerId = stripeId(o.customer), subId = stripeId(o.id);
  const byEmail = String(o.customer_email ||
    (o.customer_details && o.customer_details.email) || "").toLowerCase();
  if (!customerId && !byEmail) return { n: 0, kept: "" };
  const { n, kept, superseded } = await updateSubscriberRoster(env, (list) => {
    let n = 0, kept = "", changed = false, superseded = 0;
    for (const s of list) {
      const subs = s && Array.isArray(s.subscriptions) ? s.subscriptions : [];
      if (!subs.length) {
        const hit = matchesForRevoke(s, customerId, byEmail);
        if (hit === "superseded") { superseded++; continue; }
        if (!hit || s.active === false) continue;
      } else {
        let i = subs.findIndex((x) => x && x.id && x.id === subId);
        if (i < 0) i = subs.findIndex((x) => x && !x.id && customerId && x.customer === customerId);
        if (i < 0) continue;   // some other subscription of theirs, not one that pays for this row
        subs.splice(i, 1);
        changed = true;
        if (subs.length) {
          const left = subs[subs.length - 1];
          if (left && left.customer) s.customer = left.customer;
          if (s.active !== false) kept = String(s.email || "");
          continue;
        }
        delete s.subscriptions;
        if (s.active === false) continue;
      }
      s.active = false;
      s.cancelled = new Date().toISOString().slice(0, 10);
      n++; changed = true;
    }
    return { changed, value: { n, kept, superseded } };
  }, { missing: { n: 0, kept: "", superseded: 0 } });
  logSuperseded(customerId, superseded);
  return { n, kept };
}

// An ignored cancellation is the signal that someone re-subscribed under a new
// Stripe customer. It is not an error, but it is the exact condition that used
// to cut a paying customer off in silence, so say so out loud.
function logSuperseded(customerId, rows) {
  if (!rows) return;
  try {
    console.log(JSON.stringify({ evt: "cancellation_superseded", customerId, rows,
      note: "row holds a different Stripe customer id; not revoked" }));
  } catch (_) { /* logging must never break the webhook */ }
}

// Flip a subscriber to inactive when their Stripe subscription is deleted.
//
// Matching on customer id ALONE silently fails for any record that does not
// carry one. subscribers.json currently holds a $99/mo subscriber signed up
// 2026-06-26 with no `customer` field at all — the field is only written on the
// checkout.session.completed path, and their record predates it. For them
// `s.customer === customerId` is `undefined === "cus_..."`, so a Stripe
// cancellation would match nobody and they would keep receiving the paid feed
// forever, unpaid, with nothing in the system aware of it.
//
// Email is the other identifier Stripe gives us, so use both.
//
// BUT email is the WEAKER identifier. It names a PERSON, and one person can have
// several Stripe billing identities over time. The customer id names the actual
// paying relationship. So when we hold BOTH and they disagree, the id wins and we
// must NOT revoke: that is a cancellation for a customer this row no longer is.
//
// Without that rule, fixing the stale-id bug in addSubscriber is not enough on its
// own. The dead customer's cancellation still carries the email, still matches, and
// still switches off a live payer. Both halves are required.
//
// Returns: true to revoke, "superseded" for an id conflict on our email (never
// revoke, worth telling the owner about), false for no match.
function matchesForRevoke(s, customerId, byEmail) {
  const rowId = String((s && s.customer) || "");
  const emailHit = !!(byEmail && String((s && s.email) || "").toLowerCase() === byEmail);
  // Both sides carry an id: the id is the whole answer.
  if (customerId && rowId) return rowId === customerId ? true : (emailHit ? "superseded" : false);
  // Either side is missing an id, so fall back to email exactly as before. This
  // is what protects the 2026-06-26 style record that carries no customer field.
  return emailHit;
}

async function deactivateSubscriber(env, customerId, evObj) {
  const byEmail = ((evObj && (evObj.customer_email ||
    (evObj.customer_details && evObj.customer_details.email))) || "").toLowerCase();
  if (!customerId && !byEmail) return 0;
  const { n, superseded } = await updateSubscriberRoster(env, (list) => {
    let n = 0;
    let superseded = 0;
    for (const s of list) {
      const hit = matchesForRevoke(s, customerId, byEmail);
      if (hit === "superseded") { superseded++; continue; }
      if (hit && s.active !== false) {
        s.active = false;
        s.cancelled = new Date().toISOString().slice(0, 10);
        n++;
      }
    }
    return { changed: n > 0, value: { n, superseded } };
  }, { missing: { n: 0, superseded: 0 } });
  logSuperseded(customerId, superseded);
  return n;
}

// Mark a subscriber whose payment failed. Returns true if a record matched.
// Also backfills the Stripe customer id when we learn it, so the NEXT event —
// including the eventual cancellation — can match on id rather than luck.
async function flagPaymentIssue(env, customerId, email, detail) {
  const byEmail = (email || "").toLowerCase();
  if (!customerId && !byEmail) return false;
  return updateSubscriberRoster(env, (list) => {
    let hit = false;
    for (const s of list) {
      const match = (customerId && s.customer === customerId) ||
                    (byEmail && (s.email || "").toLowerCase() === byEmail);
      if (!match) continue;
      hit = true;
      if (customerId && !s.customer) s.customer = customerId;   // backfill
      s.payment_failing = new Date().toISOString().slice(0, 10);
      s.payment_detail = detail || {};
    }
    return { changed: hit, value: hit };
  }, { missing: false });
}

// Payment went through after a failure: drop the flag.
async function clearPaymentIssue(env, customerId, email) {
  const byEmail = (email || "").toLowerCase();
  if (!customerId && !byEmail) return;
  return updateSubscriberRoster(env, (list) => {
    let changed = false;
    for (const s of list) {
      const match = (customerId && s.customer === customerId) ||
                    (byEmail && (s.email || "").toLowerCase() === byEmail);
      if (!match) continue;
      if (customerId && !s.customer) { s.customer = customerId; changed = true; }
      if (s.payment_failing) {
        delete s.payment_failing;
        delete s.payment_detail;
        changed = true;
      }
    }
    return { changed };
  });
}

// One place to reach the owner. Never throws: a failed alert must not turn into
// a failed webhook, which Stripe would retry.
async function notifyOwner(env, subject, html) {
  const owner = env.OWNER_EMAIL || "patrick@masspermits.com";
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`,
               "Content-Type": "application/json" },
    body: JSON.stringify({ from: env.FROM_EMAIL, to: [owner], subject, html }),
  }).catch(() => {});
}

// ── Referral loop ("give a month, get a month") ──────────────────────────────
// Codes live at referral/codes/<code>; credits at referral/credits/<ts>-<code>.
// Payout stays owner-confirmed: a credit fires an email to the owner with the
// exact Stripe action to take — no automatic money movement.
async function mintReferralCode(env, email) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email.toLowerCase()));
  const code = [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 10);
  await env.BUNDLES.put("referral/codes/" + code, JSON.stringify({
    email, ts: new Date().toISOString() }), {
    httpMetadata: { contentType: "application/json" } });
  return code;
}

async function creditReferrer(env, code, buyerEmail) {
  if (!/^[a-z0-9]{4,24}$/.test(code)) return;
  const obj = await env.BUNDLES.get("referral/codes/" + code);
  if (!obj) return;
  const { email: referrer } = JSON.parse(await obj.text());
  if (!referrer || referrer.toLowerCase() === (buyerEmail || "").toLowerCase()) return; // no self-referrals
  const ts = new Date().toISOString();
  await env.BUNDLES.put(`referral/credits/${Date.now()}-${code}`, JSON.stringify({
    code, referrer, buyer: buyerEmail, ts }), {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { referrer, ts } });
  // notify the owner with the exact action (credit = -$99 one-time on referrer's sub)
  const owner = env.OWNER_EMAIL || "patrick@masspermits.com";
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: env.FROM_EMAIL, to: [owner],
      subject: `💸 Referral landed: ${referrer} referred ${buyerEmail}`,
      html: `<div style="font-family:sans-serif"><p><b>${escapeHtml(referrer)}</b> referred
      <b>${escapeHtml(buyerEmail)}</b> (code ${escapeHtml(code)}).</p>
      <p>To honor "give a month, get a month": Stripe → Customers → ${escapeHtml(referrer)} →
      their subscription → add a one-time <b>-$99 credit</b> (or a 100%-off-one-month coupon).</p>
      <p>Logged in R2 at referral/credits/.</p></div>` }),
  }).catch(() => {});
}

async function sendEmail(env, to, kind, ref, bytes, filename, myCode, dlToken) {
  // A download button, not just an attachment. The attachment is the part of
  // this email most likely never to arrive: corporate filters strip archives,
  // and a phone cannot open one even when it does. Both customers who bought in
  // the last ten days were stopped by exactly that.
  const dl = dlToken
    ? `<p style="margin:18px 0"><a href="https://masspermits.com/api/my-leads?t=${dlToken}&k=monthly"
         style="background:#0e7c6b;color:#fff;padding:12px 20px;border-radius:8px;
                text-decoration:none;font-weight:700;display:inline-block">
         Download your leads &rarr;</a></p>
       <p style="color:#667;font-size:13px;margin:-6px 0 0">Private link tied to your
       subscription. Keep it: it always serves the current file. Use it if the
       attachment below is missing or your mail system stripped it.</p>`
    : `<p style="color:#667;font-size:13px">If the attachment did not arrive, just reply to
       this email and I will send you a direct download link.</p>`;
  const human = kind === "weekly" ? "this week's fresh" : "your";
  const isRefCode = ref && ref.startsWith("ref-");
  const refLine = (ref && !isRefCode) ? `<p style="color:#667">Your selection: <b>${escapeHtml(ref.replace(/__/g," · "))}</b></p>` : "";
  const shareBlock = myCode ? `
      <div style="background:#f2fbf8;border:1px solid #b9e8dc;border-radius:10px;padding:14px 16px;margin:18px 0">
        <p style="margin:0 0 6px;font-weight:700;color:#0e7c6b">Give a month, get a month 🤝</p>
        <p style="margin:0;font-size:14px;color:#334">Know another contractor who'd use these leads?
        Send them your link. When they subscribe, you both get a month of the weekly feed free:</p>
        <p style="margin:8px 0 0"><a href="https://masspermits.com/r/${myCode}"
          style="color:#0e7c6b;font-weight:700">masspermits.com/r/${myCode}</a></p>
      </div>` : "";
  const html = `
    <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;color:#0e1622">
      <h2 style="color:#0e7c6b">Your MassPermits leads are attached 📋</h2>
      <p>Thanks for your order. Here is ${human} building-permit lead bundle.</p>
      ${dl}
      ${refLine}
      <p>Unzip it, then <b>open <code>MassPermits-Leads.html</code></b> in any browser. It's a full interactive dashboard: live charts, search &amp; filter by trade &amp; town, sort by project value, look up any contractor's active jobs, and click any permit for the complete record. The CSVs are included too (one master + one per trade).</p>
      ${shareBlock}
      <p style="color:#667;font-size:13px">Sourced from public municipal building-permit records.<br>
      Questions? Just reply to this email.</p>
      <p style="color:#9aa;font-size:12px">MassPermits · masspermits.com</p>
    </div>`;
  const b64 = base64(bytes);
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: env.FROM_EMAIL,
      to: [to],
      subject: kind === "weekly" ? "Your weekly MassPermits leads" : "Your MassPermits lead pack",
      html,
      attachments: [{ filename: niceName(filename, kind), content: b64 }],
    }),
  });
  if (!resp.ok) throw new Error("resend " + resp.status + " " + (await resp.text()).slice(0, 200));
}

function niceName(_key, kind) {
  const d = new Date().toISOString().slice(0, 10);
  return `MassPermits-${kind}-${d}.zip`;
}

// ── Stripe signature verification (Web Crypto, no SDK) ───────────────────────
async function verifyStripeSig(payload, header, secret) {
  if (!secret) return { ok: false, reason: "no-secret-in-env" };
  if (!header) return { ok: false, reason: "no-signature-header" };
  // Stripe header: "t=...,v1=...,v1=..."  (may carry multiple v1 schemes)
  const kvs = header.split(",").map(kv => kv.split("="));
  const t = (kvs.find(([k]) => k === "t") || [])[1];
  const v1s = kvs.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || v1s.length === 0) return { ok: false, reason: "header-missing-t-or-v1" };
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret.trim()),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${payload}`));
  const expected = [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, "0")).join("");
  for (const v1 of v1s) {
    if (expected.length === v1.length) {
      let diff = 0;
      for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ v1.charCodeAt(i);
      if (diff === 0) return { ok: true };
    }
  }
  return {
    ok: false,
    reason: "hmac-mismatch",
    computedPrefix: expected.slice(0, 10),
    gotPrefix: (v1s[0] || "").slice(0, 10),
  };
}

function base64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(bin);
}
function escapeHtml(s){return String(s).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}
