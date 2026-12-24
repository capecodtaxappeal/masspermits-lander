// Jobs up front: the paid Monday email may gain jobs, and may never lose anything.
//
//   node functions/api/jobs_up_front.test.mjs
//
// Runs the SHIPPED weekly-send.js and _jobs_up_front.js against an in-memory R2 and a
// fetch stub that answers only the Resend URL. Nothing leaves the process. Every person,
// company and street here is invented. "Today's email" is renderWeekly(), which
// rehearsal_mirror.test.mjs holds byte for byte equal to the sender's own words.

import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderWeekly } from "./_rehearsal_mail.js";
import * as J from "./_jobs_up_front.js";
import { REPO, readText, API_DIR, fakeR2, makeFetchStub, resendFixture, makeRunner, loadWeeklySend, tok, zipBytes } from "../../test/rehearsal/harness.mjs";

const resend = resendFixture("https://api.resend.com/emails");
const stub = makeFetchStub({ [resend.url]: resend.handler });
globalThis.fetch = stub.fetch;
const { check, done } = makeRunner("jobs_up_front.test.mjs");

const MD5 = "0123456789abcdef0123456789abcdef", DAY = 86400_000;
const day = (n) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);     // n days before today
const COVERAGE = { live_sources: 55, expected_sources: 140, disclose: true, monthly_sources: ["Eastport, MA", "Westport, MA"] };
const TOWNS = 80, ZIP = zipBytes(256);                                            // the zip's own town count, and the zip
const TOWN_LINE = "<p>This week's file covers 80 Massachusetts towns. Some towns report once a month or less, so their jobs arrive in batches.</p>";
const BUTTON_LINE = '<p style="font-size:14px;color:#556">The download button is under the jobs.</p>';
const SUBS = [
  { email: "Tina.Tile@example.com", name: "Tina Tile", active: true, token: tok("a") },
  { email: "dan.board@example.com", name: "Dan Board", active: true, token: tok("b") },
  { email: "new.person@example.com", name: "", active: true, token: "" },
  { email: "own.list@example.com", name: "Olive List", active: true, token: tok("d") },
];
const job = (o) => ({ town: "Eastport", region: "Cape Cod and Islands", address: "1 Test Rd", zip: "", work: "Kitchen remodel.", date: day(2),
  status: "issued", value: 0, company: "", fit: { any: 2, drywall: 2, tile: 1 }, ...o });
const JOBS = [
  job({ address: "1 Test Rd" }),
  job({ address: "2 Test Rd", work: "New single family home.", date: day(1), fit: { any: 1, drywall: 1, tile: 2 }, company: "Sample Building Inc.", value: 412000 }),
  job({ address: "3 Test Rd", work: "Bathroom remodel & new tile.", date: day(3), status: "applied" }),
  job({ address: "4 Far Rd", town: "Westport", region: "Western MA", work: "Second floor addition.", fit: { any: 1, drywall: 1 } }),
  job({ address: "5 Far Rd", town: "Westport", region: "Western MA", work: "Finish basement.", fit: { any: 2, drywall: 1 } }),
  job({ address: "6 Far Rd", town: "Westport", region: "Western MA", work: "Interior remodel...", fit: { any: 2, drywall: 2 } }),
  job({ address: "7 Near St", town: "Northport", region: "Cape Cod and Islands", work: "Replace shower tile.", fit: { tile: 1 } }),
];
const POOL = { schema: 1, zip_md5: MD5, built: day(1), centers: { Eastport: [41.6, -70.5], Northport: [41.7, -70.5], Westport: [42.4, -73.2] }, no_words: { Eastport: 4 }, jobs: JOBS };
const TILE = { trade: "tile", area: "Cape Cod", towns: ["Eastport"] };
const SET = { on: true, everyone_else: "ten", customers: { "tina.tile@example.com": TILE,
  "Dan.Board@example.com": { trade: "drywall", area: "the west", towns: ["Westport"] }, "own.list@example.com": "off" } };
