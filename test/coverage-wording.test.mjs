// D26 and D27 (Patrick, 2026-09-27).
//
// D26: the reduced-coverage note must be true for every town it names. The
// towns come from the engine's cadence list (coverage.monthly_sources), which
// holds quarterly Needham and late-publishing Lowell and Waltham as well as
// monthly towns, so the note may not say "monthly", "a batch early each
// month" or "real and current". It says how often, never how the data is
// gathered. Rendered from a temp copy of functions/ (test-only re-exports are
// appended to the COPY; the shipped files are untouched), with fetch stubbed
// so nothing leaves the machine.
//
// D27: no customer's name or handle in a shipped function file, comments
// included (the repo is public).
//
//   node --test test/coverage-wording.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coverage-wording-"));
fs.cpSync(path.join(REPO, "functions"), path.join(tmp, "functions"), { recursive: true });
fs.writeFileSync(path.join(tmp, "package.json"), '{"type":"module"}');
fs.appendFileSync(path.join(tmp, "functions/api/weekly-send.js"), "\nexport { sendEmail };\n");
fs.appendFileSync(path.join(tmp, "functions/leads.js"), "\nexport { renderPortal };\n");
const load = (rel) => import(pathToFileURL(path.join(tmp, rel)).href);
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const COVERAGE = { live_sources: 55, towns_in_file: 77, expected_sources: 140, disclose: true,
  monthly_sources: ["Needham, MA", "Lowell, MA", "Waltham, MA"] };
const FALSE_CLAIMS = [/early each month/i, /a batch early/i, /real and current/i, /\bcurrent\b/i,
  /<b>monthly<\/b>/i, /publish their permits <b>monthly<\/b>/i];

test("D26 weekly email: one plain line with the real town count, no box, no subject warning", async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === "https://api.resend.com/emails") {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: "test" }), { status: 200 });
    }
    throw new Error("test fetch refused: " + url);
  };
  try {
    const ws = await load("functions/api/weekly-send.js");
    const env = { RESEND_API_KEY: "test", FROM_EMAIL: "MassPermits <leads@example.com>" };
    await ws.sendEmail(env, "casey@example.com", "Casey Example", "UEsDBA==", "a".repeat(32), COVERAGE);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(sent.length, 1);
  const html = sent[0].html;
  // 2026-12-24: the weekly email carries one plain line instead of the box.
  assert.equal(sent[0].subject, "Your weekly MassPermits leads");
  for (const re of [...FALSE_CLAIMS, /reduced coverage/i, /of 140/i, /1 August/i, /worth your subscription/i]) {
    assert.ok(!re.test(html + sent[0].subject), "weekly email still says " + re);
  }
  assert.equal(html.split("This week's file covers 77 Massachusetts towns. " +
    "Some towns report once a month or less, so their jobs arrive in batches.").length, 2);
});

test("weekly email: no town count, no line; the subject never changes", async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) !== "https://api.resend.com/emails") throw new Error("test fetch refused: " + url);
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: "test" }), { status: 200 });
  };
  try {
    const ws = await load("functions/api/weekly-send.js");
    const env = { RESEND_API_KEY: "test", FROM_EMAIL: "MassPermits <leads@example.com>" };
    for (const cov of [null, { note: "reduced coverage" }, { live_sources: 81 }, { live_sources: 81, towns_in_file: null }, { towns_in_file: "many" }, { towns_in_file: 0 }]) {
      await ws.sendEmail(env, "casey@example.com", "", "UEsDBA==", "", cov);
    }
    await ws.sendEmail(env, "casey@example.com", "", "UEsDBA==", "", { live_sources: 55, towns_in_file: 81, monthly_sources: [] });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(sent.length, 7);
  for (const m of sent.slice(0, 6)) assert.ok(!/Massachusetts towns|undefined|NaN|null/.test(m.html), m.html);
  assert.ok(sent[6].html.includes("<p>This week's file covers 81 Massachusetts towns.</p>"));
  for (const m of sent) assert.equal(m.subject, "Your weekly MassPermits leads");
});

