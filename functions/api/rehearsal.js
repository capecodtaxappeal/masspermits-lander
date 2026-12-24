// MassPermits monday rehearsal: the Function (POST, GitHub OIDC-gated).
//
// On Saturday and Sunday it runs Monday's delivery motions WITHOUT emailing a
// customer and tells the owner GO or NO-GO; on Monday it checks before and
// after the real send. REPORT-ONLY: it fixes nothing, retries nothing and
// sends nothing to anyone but the owner and the owner's seed inboxes (C20,
// Sunday's part=seed). The only writes it can persist are under rehearsal/.
//
// Order of work, and why:
//   1. AUTH FIRST. verifyGitHubOIDC always returns an object, so the test is
//      `auth.ok !== true`, never `!auth`. Then the token must come from
//      monday-rehearsal.yml on main itself (WORKFLOW_REF, the get-drop.js
//      pattern): every other id-token workflow on main can mint a token with
//      the same audience, and none of them may drive this route. Nothing is
//      parsed, read or called before both pass, and no reason is echoed.
//   2. Parameters, then the runner facts body (at most 4 KB).
//   3. rehearsal/log.json. If it exists and cannot be read, the request ends
//      here: it is the mail cap's evidence, and an "empty" log would reset it.
//   4. De-duplication, the run-level WAIT, then the part: links (paged),
//      seed, core. Only core composes or mails.
//
// The response is EXACTLY {ok, verdict, more, codes, error}. The caller prints
// it into a public Actions log, so it carries no count of any kind and nothing
// that names or numbers a buyer. The 401 is exactly {ok:false, error}.
//
// OUTBOUND is locked at run time by outbound(): stripeGet (GET to the Stripe
// API origin only) and sendInternal (the recipient lock, the daily cap and the
// fail-closed attempt record) hold the only two network calls in the files
// this build adds. Nothing here can reach the site itself or the GitHub API.
// The one other outside read is readAsset(): the Pages static-asset binding,
// in-process, for exactly /index.html and /offer.html (C15).

import { verifyGitHubOIDC } from "./_github-oidc.js";
import { roBucket } from "./_ro_bucket.js";
import { gather, townsInFile } from "./_presend.js";
import { renderWeekly } from "./_rehearsal_mail.js";
import { onRequestGet as myLeadsGet } from "./my-leads.js";
import { onRequestGet as leadsGet } from "../leads.js";
import {
  listStripeSubscriptions, listStripeWebhookEndpoints, listStripePrices, listStripePromotionCodes,
  listStripePaymentLinks, reconcile, STRIPE_API_VERSION,
} from "./_reconcile.js";
import {
  validateRunnerFacts, runLevelWait, shouldSkip, applyAcks, verdictOf, nogoCodes, composeDigest,
  shouldMail, checkC0, checkC1, checkC2, checkC3, checkC4, checkC5, checkC6, checkC7, checkC8, checkC9,
  checkC14, checkC17, checkC18, checkMonPre, checkMonPost, mapReconcile, res, isoDay, dateMs,
  checkC10, checkC11, checkC12, checkC13, checkC15, c19Plan, checkC19, checkC20, checkC21,
  checkC15Runner, checkC22, checkRenewals,
  seedReport, reportSundays, seedSubject, SEED_NAME, SEED_TOKEN, SEED_ATTEMPTED, C15_PAGES,
  FACTS_MAX_BYTES, NOT_BUILT, CI_ONLY,
} from "./_rehearsal.js";

const DAY = 86400_000;
const LOG_KEY = "rehearsal/log.json";
const LOG_RECORDS = 200;
const MAIL_KEEP_DAYS = 8;
const DAILY_CAP = 3;
const PAGE_ROWS = 4;
const MAX_PAGE = 24;
const UA = "MassPermits-Rehearsal/1 (monitor; headless)";
const ERRORS = new Set(["bad_param", "unauthorized", "schema", "roster_unreadable",
  "status_unreadable", "log_unreadable", "internal"]);

// The one workflow allowed to call this route. Checked exactly as get-drop.js
// checks weekly-refresh.yml: workflow_ref must equal it, and job_workflow_ref,
// when the token carries one, must equal it too.
export const WORKFLOW_REF =
  "capecodtaxappeal/masspermits-lander/.github/workflows/monday-rehearsal.yml@refs/heads/main";
export function fromRehearsalWorkflow(auth) {
  if (!auth || auth.ok !== true) return false;
  const p = auth.payload && typeof auth.payload === "object" ? auth.payload : {};
  if (p.workflow_ref !== WORKFLOW_REF) return false;
  if (p.job_workflow_ref !== undefined && p.job_workflow_ref !== WORKFLOW_REF) return false;
  return true;
}

export async function onRequestPost(context) {
  const { request, env } = context;
  let auth;
  try { auth = await verifyGitHubOIDC(request); } catch { auth = null; }
  if (!fromRehearsalWorkflow(auth)) {
    return new Response(JSON.stringify({ ok: false, error: "unauthorized" }),
      { status: 401, headers: { "content-type": "application/json" } });
  }
  try {
    return await handle(request, env);
  } catch {
    return reply(500, { ok: false, error: "internal" });
  }
}

