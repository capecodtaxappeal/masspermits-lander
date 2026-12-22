// The stop list (optout.json): every automatic prospect or reader email checks
// it first, and fails closed when it cannot be read.
//
//   node functions/api/optout.test.mjs
//
// WHY THIS FILE EXISTS. The sample follow-ups said: Reply "stop" to opt out.
// Nothing read the replies, so a sample requester who replied "Stop" on
// 2026-12-01 still got the stage-2 pricing follow-up on 2026-12-04. The first
// nurture case below replays that shape (a stage-2 prospect, due for email 3,
// whose address is on the stop list) and must send nothing.
//
// TEST METHOD: the shipped functions/ tree is copied into a temp dir with a
// {"type":"module"} package.json, and ONLY _github-oidc.js is replaced, by a
// stub that says ok (a local process cannot mint an Actions token). R2 is the
// shared in-memory fake, and fetch is the shared stub that records Resend
// calls, serves the public feed fixtures and THROWS on any other URL. Nothing
// leaves the machine. Every address is on the reserved example.com domain.

import { mkdtempSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { makeRunner, makeFetchStub, resendFixture, fakeR2, REPO } from "../../test/rehearsal/harness.mjs";

const { check, done } = makeRunner("optout.test.mjs");

// ---- the shipped tree, OIDC stubbed ----------------------------------------
const tmp = mkdtempSync(join(tmpdir(), "mp-optout-"));
cpSync(join(REPO, "functions"), join(tmp, "functions"), { recursive: true });
writeFileSync(join(tmp, "package.json"), JSON.stringify({ type: "module" }));
writeFileSync(join(tmp, "functions/api/_github-oidc.js"),
  "export async function verifyGitHubOIDC() { return { ok: true, payload: {} }; }\n");
const load = (rel) => import(pathToFileURL(join(tmp, rel)).href + "?v=" + randomUUID());

// ---- fetch: Resend recorded, feeds served, everything else refused ----------
const RESEND = "https://api.resend.com/emails";
const rs = resendFixture(RESEND);
const FEED = { _window_total: 2, _window_from: "2026-12-14", _window_to: "2026-12-18",
  items: [
    { title: "Roofing permit at 12 M*** St, Exampleton", _town: "Exampleton", _trade: "Roofing",
      _value: 48000, date_published: "2026-12-14T00:00:00Z" },
    { title: "Solar permit at 4 O** Rd, Sampleville", _town: "Sampleville", _trade: "Solar",
      _value: 31000, date_published: "2026-12-18T00:00:00Z" },
  ] };
const notFound = () => new Response("not found", { status: 404 });
const stub = makeFetchStub({
  [RESEND]: rs.handler,
  "https://masspermits.com/feed/*": () => new Response(JSON.stringify(FEED), { status: 200 }),
  "https://masspermits.com/tradefit.json": notFound,
  "https://masspermits.com/lifecycle_facts.json": notFound,
});
globalThis.fetch = stub.fetch;

// ---- addresses and fixtures ------------------------------------------------
const STOPPED = "stopped.prospect@example.com";   // replied "stop"
const STOPPED2 = "second.stop@example.com";       // replied "stop", stage 1
const CONTROL = "still.interested@example.com";   // never asked to stop
const NOW = Date.now();
const DAY = 86400_000;
const iso = (ms) => new Date(ms).toISOString();
// The list as a hand edit might leave it: capitals, padding, a blank line.
const LIST = (emails) => ({ version: 1, updated: iso(NOW - 3600_000), emails });
const STOP_LIST = LIST(["  Stopped.Prospect@Example.COM ", "", "SECOND.stop@example.com\t"]);
const ENV = (w) => ({ BUNDLES: w.bucket, RESEND_API_KEY: "re_test_key",
  FROM_EMAIL: "MassPermits <leads@example.com>" });
const ROSTER = [{ email: "payer@example.com", name: "Pat Testperson", customer: "cus_TEST1", active: true }];

let ipN = 0;
async function call(mod, handler, w, path, init = {}) {
  const before = rs.sent.length;
  const headers = { "cf-connecting-ip": "203.0.113." + (++ipN % 250), ...(init.headers || {}) };
  const req = new Request("https://masspermits.com" + path, { method: "POST", ...init, headers });
  const r = await mod[handler]({ request: req, env: ENV(w) });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not json */ }
  const mail = rs.sent.slice(before);
  const to = mail.flatMap((m) => m.to.map((t) => String(t).trim().toLowerCase()));
  return { status: r.status, body, text, to, mail };
}
const stageOf = (w, email) => {
  const s = w.store.get("prospects/" + encodeURIComponent(email));
  return s ? s.customMetadata.stage : undefined;
};
const bodyOf = (w, email) => JSON.parse(w.text("prospects/" + encodeURIComponent(email)) || "null");
const putsTo = (w, prefix) => w.ops.filter((o) => o.op === "put" && o.key.startsWith(prefix)).length;

