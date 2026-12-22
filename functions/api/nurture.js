// MassPermits — nurture processor (Pages Function, hit daily by GitHub cron).
//
// Walks per-prospect R2 objects (prospects/<email>, written by request-sample)
// and sends the opted-in follow-ups:
//   stage 1 -> after 3 days: "3 ways contractors use this"                -> stage 2
//   stage 2 -> after 7 days total (and >=2d since last): pricing close    -> done
// Requested mail only — cold outreach is never sent by this system.
//
// Idempotency & safety (review findings):
//   - each prospect's object is UPDATED IMMEDIATELY after its send (per-send
//     checkpoint) — a crash or retry can never re-send a whole batch
//   - sends capped per run (daily cron drains any backlog) to stay well inside
//     the Workers subrequest budget
//   - response contains COUNTS ONLY, never email addresses (Actions logs on a
//     public repo are world-readable)

import { verifyGitHubOIDC } from "./_github-oidc.js";
import { readOptout, isOptedOut } from "./_optout.js";

const DAY = 86400_000;
const MAX_SENDS_PER_RUN = 20;
// R2 writes that move a stop-listed prospect out of the drip, per run. A
// listed prospect is skipped before any send whether or not its write fits in
// this budget, so the cap only delays the bookkeeping, never the suppression.
const MAX_STOPS_PER_RUN = 20;

export async function onRequest(context) {
  const { request, env } = context;
  const auth = await verifyGitHubOIDC(request);
  if (!auth.ok) return json({ error: "unauthorized", reason: auth.reason }, 401);

  // customMetadata carries stage/ts/trade, so the due-check needs ZERO body
  // reads — only due prospects cost subrequests (1 send + 1 checkpoint put).
  const listing = await env.BUNDLES.list({
    prefix: "prospects/", limit: 1000, include: ["customMetadata"],
  });
  const now = Date.now();
  let sent2 = 0, sent3 = 0, errors = 0, suppressed = 0;

  // ---- SUPPRESS PAYING SUBSCRIBERS -------------------------------------
  // Both nurture emails sell the $99/mo Weekly Feed. A prospect who has since
  // BOUGHT is still sitting in prospects/ with their old stage, so without this
  // they get pitched the thing they already own. That has happened twice on the
  // newsletter side and generated a complaint both times, once from a customer
  // eleven days after paying. newsletter-send.js was fixed on 2026-09-16; this
  // sender reads a different list and was missed.
  //
  // FAILS CLOSED, same as newsletter-send.js. If subscribers.json cannot be read
  // we send nothing rather than risk mailing a customer. A skipped nurture day
  // costs almost nothing; pitching a paying customer their own subscription is
  // the thing we are trying to stop.
  //
  // "Paying" uses weekly-send.js's own rule: every row except active:false.
  // It used to be active === true, so a row with no active field (or null)
  // got the paid file from weekly-send AND these pitches for it.
  let payers;
  try {
    const so = await env.BUNDLES.get("subscribers.json");
    if (!so) return json({ ok: false, error: "subscribers.json missing: nurture aborted rather than risk mailing a paying customer" }, 500);
    const subs = JSON.parse(await so.text());
    if (!Array.isArray(subs)) throw new Error("subscribers.json is not an array");
    payers = new Set(
      subs.filter((s) => s && s.email && s.active !== false)
          .map((s) => String(s.email).trim().toLowerCase())
    );
  } catch (e) {
    return json({ ok: false, error: "subscribers.json unreadable (" + String((e && e.message) || e).slice(0, 80) + "): nurture aborted rather than risk mailing a paying customer" }, 500);
  }

  // ---- THE STOP LIST (optout.json, see _optout.js) ----------------------
  // Both follow-ups end with: Reply "stop" to opt out. Those replies go on
  // optout.json, and it is checked before every send. FAILS CLOSED like the
  // payer read above: no readable stop list, no follow-ups at all this run.
  let optout;
  try {
    optout = await readOptout(env.BUNDLES);
  } catch (e) {
    const why = String((e && e.message) || e).slice(0, 80);
    console.error("nurture: " + why + "; sent nothing");
    return json({ ok: false, error: why + ": nurture aborted rather than risk mailing someone who asked us to stop" }, 500);
  }

  let stoppedNow = 0, suppressedOptout = 0;
  for (const obj of listing.objects) {
    if (sent2 + sent3 >= MAX_SENDS_PER_RUN) break;
    try {
      const m = obj.customMetadata || {};
      const stage = m.stage || "";
      if (stage !== "1" && stage !== "2") continue;
      const email = decodeURIComponent(obj.key.slice("prospects/".length));
      const p = { email, trade: m.trade || "", ts: m.ts || "", last: m.last || m.ts || "" };
      const nowIso = new Date(now).toISOString();
      if (isOptedOut(optout, email)) {
        // Asked us to stop: no send, and out of the drip for good, so no
        // later run (or a later edit to this file) can pick them up again.
        suppressedOptout++;
        if (stoppedNow < MAX_STOPS_PER_RUN) {
          stoppedNow++;
          await env.BUNDLES.put(obj.key, JSON.stringify({ ...p, stage: "stopped", stopped: nowIso }), {
            httpMetadata: { contentType: "application/json" },
            customMetadata: { stage: "stopped", ts: p.ts, trade: p.trade, last: p.last, stopped: nowIso },
          });
        }
        continue;
      }
      if (payers.has(String(email).trim().toLowerCase())) { suppressed++; continue; }
      const age = now - Date.parse(p.ts || 0);
      const sinceLast = now - Date.parse(p.last || 0);

      if (stage === "1" && age >= 3 * DAY) {
        await send(env, email, "3 ways contractors turn permits into jobs", email2(p));
        await env.BUNDLES.put(obj.key, JSON.stringify({ ...p, stage: 2, last: nowIso }), {
          httpMetadata: { contentType: "application/json" },
          customMetadata: { stage: "2", ts: p.ts, trade: p.trade, last: nowIso },
        }); // checkpoint immediately after the send — retries can never re-send
        sent2++;
      } else if (stage === "2" && age >= 7 * DAY && sinceLast >= 2 * DAY) {
        await send(env, email, "Want fresh MA permit leads every Monday?", email3(p));
        await env.BUNDLES.put(obj.key, JSON.stringify({ ...p, stage: "done", last: nowIso }), {
          httpMetadata: { contentType: "application/json" },
          customMetadata: { stage: "done", ts: p.ts, trade: p.trade, last: nowIso },
        });
        sent3++;
      }
    } catch (e) {
      errors++; // counts only — no addresses in the (public) workflow log
    }
  }
  return json({ ok: true, prospects: listing.objects.length,
                sent_followup1: sent2, sent_followup2: sent3,
                suppressed_paying: suppressed, suppressed_optout: suppressedOptout,
                stopped: stoppedNow, errors });
}