function reply(status, o) {
  const body = {
    ok: o.ok === true,
    verdict: typeof o.verdict === "string" ? o.verdict : null,
    more: o.more === true,
    codes: Array.isArray(o.codes) ? o.codes.filter((c) => typeof c === "string") : [],
    error: ERRORS.has(o.error) ? o.error : null,
  };
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// ── parameters ──────────────────────────────────────────────────────────────
const PARAMS = ["mode", "part", "page", "date", "trigger", "run"];
export function parseParams(url, now) {
  const sp = url.searchParams;
  const keys = [...sp.keys()];
  if (keys.length !== PARAMS.length || new Set(keys).size !== keys.length) return null;
  if (!PARAMS.every((k) => sp.has(k))) return null;
  const p = Object.fromEntries(PARAMS.map((k) => [k, sp.get(k)]));
  if (!["sat", "sun", "mon-pre", "mon-post", "dry"].includes(p.mode)) return null;
  if (!["links", "seed", "core"].includes(p.part)) return null;
  if (!/^(0|[1-9][0-9]?)$/.test(p.page) || Number(p.page) > MAX_PAGE) return null;
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(p.date)) return null;
  const d = dateMs(p.date);
  if (!Number.isFinite(d) || isoDay(d) !== p.date) return null;
  const today = dateMs(isoDay(now));
  if (d < today - 3 * DAY || d > today + DAY) return null;
  if (!/^([0-9]{1,20}|sched|dispatch)$/.test(p.trigger)) return null;
  if (!/^[0-9]{1,20}$/.test(p.run)) return null;
  return { ...p, page: Number(p.page) };
}

// ── R2 helpers (every read and write goes through a roBucket view) ─────────
async function readJsonSafe(b, key) {
  try {
    const o = await b.get(key);
    return o ? JSON.parse(await o.text()) : null;
  } catch { return null; }
}
async function headSafe(b, key) {
  try {
    const h = await b.head(key);
    return h ? { uploaded: h.uploaded ? new Date(h.uploaded).toISOString() : null, size: h.size } : null;
  } catch { return null; }
}

// subscribers.json, read once per request.
async function readRoster(b) {
  let o;
  try { o = await b.get("subscribers.json"); } catch { return { ok: false, rows: [], code: "parse_error" }; }
  if (!o) return { ok: false, rows: [], code: "missing" };
  let d;
  try { d = JSON.parse(await o.text()); } catch { return { ok: false, rows: [], code: "parse_error" }; }
  if (!Array.isArray(d)) return { ok: false, rows: [], code: "not_array" };
  return { ok: true, rows: d, code: null };
}

// rehearsal/log.json = {v:1, records:[...], mail:[...]}. A MISSING object is a
// fresh start; one that exists but cannot be read, parsed or shaped is null.
// readLogVersion also returns the etag the copy was read at (null while the
// object does not exist), which every later write is conditional on.
async function readLogVersion(b) {
  let o;
  try { o = await b.get(LOG_KEY); } catch { return null; }
  if (!o) return { data: { v: 1, records: [], mail: [] }, etag: null };
  let d;
  try { d = JSON.parse(await o.text()); } catch { return null; }
  if (!d || typeof d !== "object" || Array.isArray(d) || d.v !== 1 ||
      !Array.isArray(d.records) || !Array.isArray(d.mail) ||
      !d.records.every((r) => r && typeof r === "object") ||
      !d.mail.every((m) => m && typeof m === "object")) return null;
  return { data: d, etag: typeof o.etag === "string" ? o.etag : null };
}

// Every write of rehearsal/log.json is CONDITIONAL on the version this request
// last read or wrote, the pattern main already uses (_manual_store.js,
// mission-outreach.js): onlyIf etagMatches, or If-None-Match: * while the
// object does not exist yet. Two requests can run at once (a re-run, a
// backstop cron and the workflow_run trigger), and a plain read, count, write
// let both count the same mail and both send, past the 3-a-day cap (R4 Q25).
// A refused write re-reads the log, keeps every record and mail entry the
// other request wrote, puts this request's own on top and tries again; for a
// pending mail record the cap is counted again on that newer copy first.
const SAVE_TRIES = 6;
const recKey = (r) => [r.date, r.mode, r.part, r.trigger, r.run].join("|");
export function logHandle(rw, data, run, etag = null) {
  let tag = etag;
  // Objects that came from R2 (by identity). Anything else in data.records or
  // data.mail was added by this request and wins a merge.
  const foreign = new Set([...data.records, ...data.mail]);
  const body = () => {
    const cutoff = isoDay(Date.now() - MAIL_KEEP_DAYS * DAY);
    return JSON.stringify({ v: 1, records: data.records.slice(0, LOG_RECORDS),
      mail: data.mail.filter((m) => typeof m.day === "string" && m.day >= cutoff) });
  };
  async function attempt() {
    const r = await rw.put(LOG_KEY, body(), { httpMetadata: { contentType: "application/json" },
      onlyIf: tag ? { etagMatches: tag } : new Headers({ "If-None-Match": "*" }) });
    if (!r) return false;
    tag = typeof r.etag === "string" ? r.etag : null;
    if (!tag) { const h = await rw.head(LOG_KEY); tag = h && typeof h.etag === "string" ? h.etag : null; }
    return true;
  }
  async function merge() {
    const fresh = await readLogVersion(rw);
    if (!fresh) throw new Error("log unreadable");
    const ownRecs = data.records.filter((r) => !foreign.has(r));
    const ownMail = data.mail.filter((m) => !foreign.has(m));
    const keys = new Set(ownRecs.map(recKey));
    const refs = new Set(ownMail.map((m) => m.ref).filter(Boolean));
    const recs = fresh.data.records.filter((r) => !keys.has(recKey(r)));
    const mail = fresh.data.mail.filter((m) => !(m.ref && refs.has(m.ref)));
    for (const x of [...recs, ...mail]) foreign.add(x);
    data.records.splice(0, data.records.length, ...ownRecs, ...recs);
    data.mail.splice(0, data.mail.length, ...ownMail, ...mail);
    tag = fresh.etag;
  }
  async function save() {
    for (let i = 0; i < SAVE_TRIES; i++) {
      if (await attempt()) return;
      await merge();
    }
    throw new Error("log busy");
  }
  // The pending record `m` is already in data.mail. True: it is in R2 and the
  // send may go ahead. False: on the newer copy the cap was already used up,
  // so `m` is now "capped" (saved best effort) and nothing may be sent.
  async function reserve(m, cap, counts) {
    for (let i = 0; i < SAVE_TRIES; i++) {
      if (await attempt()) return true;
      await merge();
      if (data.mail.filter((x) => x !== m && counts(x)).length >= cap) {
        m.result = "capped";
        await save().catch(() => {});
        return false;
      }
    }
    throw new Error("log busy");
  }
  return { data, run, save, reserve };
}