// =============================================================================
// 1. the helper
// =============================================================================
{
  const { readOptout, isOptedOut, normEmail, OPTOUT_KEY } = await load("functions/api/_optout.js");
  check("helper: the key is optout.json", OPTOUT_KEY === "optout.json");
  const set = await readOptout(fakeR2({ "optout.json": STOP_LIST }).bucket);
  check("helper: returns a Set of trimmed, lower-cased addresses, blank entries dropped",
    set instanceof Set && set.size === 2 && set.has(STOPPED) && set.has(STOPPED2), [...set].join(","));
  check("helper: a recipient with capitals and spaces still matches",
    isOptedOut(set, "  STOPPED.prospect@EXAMPLE.com  ") && !isOptedOut(set, CONTROL));
  check("helper: normEmail trims and lower-cases", normEmail("  A.B@Example.COM\n") === "a.b@example.com");

  const bad = [
    ["missing", undefined, /optout\.json missing/],
    ["not JSON", "{not json", /optout\.json unparseable/],
    // A hand edit that breaks the JSON next to an address: the parser's own
    // message would quote it, so it must not reach the error.
    ["broken JSON around an address", `{"version":1,"emails":["${CONTROL}" "${STOPPED}"]}`, /optout\.json unparseable/],
    ["an array", "[]", /not an object/],
    ["version 2", JSON.stringify({ version: 2, emails: [] }), /version is not 1/],
    ["version \"1\" as a string", JSON.stringify({ version: "1", emails: [] }), /version is not 1/],
    ["emails not an array", JSON.stringify({ version: 1, emails: "a@example.com" }), /emails is not an array/],
    ["an entry that is an object", JSON.stringify({ version: 1, emails: [{ email: CONTROL }] }), /entry 0 is not a string/],
    ["an entry with no @", JSON.stringify({ version: 1, emails: [CONTROL, "nobody-at-example"] }), /entry 1 is not a bare email address/],
    // Review 12-21: these used to pass the old includes("@") check, never
    // matched a recipient, and so failed OPEN (the listed person was mailed).
    ["an entry pasted as 'Name <addr>'", JSON.stringify({ version: 1, emails: [CONTROL, "A Person <nobody.x@example.com>"] }), /entry 1 is not a bare email address/],
    ["an entry with mailto:", JSON.stringify({ version: 1, emails: [CONTROL, "mailto:nobody.x@example.com"] }), /entry 1 is not a bare email address/],
    ["an entry with a trailing comma", JSON.stringify({ version: 1, emails: [CONTROL, "nobody.x@example.com,"] }), /entry 1 is not a bare email address/],
    ["an entry with a trailing dot", JSON.stringify({ version: 1, emails: [CONTROL, "nobody.x@example.com."] }), /entry 1 is not a bare email address/],
    ["an entry with no dotted domain", JSON.stringify({ version: 1, emails: [CONTROL, "nobody.x@localhost"] }), /entry 1 is not a bare email address/],
    // Re-review 12-21: the ban-list regex let these through (and they mailed the person).
    ["an entry with a leading zero-width space", JSON.stringify({ version: 1, emails: [CONTROL, "\u200Bnobody.x@example.com"] }), /entry 1 is not a bare email address/],
    ["an entry with a zero-width space after the @", JSON.stringify({ version: 1, emails: [CONTROL, "nobody.x@\u200Bexample.com"] }), /entry 1 is not a bare email address/],
    ["an entry with a leading asterisk", JSON.stringify({ version: 1, emails: [CONTROL, "*nobody.x@example.com"] }), /entry 1 is not a bare email address/],
    ["an entry with a leading hyphen", JSON.stringify({ version: 1, emails: [CONTROL, "-nobody.x@example.com"] }), /entry 1 is not a bare email address/],
    ["an entry with a leading smart quote", JSON.stringify({ version: 1, emails: [CONTROL, "\u201Cnobody.x@example.com"] }), /entry 1 is not a bare email address/],
    ["an entry whose TLD ends in hyphens", JSON.stringify({ version: 1, emails: [CONTROL, "nobody.x@example.com--replied"] }), /entry 1 is not a bare email address/],
    ["an entry pasted with its R2 prefix", JSON.stringify({ version: 1, emails: [CONTROL, "prospects/nobody.x@example.com"] }), /entry 1 is not a bare email address/],
    ["an entry with a Cyrillic lookalike letter", JSON.stringify({ version: 1, emails: [CONTROL, "nobody.x@ex\u0430mple.com"] }), /entry 1 is not a bare email address/],
  ];
  {
    // Real addresses must be ACCEPTED, or honoring one stop would stop all marketing mail.
    const real = ["o'brien@example.com", "john.o'neil@example.com", "d'angelo.builders@example.com",
      "first.last+tag@sub.example.co", "joe_smith@my-company.com", "a@b.co", "123@example.com", "x@example.xn--p1ai"];
    let err = null, set = null;
    try { set = await readOptout(fakeR2({ "optout.json": JSON.stringify({ version: 1, emails: real }) }).bucket); } catch (e) { err = e; }
    check("helper: real addresses incl. apostrophes, plus tags and punycode TLDs are accepted",
      !err && set && real.every((a) => set.has(a)), err && err.message);
  }
  for (const [label, raw, re] of bad) {
    const init = raw === undefined ? {} : { "optout.json": raw };
    let err = null;
    try { await readOptout(fakeR2(init).bucket); } catch (e) { err = e; }
    check(`helper: optout.json ${label} -> throws (fail closed)`, !!err && re.test(err.message), err && err.message);
    check(`helper: optout.json ${label} -> the error names no address`,
      !!err && !/@/.test(err.message) && !err.message.includes("nobody"), err && err.message);
  }
  let thrown = null;
  const broken = { async get() { throw new Error("r2 down"); } };
  try { await readOptout(broken); } catch (e) { thrown = e; }
  check("helper: an R2 read that throws -> throws (fail closed)", !!thrown && /optout\.json read failed/.test(thrown.message));
}