function email2(p) {
  const t = p.trade && p.trade !== "all" && p.trade !== "Other" ? p.trade : "your trade";
  return wrap(`
    <h2 style="color:#0e7c6b">3 ways contractors turn permit data into jobs</h2>
    <p><b>1. Subs: a warm pipeline.</b> When a GC pulls a permit for a big job,
    reach out before they lock in their usual crew. Filter to ${t}, sort by newest,
    call the freshest first.</p>
    <p><b>2. GCs: market intel.</b> The <b>"By contractor"</b> view shows every
    competitor's active job count and value. Know your market before you bid.</p>
    <p><b>3. Everyone: catch builds early.</b> Demolition &amp; site permits flag
    projects that will need trades in weeks, not months.</p>
    <p>Your free sample shows the volume; the Weekly Feed unlocks the full addresses
    and the name on the permit where the town lists one, every Monday:
    <a href="https://masspermits.com">masspermits.com</a></p>`);
}

function email3(p) {
  return wrap(`
    <h2 style="color:#0e7c6b">Fresh leads every Monday, automatically</h2>
    <p>Every Monday morning the newest building permits across Massachusetts
    (Boston, Cape Cod, the South Shore) go out to our subscribers as the full,
    unmasked batch, in their inbox before the week starts.</p>
    <p style="margin:16px 0">
      <a href="https://masspermits.com" style="background:#14b8a6;color:#04201c;font-weight:700;padding:12px 22px;border-radius:8px;text-decoration:none">
      Get the full data</a></p>
    <p><b>$99/mo</b> Weekly Feed, cancel anytime</p>
    <p style="color:#667">On the fence? Reply with what you'd need it to do. A real
    person answers, and honest feedback genuinely shapes this thing.</p>`);
}

function wrap(inner) {
  return `<div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;color:#0e1622">
    ${inner}
    <p style="color:#9aa;font-size:12px;margin-top:26px">MassPermits · masspermits.com · public municipal permit records<br>
    MassPermits, PO Box 781, West Falmouth, MA 02574<br>
    You're getting this because you requested our free sample. Reply "stop" to opt out.</p></div>`;
}

async function send(env, to, subject, html) {
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: env.FROM_EMAIL, to: [to], subject, html }),
  });
  if (!resp.ok) throw new Error("resend " + resp.status);
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}