const clone = (x) => structuredClone(x);
const withJob = (o, i = 0) => { const p = clone(POOL); Object.assign(p.jobs[i], o); return p; };
const without = (k) => { const p = clone(POOL); delete p.jobs[1][k]; return p; };

// One full run of the shipped sender. files: what sits in R2 beside the usual four objects.
async function run(files, { coverage = COVERAGE, module = "shipped", mutate, bucket, subs = SUBS, bytes = ZIP.length } = {}) {
  const ws = await loadWeeklySend({ mutate });
  if (module === "shipped") copyFileSync(join(API_DIR, "_jobs_up_front.js"), join(ws.dir, "_jobs_up_front.js"));
  else if (module) writeFileSync(join(ws.dir, "_jobs_up_front.js"), module);
  ws.setVerdict({ ok: true, payload: {} });
  const r2 = fakeR2({
    "refresh-status.json": { ok: true, ran_at: new Date(Date.now() - 3600_000).toISOString(), coverage: coverage || { disclose: false },
      bundle: { weekly: { distinct_sources: TOWNS, bytes } } },
    "subscribers.json": subs, "latest-weekly.zip": { __r2: { etag: MD5 }, value: ZIP }, ...files });
  const from = resend.sent.length;
  const res = await ws.mod.onRequest({ request: new Request("https://rehearsal.test/weekly", { method: "POST" }),
    env: { BUNDLES: bucket ? bucket(r2.bucket) : r2.bucket, RESEND_API_KEY: "re_test", FROM_EMAIL: "MassPermits <leads@example.com>" }, waitUntil() {} });
  return { body: await res.json(), status: res.status, mails: resend.sent.slice(from), log: r2.json("feed-send-log.json"), ws, r2 };
}
const todayFor = (s, coverage) => renderWeekly({ name: s.name, token: s.token, coverage: coverage && { ...coverage, towns_in_file: TOWNS } });
// Exactly today's mail for this person: address, subject, words, attachment.
const same = (mail, s, coverage = COVERAGE) => { const t = todayFor(s, coverage);
  return !!mail && mail.to.length === 1 && mail.to[0] === s.email && mail.subject === t.subject && mail.html === t.html &&
    mail.attachments.length === 1 && mail.attachments[0].filename === t.attachmentName && mail.attachments[0].content.length > 300; };
const allToday = (r, coverage) => r.status === 200 && r.body.ok && r.body.delivered === 4 && r.body.failed === 0 && r.mails.length === 4 && SUBS.every((s, i) => same(r.mails[i], s, coverage));
const both = (pool, set = SET) => ({ [J.JOBS_KEY]: pool, [J.SETTINGS_KEY]: set });