// =============================================================================
// 2. nurture.js (the drip that mailed the stop reply)
// =============================================================================
// list null means optout.json is absent.
function nurtureWorld(list = STOP_LIST, extra = {}) {
  const init = {
    "subscribers.json": ROSTER,
    // The incident's shape: stage 2, ten days in, last mail three days ago,
    // so email 3 ("Want fresh MA permit leads every Monday?") is due.
    [`prospects/${encodeURIComponent(STOPPED)}`]: { __r2: { customMetadata:
      { stage: "2", ts: iso(NOW - 10 * DAY), trade: "Roofing", last: iso(NOW - 3 * DAY) } }, value: "{}" },
    [`prospects/${encodeURIComponent(STOPPED2)}`]: { __r2: { customMetadata:
      { stage: "1", ts: iso(NOW - 4 * DAY), trade: "Solar" } }, value: "{}" },
    [`prospects/${encodeURIComponent(CONTROL)}`]: { __r2: { customMetadata:
      { stage: "1", ts: iso(NOW - 4 * DAY), trade: "Roofing" } }, value: "{}" },
    ...extra,
  };
  if (list !== null) init["optout.json"] = list;
  return fakeR2(init);
}
{
  const nu = await load("functions/api/nurture.js");
  const w = nurtureWorld();
  const r = await call(nu, "onRequest", w, "/api/nurture");
  check("nurture: 200 ok with a readable stop list", r.status === 200 && r.body && r.body.ok === true, r.text);
  check("nurture: the stage-2 prospect who replied stop gets NO email 3 (the 12-04 incident)",
    !r.to.includes(STOPPED), r.to.join(","));
  check("nurture: the stage-1 prospect on the list gets NO email 2", !r.to.includes(STOPPED2), r.to.join(","));
  check("nurture: the unlisted prospect still gets email 2 (the check is not vacuous)",
    r.to.length === 1 && r.to[0] === CONTROL && r.mail[0].subject === "3 ways contractors turn permits into jobs",
    r.to.join(","));
  check("nurture: suppressed_optout counts both listed prospects",
    r.body.suppressed_optout === 2 && r.body.stopped === 2 && r.body.sent_followup1 === 1 && r.body.sent_followup2 === 0,
    r.text);
  check("nurture: both listed prospects are moved to stage \"stopped\" (metadata)",
    stageOf(w, STOPPED) === "stopped" && stageOf(w, STOPPED2) === "stopped",
    `${stageOf(w, STOPPED)},${stageOf(w, STOPPED2)}`);
  check("nurture: ... and in the body, with the time it stopped",
    bodyOf(w, STOPPED).stage === "stopped" && typeof bodyOf(w, STOPPED).stopped === "string");
  check("nurture: the unlisted prospect advanced normally to stage 2", stageOf(w, CONTROL) === "2");
  check("nurture: the response carries no address", !/@/.test(r.text), r.text);

  // A later run, even 30 days later, never picks a stopped prospect up again.
  const realNow = Date.now;
  Date.now = () => NOW + 30 * DAY;
  let r2;
  try { r2 = await call(nu, "onRequest", w, "/api/nurture"); } finally { Date.now = realNow; }
  check("nurture: a run 30 days later mails neither stopped prospect",
    !r2.to.includes(STOPPED) && !r2.to.includes(STOPPED2), r2.to.join(","));
  check("nurture: ... the unlisted one gets email 3 on schedule", r2.to.length === 1 && r2.to[0] === CONTROL, r2.to.join(","));
  check("nurture: ... and stopped is terminal: no further writes for them",
    stageOf(w, STOPPED) === "stopped" && stageOf(w, STOPPED2) === "stopped" && r2.body.stopped === 0);

  // The same world with an EMPTY list mails all three, so the suppression
  // above is the stop list's doing and not a fixture that was never due.
  const w3 = nurtureWorld(LIST([]));
  const r3 = await call(nu, "onRequest", w3, "/api/nurture");
  check("nurture: with an empty list the same fixture mails all three (the cases above were live)",
    r3.to.length === 3 && r3.to.includes(STOPPED) && stageOf(w3, STOPPED) === "done" && stageOf(w3, STOPPED2) === "2",
    r3.to.join(","));

  // Case and whitespace the other way round: a prospect key with capitals
  // (a hand-made object) against a lower-case list entry.
  const MIXED = "Mixed.Case@Example.com";
  const w4 = nurtureWorld(LIST(["mixed.case@example.com"]), {
    [`prospects/${encodeURIComponent(MIXED)}`]: { __r2: { customMetadata:
      { stage: "1", ts: iso(NOW - 4 * DAY), trade: "Roofing" } }, value: "{}" },
  });
  const r4 = await call(nu, "onRequest", w4, "/api/nurture");
  check("nurture: a prospect key with capitals matches a lower-case list entry",
    !r4.to.includes(MIXED.toLowerCase()) && stageOf(w4, MIXED) === "stopped", r4.to.join(","));

  // FAIL CLOSED: no list, or a list that cannot be read, sends nothing at all.
  for (const [label, list] of [["missing", null], ["not JSON", "{not json"], ["wrong version", { version: 2, emails: [] }],
                               ["an entry that is not an address", { version: 1, emails: ["stop"] }],
                               ["an entry pasted as 'Name <addr>'", { version: 1, emails: [`A Person <${STOPPED}>`] }],
                               ["an entry with mailto:", { version: 1, emails: [`mailto:${STOPPED}`] }],
                               ["an entry with a trailing comma", { version: 1, emails: [`${STOPPED},`] }]]) {
    const wx = nurtureWorld(list);
    const x = await call(nu, "onRequest", wx, "/api/nurture");
    check(`nurture: optout.json ${label} -> 500, ok:false, ZERO Resend calls`,
      x.status === 500 && x.body && x.body.ok === false && x.to.length === 0, `${x.status} ${x.to.join(",")}`);
    check(`nurture: optout.json ${label} -> a clear error that names the stop list and no address`,
      x.body && /optout\.json/.test(x.body.error) && /stop/.test(x.body.error) && !/@/.test(x.body.error), x.text);
    check(`nurture: optout.json ${label} -> no prospect written`, putsTo(wx, "prospects/") === 0);
  }
}