// ── OUTBOUND ────────────────────────────────────────────────────────────────
// Built once per request. Holds the only two network calls in this build.
const norm = (s) => String(s).trim().toLowerCase();
const ATTEMPTS = new Set(["pending", "sent", "failed"]);
// A BARE address, after trim and lower-case: letters, digits and . _ + ' -
// before the one "@", then dot-separated letters, digits and hyphens. Nothing
// else passes: not "Name <a@example.com>", "<a@example.com>",
// "a@example.com (Name)", a list, a "mailto:" or a "%" route. Resend delivers
// those forms to the address inside them, which an equality test against the
// roster would miss.
const BARE = /^[a-z0-9._+'-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
export const isBare = (s) => typeof s === "string" && BARE.test(norm(s));
// Every address-looking token inside a roster value, plus the whole value, so
// a row holding "Name <a@example.com>" or "mailto:a@example.com" still
// matches "a@example.com".
const ADDR_IN = /[^\s<>",;:()]+@[^\s<>",;:()]+/g;
// Adds one recipient value (a string, or an array of them) to `out`: the whole
// value and every address-looking token inside it, trimmed and lower-cased.
function addAddresses(out, value) {
  for (const e of Array.isArray(value) ? value : [value]) {
    if (e == null) continue;
    const v = norm(e);
    out.add(v);
    for (const a of v.match(ADDR_IN) || []) out.add(a);
  }
}
export function rosterAddresses(rows) {
  const out = new Set();
  for (const r of rows || []) {
    if (r && r.email != null) addAddresses(out, r.email);
  }
  return out;
}

// FORMER AND CURRENT BUYERS, from the two delivery logs: every `to` in
// feed-send-log.json's sent[] (weekly-send.js) and every `to` in
// delivery-log.json (stripe-webhook.js). A buyer whose row was deleted from
// subscribers.json by hand is still in one of them, so the lock refuses that
// address too. ok is true only when BOTH objects exist, parse, and have the
// shape those writers give them (an array of objects; sent[] an array). When
// ok is false the seeds are refused (they would carry the real paid zip) and
// the owner digest is not: it carries no buyer data, and the addresses that
// could be read still count. The addresses are used by the lock only; nothing
// here reaches a response, a record, the digest or a log.
export function buyerAddresses(feedLog, deliveryLog) {
  const addrs = new Set();
  let ok = true;
  if (!Array.isArray(feedLog)) ok = false;
  else {
    for (const e of feedLog) {
      if (!e || typeof e !== "object" || Array.isArray(e)) { ok = false; continue; }
      if (e.sent === undefined) continue;
      if (!Array.isArray(e.sent)) { ok = false; continue; }
      for (const s of e.sent) if (s && typeof s === "object" && s.to != null) addAddresses(addrs, s.to);
    }
  }
  if (!Array.isArray(deliveryLog)) ok = false;
  else {
    for (const e of deliveryLog) {
      if (!e || typeof e !== "object" || Array.isArray(e)) { ok = false; continue; }
      if (e.to != null) addAddresses(addrs, e.to);
    }
  }
  return { ok, addrs };
}
async function readBuyers(b) {
  const [feedLog, deliveryLog] = await Promise.all([
    readJsonSafe(b, "feed-send-log.json"), readJsonSafe(b, "delivery-log.json")]);
  return buyerAddresses(feedLog, deliveryLog);
}

export function outbound(env, roster, log, buyers) {
  // Missing or malformed `buyers` counts as unreadable: seeds refused.
  const bought = buyers && buyers.addrs instanceof Set ? buyers.addrs : new Set();
  const boughtOk = !!(buyers && buyers.ok === true && buyers.addrs instanceof Set);
  // Stripe: GET to the API origin, nothing else. Passed as fetchImpl to every
  // _reconcile.js reader.
  async function stripeGet(url, init = {}) {
    let u;
    try { u = new URL(typeof url === "string" ? url : String(url)); } catch { throw new Error("outbound_blocked"); }
    if (u.origin !== "https://api.stripe.com") throw new Error("outbound_blocked");
    if (init.method !== undefined && init.method !== "GET") throw new Error("outbound_blocked");
    return fetch(u.href, { method: "GET", headers: init.headers || {} });
  }

  // THE RECIPIENT LOCK. `to` must be exactly one BARE address (see BARE: no
  // display name, no list) that is the owner's (REHEARSAL_TO, OWNER_EMAIL) or
  // a seed (REHEARSAL_SEEDS, at most 3), and must be no address found in any
  // roster row, active or not (rosterAddresses), nor in either delivery log
  // (buyerAddresses: former and current buyers). Both sides are trimmed and
  // lower-cased; an env value counts only if it is non-empty. A seed is also
  // refused while the roster or either log cannot be read. Anything else is
  // refused, and a refusal never falls back to another address.
  function lock(to) {
    if (typeof to !== "string") throw new Error("refused");
    const t = norm(to);
    if (!t || !BARE.test(t)) throw new Error("refused");
    const counted = (v) => (typeof v === "string" && norm(v) ? norm(v) : null);
    const owners = [counted(env.REHEARSAL_TO), counted(env.OWNER_EMAIL)].filter(Boolean);
    const seeds = typeof env.REHEARSAL_SEEDS === "string"
      ? env.REHEARSAL_SEEDS.split(",").map(norm).filter(Boolean).slice(0, 3) : [];
    const kind = owners.includes(t) ? "owner" : seeds.includes(t) ? "seed" : null;
    if (!kind) throw new Error("refused");
    if (kind === "seed" && (!roster.ok || !boughtOk)) throw new Error("refused");
    if (roster.ok && rosterAddresses(roster.rows).has(t)) throw new Error("refused");
    if (bought.has(t)) throw new Error("refused");
    return { t, kind };
  }

  async function sendInternal(to, subject, html, attachments) {
    const day = isoDay(Date.now());
    const record = (kind, result) => {
      // ref: this entry's own id, so a merge with a newer copy of the log
      // (logHandle) never counts it twice.
      const m = { day, kind, run: log.run, result, at: new Date(Date.now()).toISOString(),
        ref: crypto.randomUUID().replace(/-/g, "").slice(0, 12) };
      log.data.mail.unshift(m);
      return m;
    };
    let who;
    try { who = lock(to); } catch { record("none", "refused"); return { result: "refused" }; }
    if (env.REHEARSAL_MAIL !== "1") { record(who.kind, "off"); return { result: "off" }; }
    const counts = (x) => x.day === day && x.kind === who.kind && ATTEMPTS.has(x.result);
    const used = log.data.mail.filter(counts).length;
    if (used >= DAILY_CAP) { record(who.kind, "capped"); return { result: "capped" }; }
    // The attempt is recorded BEFORE the call, conditionally on the copy the
    // cap was counted on (logHandle.reserve). If that write fails, no call;
    // if a newer copy shows the cap already used, no call.
    const m = record(who.kind, "pending");
    try {
      const ok = log.reserve ? await log.reserve(m, DAILY_CAP, counts) : (await log.save(), true);
      if (!ok) return { result: "capped" };
    } catch {
      m.result = "capped";
      return { result: "capped", writeFailed: true };
    }
    let ok = false;
    try {
      const body = { from: env.FROM_EMAIL, to: [who.t], subject, html };
      if (Array.isArray(attachments) && attachments.length) body.attachments = attachments;
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      ok = r.ok;
      if (ok) {
        const j = await r.json().catch(() => null);
        if (j && typeof j.id === "string") m.id = j.id.slice(0, 64);
      }
    } catch { ok = false; }
    // No retry, ever. A failure is recorded and reported in the next digest.
    m.result = ok ? "sent" : "failed";
    try { await log.save(); } catch { /* the pending record already counts */ }
    return { result: m.result };
  }

  return { stripeGet, sendInternal };
}

// ── the handler ─────────────────────────────────────────────────────────────
async function handle(request, env) {
  const now = Date.now();
  const params = parseParams(new URL(request.url), now);
  if (!params) return reply(400, { ok: false, error: "bad_param" });

  const text = await request.text();
  if (new TextEncoder().encode(text).length > FACTS_MAX_BYTES) return reply(400, { ok: false, error: "schema" });
  let raw;
  try { raw = JSON.parse(text); } catch { return reply(400, { ok: false, error: "schema" }); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.v !== 1) {
    return reply(400, { ok: false, error: "schema" });
  }
  const { facts, dropped } = validateRunnerFacts(raw);

  const rw = roBucket(env.BUNDLES, { allowPrefix: "rehearsal/" });
  const read = await readLogVersion(rw);
  if (!read) return reply(500, { ok: false, error: "log_unreadable" });
  const { data } = read;
  const log = logHandle(rw, data, params.run, read.etag);

  if (shouldSkip(data.records, params)) return reply(200, { ok: true, verdict: "SKIPPED" });

  const base = { date: params.date, mode: params.mode, part: params.part, trigger: params.trigger,
    run: params.run, at: new Date(now).toISOString() };
  const upsert = (rec) => {
    const i = data.records.findIndex((r) => r.date === rec.date && r.mode === rec.mode &&
      r.part === rec.part && r.trigger === rec.trigger && r.run === rec.run);
    if (i >= 0) data.records.splice(i, 1);
    data.records.unshift(rec);
  };

  const wait = params.mode === "dry" ? null : runLevelWait(params.mode, { facts, dropped });
  if (wait) {
    upsert({ ...base, verdict: "WAIT", code: wait });
    await log.save().catch(() => {});
    return reply(200, { ok: true, verdict: "WAIT" });
  }

  const roster = await readRoster(rw);
  const buyers = await readBuyers(rw);
  const out = outbound(env, roster, log, buyers);

  if (params.part === "links") {
    const r = await links(env, rw, roster, params);
    upsert({ ...base, verdict: null, code: null, persisted: r.persisted });
    await log.save().catch(() => {});
    return reply(200, { ok: true, more: r.more });
  }
  if (params.part === "seed") {
    const r = await seed(env, rw, roster, buyers, params, out, data);
    upsert({ ...base, verdict: null, code: r.code });
    await log.save().catch(() => {});
    return reply(200, { ok: true, codes: r.own });
  }
  return core({ env, rw, params, facts, dropped, roster, log, out, now, base, upsert });
}

// ── the coverage object weekly-send.js would disclose (weekly-send.js:70-71) ─
// plus towns_in_file, which weekly-send.js adds for the email.
const coverageOf = (status, size) => (status && ((status.coverage && status.coverage.disclose) || status.degraded)
  ? { ...(status.coverage || { note: "reduced coverage" }), towns_in_file: townsInFile(status, size) } : null);

// ── part=seed: C20, Sunday only ─────────────────────────────────────────────
// Once per date: a seed record for this date that ATTEMPTED a send (sent,
// failed or capped) blocks every later run, so a failure is never retried.
// Refused outright, before any send, if any seed is not a bare address
// (C20.seed_refused: "Name <a@example.com>" would reach a@example.com), the
// roster cannot be read, either delivery log cannot be read
// (C20.buyer_log_unreadable), any seed is an address found in a roster row
// (active or not, trimmed and lower-cased on both sides, rosterAddresses), or
// any seed is a former or current buyer's address in either delivery log
// (C20.seed_is_buyer, buyerAddresses). Each seed then goes through
// sendInternal, whose lock and daily cap apply again.
const norm1 = (s) => String(s).trim().toLowerCase();
function base64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
async function seed(env, rw, roster, buyers, params, out, data) {
  const own = [];
  if (params.mode !== "sun") return { code: "C20.not_sun", own };
  const seeds = typeof env.REHEARSAL_SEEDS === "string"
    ? env.REHEARSAL_SEEDS.split(",").map(norm1).filter(Boolean).slice(0, 3) : [];
  if (!seeds.length) return { code: "C20.no_seeds", own };
  if (!seeds.every(isBare)) return { code: "C20.seed_refused", own };
  if (!roster.ok) return { code: "roster_unreadable", own };
  if (!buyers || buyers.ok !== true) return { code: "C20.buyer_log_unreadable", own };
  const onRoster = rosterAddresses(roster.rows);
  if (seeds.some((s) => onRoster.has(s))) return { code: "C20.seed_is_roster", own };
  if (seeds.some((s) => buyers.addrs.has(s))) return { code: "C20.seed_is_buyer", own };
  if (data.records.some((r) => r.part === "seed" && r.date === params.date && SEED_ATTEMPTED.has(r.code))) {
    return { code: "C20.already_sent", own };
  }
  let zip = null;
  try { zip = await rw.get("latest-weekly.zip"); } catch { zip = null; }
  if (!zip) return { code: "C20.no_bundle", own };
  const status = await readJsonSafe(rw, "refresh-status.json");
  const m = renderWeekly({ name: SEED_NAME, token: SEED_TOKEN, coverage: coverageOf(status, zip.size), date: params.date });
  const attachments = [{ filename: m.attachmentName, content: base64(await zip.arrayBuffer()) }];
  const results = [];
  for (const s of seeds) {
    const r = await out.sendInternal(s, seedSubject(m.subject, params.date), m.html, attachments);
    results.push(r.result);
    if (r.writeFailed || r.result === "capped") own.push("C18.mail_capped");
    if (r.result === "failed") own.push("C18.mail_failed");
    if (r.result === "refused") own.push("C18.mail_refused");
  }
  const code = results.includes("refused") ? "C20.seed_refused"
    : results.includes("failed") ? "C20.seed_send_failed"
    : results.includes("capped") ? "C20.seed_capped"
    : results.every((x) => x === "off") ? "C20.mail_off" : "C20.sent";
  return { code, own: [...new Set(own)].sort() };
}

// ── C15: the two public pages, through the static-asset binding ────────────
// THE ONE env.ASSETS call. The path must be one of the two literals; anything
// else throws before the binding is touched.
export async function readAsset(env, path) {
  if (path !== "/index.html" && path !== "/offer.html") throw new Error("asset_blocked");
  return env.ASSETS.fetch(new Request(new URL(path, "https://masspermits.com")));
}
const PAGE_MAX = 2 * 1024 * 1024;
async function c15Pages(env) {
  const pages = {};
  for (const path of C15_PAGES) {
    try {
      const r = await readAsset(env, path);
      if (r.status >= 300 && r.status < 400) { pages[path] = { ok: false, code: "redirect" }; continue; }
      if (r.status !== 200) { pages[path] = { ok: false, code: "status" }; continue; }
      pages[path] = { ok: true, text: (await r.text()).slice(0, PAGE_MAX) };
    } catch { pages[path] = { ok: false, code: "unreadable" }; }
  }
  return pages;
}

// ── C19: dl/ and portal-access/ events, list metadata only ─────────────────
// Keys are "<prefix><YYYY-MM-DD>/<epoch-ms>-<8 hex>" (my-leads.js:133,
// leads.js:448). No object body is read. null when a list fails.
const EVENT_KEY = /^(dl|portal-access)\/\d{4}-\d{2}-\d{2}\/(\d{10,16})-/;
async function c19Events(rw, days) {
  const events = [];
  try {
    for (const day of days) {
      for (const prefix of ["dl/", "portal-access/"]) {
        let cursor;
        for (let page = 0; page < 10; page++) {
          const l = await rw.list({ prefix: prefix + day + "/", limit: 1000, cursor, include: ["customMetadata"] });
          for (const o of (l && l.objects) || []) {
            const m = EVENT_KEY.exec(o.key || "");
            const md = o.customMetadata || {};
            const tok = prefix === "dl/" ? md.t : md.tok;
            if (m && typeof tok === "string") events.push({ t: Number(m[2]), tok: tok.slice(0, 8) });
          }
          if (!l || !l.truncated || !l.cursor) break;
          cursor = l.cursor;
        }
      }
    }
  } catch { return null; }
  return events;
}

// ── part=links: C6, in-process ──────────────────────────────────────────────
async function callHandler(handler, env, request) {
  const ro = roBucket(env.BUNDLES);
  const pending = [];
  // The handlers get BUNDLES only (my-leads.js and leads.js read nothing else):
  // no mail key, no Stripe key, no ASSETS.
  const context = { request, env: { BUNDLES: ro }, waitUntil: (p) => { pending.push(p); } };
  let r;
  try {
    r = await handler(context);
  } catch {
    await Promise.allSettled(pending);
    return { error: true, captured: ro.captured };
  }
  await Promise.allSettled(pending);
  const status = r.status;
  const type = r.headers.get("content-type") || "";
  const loc = r.headers.get("location") || "";
  try { if (r.body) await r.body.cancel(); } catch { /* released */ }
  return { status, type, toDownload: status === 302 && loc.startsWith("/api/my-leads"), captured: ro.captured };
}
const synthetic = (extra) => ({ "user-agent": UA, "x-mp-synthetic": "1", ...extra });

async function links(env, rw, roster, params) {
  const key = `rehearsal/links-${params.run}.json`;
  const prev = await readJsonSafe(rw, key);
  // Page 0 always starts a fresh store: a re-run of the same workflow run keeps
  // its run id, and pages from the earlier attempt must not be judged.
  const store = params.page > 0 && prev && prev.pages && prev.date === params.date && prev.mode === params.mode
    ? prev : { date: params.date, mode: params.mode, pages: {} };
  if (!roster.ok) {
    store.pages[params.page] = { rows: [], more: false };
    await rw.put(key, JSON.stringify(store));
    return { more: false, persisted: 0 };
  }
  const portal = await readJsonSafe(rw, "portal.json");
  store.paused = !!(portal && portal.off === true);
  const active = [];
  roster.rows.forEach((r, i) => { if (r && r.email && r.active !== false) active.push({ r, i }); });
  const slice = active.slice(params.page * PAGE_ROWS, params.page * PAGE_ROWS + PAGE_ROWS);
  const rows = [];
  let persisted = 0;
  for (const { r, i } of slice) {
    const token = typeof r.token === "string" ? r.token : "";
    if (!/^[0-9a-f]{32}$/.test(token)) { rows.push({ row: i, no_token: true }); continue; }
    const dl = async (k) => {
      const x = await callHandler(myLeadsGet, env, new Request(
        "https://masspermits.com/api/my-leads?t=" + token + k, { headers: synthetic() }));
      const p = x.captured.filter((c) => c.persisted).length;
      persisted += p;
      return { status: x.status || 0, zip: x.type === "application/zip", error: !!x.error, persisted: p,
        dl: x.captured.filter((c) => c.op === "put" && c.key.startsWith("dl/")).length };
    };
    const weekly = await dl("");
    const monthly = await dl("&k=monthly");
    let leads = { skipped: true };
    if (!store.paused) {
      const x = await callHandler(leadsGet, env, new Request("https://masspermits.com/leads",
        { headers: synthetic({ cookie: "mp_sess=" + token }) }));
      const acc = x.captured.filter((c) => c.op === "put" && c.key.startsWith("portal-access/"));
      const p = x.captured.filter((c) => c.persisted).length;
      persisted += p;
      const st = acc[0] && acc[0].customMetadata && acc[0].customMetadata.st;
      leads = { status: x.status || 0, access: acc.length, st: st === "ok" || st === "red" ? st : null,
        persisted: p, to_download: !!x.toDownload, error: !!x.error };
    }
    rows.push({ row: i, weekly, monthly, leads });
  }
  const more = (params.page + 1) * PAGE_ROWS < active.length;
  store.pages[params.page] = { rows, more };
  if (more && params.page >= MAX_PAGE) store.too_many = true;
  await rw.put(key, JSON.stringify(store));
  return { more: more && params.page < MAX_PAGE, persisted };
}

// ── Stripe reads and reconcile() (C7 keyed half, C8, mon-post step 2) ──────
// Every read goes through out.stripeGet (GET to the Stripe API origin only).
// Without a key each reader returns unreadable "no-key" and makes no call.
// reconcile() runs whenever the roster is readable, key or not: without Stripe
// it still runs its tripwire and roster-only identity scan. Its return value
// is bound ONLY to `recon` and read ONLY by mapReconcile().
const csv = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);
async function stripeSide(env, out, roster, sendLog, sendLogOk, now, withC8) {
  const key = typeof env.STRIPE_READ_KEY === "string" ? env.STRIPE_READ_KEY : "";
  const opts = { key, apiVersion: STRIPE_API_VERSION, fetchImpl: out.stripeGet };
  const stripeResult = await listStripeSubscriptions({ ...opts, expandCustomer: env.STRIPE_NO_EXPAND !== "1" });
  const webhookResult = await listStripeWebhookEndpoints(opts);
  const c8reads = withC8 ? {
    prices: await listStripePrices(opts),
    promos: await listStripePromotionCodes(opts),
    links: await listStripePaymentLinks(opts),
  } : {};
  const products = { masspermits_prices: csv(env.MASSPERMITS_PRICE_IDS), other_prices: csv(env.OTHER_PRICE_IDS),
    masspermits: csv(env.MASSPERMITS_PRODUCT_IDS), other: csv(env.OTHER_PRODUCT_IDS) };
  const siteHost = env.SITE_HOST || "masspermits.com";
  const keyed = !!key && stripeResult.readable === true;
  let mapped = [];
  if (roster.ok) {
    const recon = await reconcile({ roster: roster.rows, rosterReadable: true, sendLog: sendLogOk ? sendLog : [],
      sendLogReadable: sendLogOk, stripeResult, webhookResult, products, siteHost, now });
    mapped = mapReconcile(recon, { rows: roster.rows, stripeResult, products, keyed });
  }
  return {
    stripe: { keyed: !!key, readable: stripeResult.readable === true, reason: stripeResult.reason || null,
      subs: stripeResult.readable ? stripeResult.subs : [] },
    c8: { keyed: !!key, webhookResult, siteHost, priceIds: products.masspermits_prices,
      productIds: products.masspermits, ...c8reads },
    priceIds: products.masspermits_prices, mapped,
  };
}