// ── 1. everything that can be wrong with the files: four of today's emails, byte for byte ──
const bad = {
  "nothing uploaded at all (the day this code ships)": {},
  "jobs but no settings file": { [J.JOBS_KEY]: POOL },
  "settings but no jobs file": { [J.SETTINGS_KEY]: SET },
  "settings: not JSON": both(POOL, "{oops"), "settings: empty": both(POOL, ""), "settings: null": both(POOL, "null"),
  "settings: switched off": both(POOL, { ...SET, on: false }), "settings: on is the word yes": both(POOL, { ...SET, on: "yes" }),
  "settings: no customers": both(POOL, { on: true }), "settings: customers is a list": both(POOL, { on: true, customers: [TILE] }),
  "settings: huge": both(POOL, JSON.stringify({ ...SET, pad: "x".repeat(600_000) })),
  "jobs: empty file": both(""), "jobs: not JSON": both("<html>error</html>"), "jobs: null": both("null"), "jobs: {}": both({}),
  "jobs: none this week": both({ ...POOL, jobs: [] }), "jobs: only two": both({ ...POOL, jobs: JOBS.slice(0, 2) }),
  "jobs: a thousand and one": both({ ...POOL, jobs: Array.from({ length: 1001 }, (_, i) => job({ address: i + 1 + " Test Rd" })) }),
  "jobs: huge file": both(JSON.stringify({ ...POOL, pad: "x".repeat(600_000) })),
  "jobs: made from another zip": both({ ...POOL, zip_md5: "f".repeat(32) }), "jobs: no fingerprint": both({ ...POOL, zip_md5: "" }),
  "jobs: another schema": both({ ...POOL, schema: 2 }), "jobs: list is text": both({ ...POOL, jobs: "ten jobs" }),
  "stale: built ten days ago": both({ ...POOL, built: day(10), jobs: JOBS.map((j) => ({ ...j, date: day(11) })) }),
  "future: built in two days": both({ ...POOL, built: day(-2) }), "built is not a day": both({ ...POOL, built: "2026-13-45" }),
  "future dated job": both(withJob({ date: day(-3) })), "job dated after the build": both(withJob({ date: day(0) })),
  "job eight days before the build": both(withJob({ date: day(9) })), "impossible date": both(withJob({ date: "2026-02-31" })),
  "status waiting": both(withJob({ status: "waiting" })), "status Approved": both(withJob({ status: "Approved" })),
  "a null job": both({ ...POOL, jobs: [...JOBS, null] }), "phone in the words": both(withJob({ work: "Call 508 555-0100 about the roof." })),
  "email in the words": both(withJob({ work: "Kitchen, pat@example.com." })), "link in the words": both(withJob({ work: "See https://example.com now." })),
  "phone in the company": both(withJob({ company: "Sample 508-555-0100 Building" })), "phone in the address": both(withJob({ address: "1 Test Rd 5085550100" })),
  "phone split over two fields": both(withJob({ work: "Kitchen 508", company: "555-0100 Sample" })), "tag in the address": both(withJob({ address: "1 <b>Test Rd" })),
  "tag in the town": both(withJob({ town: "<i>East" })), "tag in the words": both(withJob({ work: "<img src=x> remodel." })),
  "broken mark in the words": both(withJob({ work: "Kitchen remodel\ufffd." })), "accented mark in the company": both(withJob({ company: "Sample Building\u00c2 Inc" })), "zero width mark in the address": both(withJob({ address: "1 Test\u200b Rd" })),
  "garbled address": both(withJob({ address: "535 -Detached Adu Test Rd" })), "address cut at a dash": both(withJob({ address: "12 Test St- Rear" })), "underscore in the address": both(withJob({ address: "1 Test_Rd" })),
  "parts is text": both({ ...POOL, regions: "Western MA" }), "parts holds a tag": both({ ...POOL, regions: ["<b>West"] }), "parts holds a number": both({ ...POOL, regions: [7] }), "parts holds nothing": both({ ...POOL, regions: [""] }),
  "too many parts": both({ ...POOL, regions: Array(13).fill("Western MA") }), "long dash": both(withJob({ work: "Kitchen \u2014 new." })), "exclamation mark": both(withJob({ work: "New kitchen!" })),
  "words too long": both(withJob({ work: "x".repeat(161) })), "no house number": both(withJob({ address: "Test Rd" })),
  "value is text": both(withJob({ value: "$5,000" })), "value below zero": both(withJob({ value: -1 })), "fit is text": both(withJob({ fit: "tile" })), "fit is 9": both(withJob({ fit: { tile: 9 } })),
};
for (const n of ["5085550100", "508 5550100", "(508)5550100", "(508) 555-0100", "508.555.0100", "508/555/0100", "508 - 555 - 0100", "15085550100", "555-0100", "5550100"]) bad["phone typed " + n] = both(withJob({ work: `Kitchen remodel ${n}.` }));
for (const k of ["address", "town", "region", "zip", "work", "date", "status", "value", "company", "fit"]) bad["missing field: " + k] = both(without(k));
for (const [name, files] of Object.entries(bad)) check(name + ": today's email", allToday(await run(files)));
check("no town line and no files: today's short email", allToday(await run({}, { coverage: null }), null));
check("with nothing uploaded the send log has no new field", !("jobs_block_in" in (await run({})).log[0]));