// =============================================================================
// 3. newsletter-send.js (the weekly digest)
// =============================================================================
// list null means optout.json is absent.
function digestWorld(list = STOP_LIST) {
  const init = {
    "refresh-status.json": { ok: true, ran_at: iso(NOW - 3600_000) },
    "subscribers.json": ROSTER,
    [`newsletter/${encodeURIComponent(STOPPED)}`]: { __r2: { customMetadata: { c: "1", tok: "t1", town: "" } }, value: "" },
    [`newsletter/${encodeURIComponent(CONTROL)}`]: { __r2: { customMetadata: { c: "1", tok: "t2", town: "" } }, value: "" },
  };
  if (list !== null) init["optout.json"] = list;
  return fakeR2(init);
}
{
  const nd = await load("functions/api/newsletter-send.js");
  const r = await call(nd, "onRequest", digestWorld(), "/api/newsletter-send");
  check("digest: 200 ok with a readable stop list", r.status === 200 && r.body && r.body.ok === true, r.text);
  check("digest: a confirmed reader on the stop list gets nothing", !r.to.includes(STOPPED), r.to.join(","));
  check("digest: the unlisted reader still gets it", r.to.length === 1 && r.to[0] === CONTROL, r.to.join(","));
  check("digest: suppressed_optout = 1, sent = 1", r.body.suppressed_optout === 1 && r.body.sent === 1, r.text);

  const all = await call(nd, "onRequest", digestWorld(LIST([STOPPED, CONTROL.toUpperCase()])), "/api/newsletter-send");
  check("digest: every reader listed -> ok, nothing sent, counted", all.status === 200 && all.to.length === 0 &&
    all.body.suppressed_optout === 2, all.text);

  for (const [label, list] of [["missing", null], ["not JSON", "{not json"],
                               ["an entry pasted as 'Name <addr>'", { version: 1, emails: [`A Person <${STOPPED}>`] }],
                               ["an entry with mailto:", { version: 1, emails: [`mailto:${STOPPED}`] }],
                               ["an entry with a trailing comma", { version: 1, emails: [`${STOPPED},`] }]]) {
    const x = await call(nd, "onRequest", digestWorld(list), "/api/newsletter-send");
    check(`digest: optout.json ${label} -> 500, ok:false, ZERO Resend calls, error names the stop list`,
      x.status === 500 && x.body && x.body.ok === false && x.to.length === 0 && /optout\.json/.test(x.body.error),
      `${x.status} ${x.text}`);
  }
}