// ── part=core: every check, the verdict, the one mail ──────────────────────
async function core(ctx) {
  const { env, rw, params, facts, dropped, roster, log, out, now, base, upsert } = ctx;
  const { mode, date, run } = params;
  const data = log.data;
  const inp = await gather({ BUNDLES: rw }, { hash: false });
  const heads = { weeklyZip: inp.weekly, monthlyZip: inp.monthly,
    weeklyHtml: await headSafe(rw, "latest-weekly.html") };
  const sendLog = inp.log;
  const sendLogOk = Array.isArray(sendLog);
  const [inboxState, ack, funnel] = await Promise.all([
    readJsonSafe(rw, "inbox-watchdog-state.json"),
    readJsonSafe(rw, "rehearsal-ack.json"),
    readJsonSafe(rw, "funnel-metrics.json"),
  ]);
  // C7 and C8 run in sat, sun and dry; mon-post needs reconcile() for step 2;
  // mon-pre reads nothing from Stripe.
  const sx = mode === "mon-pre" ? { stripe: null, c8: null, priceIds: [], mapped: [] }
    : await stripeSide(env, out, roster, sendLog, sendLogOk, now, mode !== "mon-post");
  const { stripe, priceIds, mapped } = sx;
  const coverage = coverageOf(inp.status, inp.weekly ? inp.weekly.size : undefined);
  const c = { facts, dropped, mode, date, now, status: inp.status, heads, inp, sendLog, sendLogOk, roster,
    inboxState, stripe, priceIds, funnel, coverage, weeklySize: inp.weekly ? inp.weekly.size : undefined,
    render: renderWeekly };
  const monPreRecs = data.records.filter((r) => r.part === "core" && r.mode === "mon-pre" &&
    r.date === date && r.verdict && r.verdict !== "WAIT");
  const linksPersisted = data.records.filter((r) => r.part === "links" &&
    dateMs(r.date) > dateMs(date) - 3 * DAY && dateMs(r.date) <= dateMs(date))
    .reduce((n, r) => n + (r.persisted || 0), 0);

  let results = [];
  let sunday = null;
  if (mode === "mon-post") {
    results.push(...checkMonPost({ ...c, monPre: monPreRecs, linksPersisted, mapped }));
  } else {
    const store = await readJsonSafe(rw, `rehearsal/links-${run}.json`);
    const c0 = checkC0(c);
    results.push(...c0, ...checkC1(c), ...checkC2(c), ...checkC3(c), ...checkC4(c));
    if (mode !== "mon-pre") results.push(...checkC5(c));
    results.push(...checkC6({ roster, store }));
    if (mode !== "mon-pre") results.push(...checkC7({ ...c, mapped }), ...checkC8({ ...sx.c8, facts, dropped, mapped }));
    results.push(...checkC9(c));
    if (mode !== "mon-pre") results.push(...checkC14(c));
    results.push(...checkC17(c));
    if (mode !== "mon-pre") results.push(...await extended(env, rw, c, data, run));
    if (mode === "mon-pre") {
      const sunDate = isoDay(dateMs(date) - DAY);
      sunday = await readJsonSafe(rw, `rehearsal/${sunDate}.json`);
      if (sunday && (typeof sunday !== "object" || !sunday.verdict)) sunday = null;
      const sunCore = data.records.filter((r) => r.part === "core" && r.mode === "sun" && r.date === sunDate);
      const mp = checkMonPre({ ...c, sunday, sunCore });
      results.push(...mp);
      if (mp.ordering) results.push(...checkMonPost({ ...c, monPre: monPreRecs, linksPersisted }));
    }
    // C0 NO-GO: the deployed Function is not the one on main, so C3-C8 are
    // judging unknown code.
    if (c0.some((r) => r.result === "NO-GO")) {
      const blocked = new Set(["C3", "C4", "C5", "C6", "C7", "C8"]);
      const ids = [...new Set(results.filter((r) => blocked.has(r.id)).map((r) => r.id))];
      results = results.filter((r) => !blocked.has(r.id))
        .concat(ids.map((id) => res(id, "BLIND", id + ".c0_blocked")));
    }
  }
  const prevCore = data.records.filter((r) => r.part === "core" && r.run !== run && r.verdict);
  const since = prevCore.length ? Date.parse(prevCore[0].at || "") || now - 7 * DAY : now - 7 * DAY;
  results.push(...checkC18(data.mail, since, run));
  results = applyAcks(results, ack, date);
  const verdict = verdictOf(results, false);

  // C18: at most one mail per run, to the owner only.
  const prev = data.records.filter((r) => r.part === "core" && r.run !== run && r.date === date &&
    r.mode === mode && r.verdict && r.verdict !== "WAIT");
  let mail = "none";
  const own = [];
  if (shouldMail({ mode, verdict, results, prev, sunday })) {
    const d = composeDigest(results, { verdict, mode, date, rosterReadable: roster.ok, notBuilt: NOT_BUILT,
      ciOnly: CI_ONLY });
    const counted = (v) => (typeof v === "string" && v.trim() ? v : null);
    const to = counted(env.REHEARSAL_TO) || counted(env.OWNER_EMAIL) || undefined;
    const r = await out.sendInternal(to, d.subject, d.html);
    mail = r.result;
    if (r.writeFailed || r.result === "capped") own.push("C18.mail_capped");
    if (r.result === "failed") own.push("C18.mail_failed");
    if (r.result === "refused") own.push("C18.mail_refused");
  }
  const codes = [...new Set([...nogoCodes(results), ...own])].sort();

  // Worst result per check, and every non-PASS code: codes only, no buyer.
  const rank = { PASS: 0, WARN: 1, WAIT: 2, BLIND: 3, "NO-GO": 4 };
  const checks = {};
  for (const r of results) {
    if (!(r.id in checks) || rank[r.result] > rank[checks[r.id]]) checks[r.id] = r.result;
  }
  const findings = [...new Set(results.filter((r) => r.result !== "PASS")
    .map((r) => `${r.result} ${r.code}${r.acked ? " acked" : ""}`))];
  const live = inp.status && inp.status.coverage && inp.status.coverage.live_sources;
  const rec = { ...base, verdict, code: codes[0] || null, mail, checks, findings,
    live_sources: Number.isInteger(live) ? live : null };
  if (mode === "mon-pre") {
    rec.bundle_etag = (inp.weekly && inp.weekly.etag) || null;
    rec.rowset_sha256 = (inp.status && inp.status.bundle && inp.status.bundle.weekly &&
      inp.status.bundle.weekly.rowset_sha256) || null;
  }
  upsert(rec);
  if (mode === "sun") {
    const w = inp.status && inp.status.bundle && inp.status.bundle.weekly;
    await rw.put(`rehearsal/${date}.json`, JSON.stringify({
      date, run, verdict, mail, checks,
      bundle_etag: (inp.weekly && inp.weekly.etag) || null,
      rowset_sha256: (w && w.rowset_sha256) || null,
      rows: w && typeof w.rows === "number" ? w.rows : null,
      live_sources: (inp.status && inp.status.coverage && inp.status.coverage.live_sources) ?? null,
    })).catch(() => {});
  }
  await log.save().catch(() => {});
  return reply(200, { ok: true, verdict, more: false, codes });
}