// ── 2. everything that can be wrong with the code ──
const good = both(POOL);
check("the jobs module is missing", allToday(await run(good, { module: null })));
check("the jobs module does not parse", allToday(await run(good, { module: "export const = ;" })));
check("the jobs module throws as it loads", allToday(await run(good, { module: "throw new Error('x')" })));
check("the jobs module has no prepare()", allToday(await run(good, { module: "export const a = 1;" })));
check("prepare() throws", allToday(await run(good, { module: "export async function prepare() { throw 1 }" })));
for (const [n, v] of Object.entries({ "nothing": "undefined", "a shorter email": "h.slice(0, 50)", "a number": "7", "an error": "(() => { throw 1 })()" }))
  check(`put() gives back ${n}`, allToday(await run(good, { module: `export async function prepare() { return { shown: 0, put: (h) => ${v} } }` })));
check("storage throws on the two new files", allToday(await run(good, { bucket: (b) => ({ ...b, get: (k) => (k === J.JOBS_KEY || k === J.SETTINGS_KEY ? Promise.reject(new Error("r2")) : b.get(k)) }) })));
const t0 = Date.now();
check("storage hangs on the settings file: today's email", allToday(await run(good, { bucket: (b) => ({ ...b, get: (k) => (k === J.SETTINGS_KEY ? new Promise(() => {}) : b.get(k)) }) })));
check("and it waited about three seconds, not forever", Date.now() - t0 < 5000, Date.now() - t0);
{ // the shipped words changed shape: the jobs step aside until someone looks
  const r = await run(good, { mutate: (s) => s.replace("<p><b>Open MassPermits-Leads.html</b>", "<p>Open <b>MassPermits-Leads.html</b>") });
  check("today's words changed shape: no jobs, and the changed words go out whole", r.mails.length === 4 && r.mails.every((m) => !m.html.includes("<h3") && m.html.includes("<p>Open <b>Mass")));
}
{ // the same for the town line, and for a second paragraph nobody told this file about
  const r = await run(good, { mutate: (s) => s.replace("<p>This week's file covers", "<p>The file covers") });
  check("the town line changed shape: no jobs, and the changed line goes out whole", r.mails.length === 4 && r.mails.every((m) => !m.html.includes("<h3") && m.html.includes("<p>The file covers 80 Mass")));
  const two = await run(good, { mutate: (s) => s.replace("    note +\n", "    note + '<p>One more line.</p>' +\n").replace("    note +\r\n", "    note + '<p>One more line.</p>' +\r\n") });
  check("a new paragraph above the file line: no jobs, and it goes out whole", two.mails.length === 4 && two.mails.every((m) => !m.html.includes("<h3") && m.html.includes("<p>One more line.</p>")));
}
{ // a name that already fills the 20,000 byte budget
  const long = { ...SUBS[0], name: "T".repeat(19_500) }, r = await run(good, { subs: [long, SUBS[1]] });
  check("the email would be too big: today's email for her, jobs for him", same(r.mails[0], long) && r.mails[1].html.includes("jobs for you"));
}