// =============================================================================
// 4. request-sample.js (transactional: the sample still goes, no drip)
// =============================================================================
{
  const rq = await load("functions/api/request-sample.js");
  const post = (w, email) => call(rq, "onRequestPost", w, "/api/request-sample", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, trade: "Roofing", area: "capecod" }) });

  const w = fakeR2({ "optout.json": STOP_LIST, "subscribers.json": ROSTER });
  const NEWSTOP = STOPPED2.toUpperCase();   // a listed address typed in capitals
  const r = await post(w, NEWSTOP);
  const toThem = r.mail.filter((m) => m.to.map((t) => t.toLowerCase()).includes(STOPPED2));
  check("sample: a listed address that asks for the sample still gets the sample it asked for",
    r.status === 200 && toThem.length === 1 && /^Your MassPermits sample file/.test(toThem[0].subject), r.to.join(","));
  check("sample: ... but is enrolled at stage \"stopped\", never \"1\"",
    stageOf(w, STOPPED2) === "stopped" && bodyOf(w, STOPPED2).stage === "stopped", stageOf(w, STOPPED2));
  const owner = r.mail.find((m) => /^Free-sample request/.test(m.subject));
  check("sample: the owner heads-up says they are NOT in the drip",
    !!owner && owner.html.includes("NOT in the") && !owner.html.includes("are in the nurture drip"));

  const r2 = await post(w, CONTROL);
  check("sample: an unlisted address is enrolled at stage \"1\" as before",
    r2.status === 200 && r2.to.includes(CONTROL) && stageOf(w, CONTROL) === "1");

  // End to end: four days later the drip mails the unlisted one only.
  const nu = await load("functions/api/nurture.js");
  const realNow = Date.now;
  Date.now = () => NOW + 4 * DAY;
  let d;
  try { d = await call(nu, "onRequest", w, "/api/nurture"); } finally { Date.now = realNow; }
  check("sample -> drip: four days later only the unlisted requester gets a follow-up",
    d.status === 200 && d.to.length === 1 && d.to[0] === CONTROL, d.to.join(","));

  // Stop list unreadable at signup: the sample (asked for) still goes and the
  // prospect is enrolled at stage 1; the drip is the gate, and it fails closed.
  const wm = fakeR2({ "subscribers.json": ROSTER });
  const rm = await post(wm, CONTROL);
  check("sample: optout.json missing -> the requested sample still goes, enrolled at stage 1",
    rm.status === 200 && rm.to.includes(CONTROL) && stageOf(wm, CONTROL) === "1");
  Date.now = () => NOW + 4 * DAY;
  let dm;
  try { dm = await call(nu, "onRequest", wm, "/api/nurture"); } finally { Date.now = realNow; }
  check("sample: ... and the drip then sends nothing while the list is missing",
    dm.status === 500 && dm.to.length === 0, `${dm.status} ${dm.to.join(",")}`);
}