// ── the Extended checks of sat, sun and dry (R2b, R3b) ──────────────────────
async function extended(env, rw, c, data, run) {
  const { roster, date, mode } = c;
  const prev = data.records.find((r) => r.part === "core" && r.run !== run && r.date <= date &&
    Number.isInteger(r.live_sources));
  const out = [...checkC10(c), ...checkC11(c), ...checkC12({ ...c, prevLive: prev ? prev.live_sources : null }),
    ...checkC13(c)];
  out.push(...checkC15({ roster, pages: await c15Pages(env) }), ...checkC15Runner(c));
  const plan = roster.ok ? c19Plan(c) : null;
  const events = plan && !plan.truncated ? await c19Events(rw, plan.days) : null;
  out.push(...checkC19({ roster, plan, events, now: c.now }));
  const seedRec = data.records.find((r) => r.part === "seed" && r.date === date && typeof r.code === "string");
  let report = null;
  for (const d of reportSundays(date)) {
    report = seedReport(await readJsonSafe(rw, `rehearsal/seed-${d}.json`), d);
    if (report) break;
  }
  let rendered = false;
  if (mode === "dry") {
    try {
      const m = renderWeekly({ name: SEED_NAME, token: SEED_TOKEN, coverage: c.coverage, date });
      rendered = typeof m.html === "string" && m.html.length > 0 && seedSubject(m.subject, date).endsWith(")");
    } catch { rendered = false; }
  }
  out.push(...checkC20({ mode, seedCode: seedRec ? seedRec.code : null, report, rendered }));
  const a = env.REHEARSAL_R20_DONE;
  out.push(...checkC21({ attested: typeof a === "string" && a.trim() !== "" && a.trim() !== "0" }));
  // R3b: the DNS baseline, and what Stripe does in the next 8 days.
  out.push(...checkC22(c), ...checkRenewals({ roster, stripe: c.stripe, priceIds: c.priceIds, now: c.now }));
  return out;
}