// ── 3. settings with a mistake in one line: that person gets today's email, the others are fine ──
for (const [n, line] of Object.entries({ "null": null, "{}": {}, "true": true, "a trade we have no rule for": { ...TILE, trade: "roof" }, "constructor": { ...TILE, trade: "constructor" }, "__proto__": { ...TILE, trade: "__proto__" },
  "no towns": { ...TILE, towns: [] }, "towns is text": { ...TILE, towns: "Eastport" }, "a town that is a number": { ...TILE, towns: [7] }, "a tag in the area": { ...TILE, area: "<b>Cape" } })) {
  const r = await run(both(POOL, { ...SET, customers: { ...SET.customers, "tina.tile@example.com": line } }));
  check(`one line is ${n}: today's email for her, jobs for him`, same(r.mails[0], SUBS[0]) && r.mails[1].html.includes("jobs for you"));
}
{
  const r = await run(both(POOL, { ...SET, everyone_else: undefined }));
  check("a customer with no line gets today's email unless everyone_else is ten", same(r.mails[2], SUBS[2]) && !same(r.mails[0], SUBS[0]));
  const off = await run(both(POOL, { on: true, everyone_else: "off", customers: { "tina.tile@example.com": TILE } }));
  check("everyone_else off: only the one customer named gets jobs, the other three get today's email", off.mails[0].html.includes("jobs for you") && [1, 2, 3].every((i) => same(off.mails[i], SUBS[i])) && off.log[0].jobs_block_in === 1);
  const nobody = await run(both(POOL, { on: true, everyone_else: "off", customers: { "someone.else@example.com": TILE } }));
  check("a name on the list who is not a subscriber gets no mail, and nobody else changes", allToday(nobody) && nobody.log[0].jobs_block_in === 0);
  const thin = await run(both(POOL, { ...SET, customers: { ...SET.customers, "tina.tile@example.com": { trade: "sitework", area: "Cape Cod", towns: ["Eastport"] } } }));
  check("fewer than three jobs fit: today's email, never padding", same(thin.mails[0], SUBS[0]));
}