test("D26 /leads portal: the same plain town line as the email, no box", async () => {
  // HTMLRewriter is a Workers global. This stand-in runs each element handler
  // once against a recorder, which is enough to capture the injected banner.
  const captured = [];
  globalThis.HTMLRewriter = class {
    constructor() { this.h = []; }
    on(sel, h) { this.h.push(h); return this; }
    transform(res) {
      for (const h of this.h) {
        h.element({ append: (x) => captured.push(x), prepend: (x) => captured.push(x),
          setInnerContent() {}, setAttribute() {} });
      }
      return res;
    }
  };
  const now = Date.now(), SIZE = 4321;
  const ld = await load("functions/leads.js");
  const show = async (status, size = SIZE) => {
    captured.length = 0;
    const env = { BUNDLES: {
      head: async (k) => (k === "latest-weekly.html" || k === "latest-weekly.zip" ? { uploaded: new Date(now - 3600_000), size } : null),
      get: async (k) => (k === "refresh-status.json" ? { text: async () => JSON.stringify(status) }
        : k === "latest-weekly.html" ? { body: "<html><body></body></html>" } : null),
      put: async () => null,
    } };
    const req = new Request("https://masspermits.com/leads", { method: "GET" });
    const res = await ld.renderPortal({ request: req, env, waitUntil() {} }, "a".repeat(32), { email: "casey@example.com" });
    assert.equal(res.status, 200);
    return captured.join("");
  };
  const { towns_in_file, ...asStored } = COVERAGE;      // the real status file has no such field
  const base = { ran_at: new Date(now - 3600_000).toISOString(), ok: true, coverage: asStored,
    bundle: { weekly: { distinct_sources: towns_in_file, bytes: SIZE } } };
  const banner = await show(base);
  for (const re of [...FALSE_CLAIMS, /reduced coverage/i, /of 140/i, /1 August/i, /worth your subscription/i]) {
    assert.ok(!re.test(banner), "/leads still says " + re);
  }
  assert.ok(banner.includes("This week's file covers 77 Massachusetts towns. Some towns report once a month or less, so their jobs arrive in batches."), banner);
  assert.ok(!banner.includes("55"), "never live_sources");
  assert.ok(banner.includes("mp-note mp-grey") && banner.includes("Data refreshed"), "a town count is not a warning");
  assert.ok(!/reduced feed|real permit|<b>monthly/i.test(banner));
  // No count, a count for another zip, or odd values: no line, and the page still opens.
  for (const bundle of [undefined, {}, { weekly: { bytes: SIZE } }, { weekly: { distinct_sources: 77, bytes: SIZE + 1 } },
    { weekly: { distinct_sources: "many", bytes: SIZE } }, { weekly: { distinct_sources: 0, bytes: SIZE } }]) {
    const b = await show({ ...base, bundle });
    assert.ok(!b.includes("Massachusetts towns") && !/undefined|NaN|null/.test(b), JSON.stringify(bundle));
  }
  assert.ok((await show({ ...base, coverage: { ...asStored, monthly_sources: [] } })).includes("covers 77 Massachusetts towns.</p>"));
  // The zip's size cannot be read: the count cannot be proved, so no line.
  for (const size of [null, "4321"]) {
    assert.ok(!(await show(base, size)).includes("Massachusetts towns"), "size " + size);
  }
  // The file is refreshed every day, so the page never names a refresh day.
  assert.ok(!/next refresh/i.test(banner), banner);
  // A real problem still turns it amber, and the town line stays plain.
  const drift = await show({ ...base, ran_at: undefined });
  assert.ok(drift.includes("mp-note mp-amber") && drift.includes("covers 77 Massachusetts towns"));
});

test("D27 no customer name or handle in any shipped function file, comments included", () => {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(d, e.name)) : /\.m?js$/.test(e.name) ? [path.join(d, e.name)] : []);
  // SHA-256 of the lower-cased words seen in these files before 2026-09-27, stored
  // as hashes so this public repo does not carry the words themselves.
  const NAMES = new Set(["d7c73fb39f70b2d80b3b1268f607b092ffc35f96fbdc10a5f7b689ed7abdd048",
    "193639b2c559dde372485c6be31955c42d59b0e49a5b0f403d23a8066188f8af",
    "bf6d4e43f780d5137284bad3061596a6bf79e908997d6a441444661d762e6377"]);
  const sha = (w) => crypto.createHash("sha256").update(w).digest("hex");
  const hits = walk(path.join(REPO, "functions")).filter((f) =>
    (fs.readFileSync(f, "utf8").toLowerCase().match(/[a-z0-9]+/g) || []).some((w) => NAMES.has(sha(w))))
    .map((f) => path.relative(REPO, f));
  assert.deepEqual(hits, []);
});