// =============================================================================
// 5. lifecycle-send.js (win-back is marketing; service mail is not)
// =============================================================================
{
  const ls = await load("functions/api/lifecycle-send.js");
  const T = (d) => d.repeat(32);
  const subs = [
    { email: "  Stopped.Prospect@Example.com", name: "A", token: T("a"), active: true, since: iso(NOW - 2 * DAY) },
    { email: STOPPED2, name: "B", token: T("b"), active: false, since: iso(NOW - 90 * DAY), cancelled: iso(NOW - 31 * DAY).slice(0, 10) },
    { email: CONTROL, name: "C", token: T("c"), active: false, since: iso(NOW - 90 * DAY), cancelled: iso(NOW - 31 * DAY).slice(0, 10) },
  ];
  const world = (list) => {
    const init = { "subscribers.json": subs, "feed-send-log.json": [] };
    if (list !== undefined) init["optout.json"] = list;
    return fakeR2(init);
  };
  // Dry run (no send=1): decides and renders, sends nothing, writes nothing.
  const r = await call(ls, "onRequest", world(STOP_LIST), "/api/lifecycle-send");
  check("lifecycle: dry run, 200 ok, zero Resend calls", r.status === 200 && r.body.ok === true && r.to.length === 0, r.text);
  check("lifecycle: the cancelled row on the stop list is withheld from the win-back, the paying row on it is NOT",
    r.body.suppressed_optout === 1 && r.body.optout_ok === true && r.body.subscribers === 3 && r.body.considered === 2, r.text);

  const m = await call(ls, "onRequest", world(undefined), "/api/lifecycle-send");
  check("lifecycle: optout.json missing -> every cancelled row withheld (no win-back), service mail still runs",
    m.status === 200 && m.body.ok === true && m.body.optout_ok === false && m.body.suppressed_optout === 2 &&
    m.body.considered === 1 && /optout\.json missing/.test(m.body.optout_error || ""), m.text);
  check("lifecycle: the responses carry no address", !/@/.test(r.text) && !/@/.test(m.text));
}

check("no fetch to any URL outside the fixtures", stub.unexpected.length === 0, stub.unexpected.join(","));
done();