// ── 4. the good week ──
{
  const r = await run(good), [tina, dan, fresh, own] = r.mails;
  check("four mails, same reply to the public log as before", r.status === 200 && JSON.stringify(r.body) === JSON.stringify({ ok: true, subscribers: 4, delivered: 4, failed: 0 }), JSON.stringify(r.body));
  check("the private log says how many carried the jobs", r.log[0].jobs_block_in === 3 && r.log[0].sent.every((x) => x.ok === true));
  check("the customer who is off gets today's email, byte for byte", same(own, SUBS[3]));
  for (const [i, m] of [tina, dan, fresh].entries()) {
    const t = todayFor(SUBS[i], COVERAGE), pieces = t.html.match(/<(?:h2|p)[ >][\s\S]*?<\/(?:h2|p)>/g), at = (x) => m.html.indexOf(x);
    check(`${i}: every word of today's email is still there, once`, pieces.length === (SUBS[i].token ? 7 : 5) && pieces.every((p) => m.html.split(p).length === 2));
    check(`${i}: same subject, same attachment, no new link`, m.subject === t.subject && m.attachments[0].filename === t.attachmentName && m.attachments[0].content.length > 300 && m.html.split("<a ").length === t.html.split("<a ").length);
    check(`${i}: under 20,000 bytes, no long dash, no exclamation mark`, Buffer.byteLength(m.html) < 20_000 && !/[\u2010-\u2015!]/.test(m.html));
    const order = ["<h2 ", "<p>Hi", TOWN_LINE, ...(SUBS[i].token ? [BUTTON_LINE] : []), "<h3 ", "Reply and tell me", ...(SUBS[i].token ? ["Download this week's leads", "Attachment not showing?"] : []), "<p><b>Open MassPermits-Leads.html</b>", "Sourced from public"].map(at);
    check(`${i}: heading, greeting, town line, where the button is, jobs, button, how to open, footer`, order.every((x, k) => x >= 0 && (k === 0 || x > order[k - 1])), order.join());
    check(`${i}: the word coverage and the old count of sources are nowhere`, !/coverage|sources|of 140|\b55\b/i.test(m.html + m.subject));
    const n = m.html.split("Permit issued, dated").length + m.html.split("Permit applied for, dated").length - 2;
    check(`${i}: the count in the heading is the number of jobs shown`, m.html.includes(`>${["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven"][n]} new jobs`), n);
  }
  const at = (h, s) => h.indexOf(s);
  check("tile: kitchens and baths first, then the new home, his towns only", at(tina.html, "1 Test Rd") > 0 && at(tina.html, "1 Test Rd") < at(tina.html, "3 Test Rd") && at(tina.html, "3 Test Rd") < at(tina.html, "2 Test Rd") && !tina.html.includes("Far Rd"));
  check("tile: the nearby town is under its own heading", at(tina.html, "Nearby, within about 25 miles") < at(tina.html, "7 Near St") && tina.html.includes("Only three fit in your towns this week, so the last one is nearby."));
  check("applied for is never called issued", /3 Test Rd, Eastport, MA<\/b><br>Bathroom remodel &amp; new tile\.<br><span[^>]*>Permit applied for, dated/.test(tina.html));
  check("value and company show only where the permit has them", tina.html.includes("Company on the permit: Sample Building Inc. Value listed: $412,000.") && tina.html.split("Value listed").length === 2);
  check("nobody sees another customer's jobs", dan.html.includes("4 Far Rd") && !dan.html.includes("Test Rd") && !dan.html.includes("Tile and stone"));
  check("drywall: the order line names the permits at new homes it puts first", J.TRADES.drywall.rule.startsWith("First: new homes and buildings, other permits at new homes, ") && J.TRADES.insulation.rule === J.TRADES.drywall.rule && dan.html.includes("The order. " + J.TRADES.drywall.rule));
  check("no settings line: from around the state, never more than two from one town", fresh.html.includes("new jobs from around the state") && fresh.html.split("Far Rd").length === 3 && fresh.html.split("Test Rd").length === 3);
  check("he reads the short rule above the jobs and the whole order under them", at(tina.html, "The work that fits your trade most comes first, then the newest.") < at(tina.html, "1 Test Rd") && at(tina.html, "The order. " + J.TRADES.tile.rule + " Newest first in each group.") > at(tina.html, "7 Near St"));
  check("the statewide list says each part it shows, and does not claim more", fresh.html.includes("Taken in turn from each part of the state that has one, never more than two from one town.") && fresh.html.includes(">Cape Cod and Islands</p>") && fresh.html.includes(">Western MA</p>") && !fresh.html.includes("Nothing fits"));
  check("a job in the statewide list is under its own part", at(fresh.html, ">Cape Cod and Islands</p>") < at(fresh.html, "Test Rd") && at(fresh.html, ">Western MA</p>") < at(fresh.html, "Far Rd"));
  const parts = async (regions) => (await run(both({ ...POOL, regions }))).mails[2].html.match(/Nothing fits[^<]*?\./)?.[0] || "";
  const has = ["Cape Cod and Islands", "Western MA"];
  check("a part with no job is named: one", await parts([...has, "Central MA"]) === "Nothing fits this list this week from Central MA.");
  check("a part with no job is named: three", await parts(["Central MA", ...has, "Greater Boston", "MetroWest and 495"]) === "Nothing fits this list this week from Central MA, Greater Boston or MetroWest and 495.");
  check("every part has a job: nothing is said", await parts(has) === "");
  const one = clone(POOL); one.regions = has; one.jobs = one.jobs.filter((j) => j.region === "Western MA").map((j, i) => ({ ...j, town: ["Westport", "Eastport"][i % 2] }));
  const only = (await run(both(one))).mails[2].html;
  check("only one part has jobs: its heading still shows and the other is named", only.includes(">Western MA</p>") && only.includes("Nothing fits this list this week from Cape Cod and Islands."));
  check("the rest of the permits without words are counted, not hidden", tina.html.includes("So are 4 more new building permits in Eastport that do not say what the work is."));
  const words = async (no_words, line) => (await run(both({ ...POOL, no_words, jobs: JOBS.map((j) => ({ ...j, fit: { ...j.fit, windows: 2 } })) },
    { ...SET, customers: { "tina.tile@example.com": { ...TILE, towns: ["Eastport", "Northport", "Southport", "Westport"], ...line } } }))).mails[0].html;
  check("three towns without words are named", (await words({ Eastport: 4, Northport: 1, Westport: 2, Farport: 9 })).includes("So are 7 more new building permits in Eastport, Northport and Westport that do not say what the work is."));
  check("more than three are counted, not listed", (await words({ Eastport: 4, Northport: 1, Southport: 1, Westport: 2, Farport: 9 })).includes("So are 8 more new building permits in 4 of your towns that do not say what the work is."));
  const swaps = "Window and door swaps on their own are left out.", win = await words({}, { trade: "windows" });
  check("a windows customer is told that swaps are left out, above the jobs", at(win, swaps) > 0 && at(win, swaps) < at(win, "1 Test Rd"));
  check("nobody else is told that", ![tina, dan, fresh, own].some((m) => m.html.includes("swaps")));
  const again = await run({ ...good, "feed-send-log.json": r.log });
  check("a second trigger the same week still mails nobody", again.mails.length === 0 && again.body.already_delivered === 4);
  const plain = await run(good, { coverage: null });
  check("no town line today: none is added, and the jobs still show", plain.mails[0].html.includes("<h3") && !plain.mails[0].html.includes("Massachusetts towns") && plain.mails[0].html.includes("are attached.</p>" + BUTTON_LINE + "<h3 "));
  const other = await run(good, { bytes: ZIP.length + 7 });
  check("a status file about another zip: no town line, and the jobs still show", other.mails[0].html.includes("<h3") && !other.mails[0].html.includes("Massachusetts towns"));
  check("a customer with no button is not told about one", !/button/i.test(fresh.html) && fresh.html.includes(TOWN_LINE + "<h3 "));
  check("take the jobs and the one short line back out, put the button back, and it is today's email", (() => {
    const t = todayFor(SUBS[0], COVERAGE).html, open = t.match(/<p><b>Open [\s\S]*?<\/p>/)[0], button = t.match(/<p style="margin:18px 0"><a [\s\S]*?<\/p><p [\s\S]*?<\/p>/)[0];
    const [before, rest] = tina.html.split(BUTTON_LINE), after = rest.slice(rest.indexOf(button) + button.length);
    return before + open + button + after.replace(open, "") === t; })());
}
{ // the order inside a part is the printed one: kind first, then newest
  const p = clone(POOL); p.jobs = [["1 Old Rd", 2, 5], ["2 New Rd", 3, 1], ["3 Mid Rd", 1, 6], ["4 Top Rd", 1, 2]].map(([address, any, n], i) => job({ address, date: day(n), town: "ABCD"[i] + "port", work: i === 3 ? "New home..." : "New home.", fit: { any } }));
  const h = (await run(both(p))).mails[2].html, got = [...h.matchAll(/<b>(\d) /g)].map((m) => m[1]).join("");
  check("statewide: kind first, then newest, whatever else is on the permit", got === "4312", got);
}
{ // twenty good jobs in his own town: ten shown, one per line, newest first
  const p = clone(POOL); p.jobs = Array.from({ length: 20 }, (_, i) => job({ address: `${i + 1} Many Rd`, date: day(1 + (i % 6)) }));
  const h = (await run(both(p))).mails[0].html, dates = [...h.matchAll(/Permit issued, dated (\w+ \d+)\./g)].map((m) => m[1]);
  check("never more than ten", dates.length === 10 && h.includes(">Ten new jobs for you<") && h.includes("All ten are in Eastport this week."));
  const nice = (d) => new Date(d + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  check("newest first", JSON.stringify(dates) === JSON.stringify([1, 2, 3, 4, 5, 6].flatMap((n) => Array(4).fill(nice(day(n)))).slice(0, 10)), dates.join());
}

// ── 5. the two files go into storage by hand: nothing else may know their names ──
{
  const wf = readText(join(REPO, ".github", "workflows", "weekly-refresh.yml")), up = readText(join(API_DIR, "upload-bundle.js")), get = readText(join(API_DIR, "get-object.js"));
  for (const k of [J.SETTINGS_KEY, J.JOBS_KEY])
    check(`${k}: no refresh step, no upload name, no way to read it back out`, up.length > 500 && get.length > 500 && wf.length > 500 && ![wf, up, get].some((x) => x.includes(k)));
}
check("no call left the process", stub.unexpected.length === 0);
done();
