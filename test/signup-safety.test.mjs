// A buyer who pays must end up on the Monday list, and must stay on it for as
// long as any of their subscriptions is still billing.
//   node --test test/signup-safety.test.mjs
// Runs the shipped webhook in process. Storage is an in-memory copy of R2 that
// honours conditional writes; the mail service is recorded, never called.
// Every address and id is made up.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { onRequestPost } from "../functions/api/stripe-webhook.js";

const KEY = "subscribers.json", SECRET = "whsec_test_only", OWNER = "owner@example.test";

function bucket(rows, { latency = 0, bundles = true } = {}) {
  const m = new Map(); let n = 0;
  const failing = [];                       // [op, key, times]
  const pause = () => new Promise((r) => setTimeout(r, latency));
  const put = (k, v) => { const o = { body: String(v), etag: "e" + ++n }; m.set(k, o); return o; };
  if (rows !== undefined) put(KEY, typeof rows === "string" ? rows : JSON.stringify(rows));
  if (bundles) { put("latest-monthly.zip", "M"); put("latest-weekly.zip", "W"); }
  const trip = (op, k) => {
    const f = failing.find((x) => x[0] === op && x[1] === k && x[2] > 0);
    if (f) { f[2]--; throw new Error("simulated storage error"); }
  };
  return {
    failing, set: put, raw: (k) => m.get(k) && m.get(k).body,
    rows: () => JSON.parse(m.get(KEY).body),
    async get(k) {
      trip("get", k); const o = m.get(k); await pause();
      return o ? { etag: o.etag, text: async () => o.body,
                   arrayBuffer: async () => new TextEncoder().encode(o.body).buffer } : null;
    },
    async put(k, v, opts = {}) {
      trip("put", k); await pause();
      const cur = m.get(k), c = opts.onlyIf;
      if (c && c.etagMatches && (!cur || cur.etag !== c.etagMatches)) return null;
      if (c && c.etagDoesNotMatch === "*" && cur) return null;
      return put(k, v);
    },
  };
}

const mail = [];
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), "https://api.resend.com/emails", "no other network call");
  mail.push(JSON.parse(init.body));
  return new Response("{}", { status: 200 });
};
const to = (a) => mail.filter((x) => x.to[0] === a);
const alerts = (re) => to(OWNER).filter((x) => re.test(x.subject));

let ids = 0;
async function send(r2, type, object) {
  const raw = JSON.stringify({ id: "evt_" + ++ids, type, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex");
  const res = await onRequestPost({
    request: new Request("https://example.test/api/stripe-webhook",
      { method: "POST", body: raw, headers: { "stripe-signature": `t=${t},v1=${v1}` } }),
    env: { BUNDLES: r2, STRIPE_WEBHOOK_SECRET: SECRET, RESEND_API_KEY: "x",
           FROM_EMAIL: "leads@example.test", OWNER_EMAIL: OWNER },
  });
  return { status: res.status, body: await res.json() };
}
const pay = (r2, email, customer, subscription, extra = {}) => send(r2, "checkout.session.completed", {
  mode: "subscription", amount_total: 9900, payment_status: "paid", customer, subscription,
  customer_details: { email, name: "Test Buyer" }, ...extra });
// The real object for a cancelled subscription has a customer id and no email.
const end = (r2, customer, id) => send(r2, "customer.subscription.deleted", { id, customer, status: "canceled" });
const row = (extra = {}) => ({ email: "a@example.test", name: "A", customer: "cus_A",
  since: "2026-09-01", active: true, token: "a".repeat(32), ...extra });
const it = (name, fn) => test(name, async () => { mail.length = 0; await fn(); });

for (const op of ["get", "put"]) {
  it(`signup: a storage ${op} error is retried, the owner is told, and the buyer ends up on the list once`, async () => {
    const r2 = bucket([row()]);
    r2.failing.push([op, KEY, 1]);
    assert.equal((await pay(r2, "b@example.test", "cus_B", "sub_B")).status, 500);
    assert.equal(to("b@example.test").length, 0, "no welcome email before the buyer is saved");
    assert.equal(alerts(/could not be saved/).length, 1);
    assert.deepEqual(r2.rows(), [row()], "the list is untouched");
    assert.equal((await pay(r2, "b@example.test", "cus_B", "sub_B")).status, 200);  // Stripe's retry
    assert.deepEqual(r2.rows().map((s) => s.email), ["a@example.test", "b@example.test"]);
    assert.equal(to("b@example.test").length, 1);
    assert.ok(to("b@example.test")[0].html.includes("t=" + r2.rows()[1].token));
    assert.equal(alerts(/twice/).length, 0);
  });
}

it("signup: a damaged list is never overwritten, and a renewal still gets its file", async () => {
  const r2 = bucket('[{"email":"a@exam');
  assert.equal((await pay(r2, "b@example.test", "cus_B", "sub_B")).status, 500);
  assert.equal(r2.raw(KEY), '[{"email":"a@exam');
  assert.equal(alerts(/could not be saved/).length, 1);
  const res = await send(r2, "invoice.paid", { customer: "cus_A", customer_email: "a@example.test",
    amount_paid: 9900, billing_reason: "subscription_cycle" });
  assert.equal(res.status, 200);
  assert.equal(to("a@example.test").length, 1);
});

it("signup: with the welcome file missing the buyer is on the list at once and gets one email later", async () => {
  const r2 = bucket([], { bundles: false });
  assert.equal((await pay(r2, "b@example.test", "cus_B", "sub_B")).status, 500);
  assert.equal(r2.rows()[0].active, true);
  assert.equal(mail.length, 0);
  r2.set("latest-monthly.zip", "M");
  assert.equal((await pay(r2, "b@example.test", "cus_B", "sub_B")).status, 200);
  assert.equal(r2.rows().length, 1);
  assert.equal(to("b@example.test").length, 1);
});

for (const count of [2, 4, 12]) {
  it(`signup: ${count} buyers in the same moment, nobody is lost`, async () => {
    const r2 = bucket([row()], { latency: 3 });
    const buyers = Array.from({ length: count }, (_, i) => i);
    const go = (i) => pay(r2, `n${i}@example.test`, "cus_n" + i, "sub_n" + i);
    let open = buyers, rounds = 0;
    while (open.length && rounds++ < 12) {
      const res = await Promise.all(open.map(go));
      const listed = new Set(r2.rows().map((s) => s.email));
      open.forEach((i, k) => assert.equal(res[k].status === 200, listed.has(`n${i}@example.test`),
        "Stripe hears success exactly when the buyer is on the list"));
      open = open.filter((_, k) => res[k].status !== 200);   // Stripe retries these
    }
    assert.equal(open.length, 0);
    assert.equal(r2.rows().length, count + 1);
    assert.deepEqual(r2.rows()[0], row());
    for (const i of buyers) assert.equal(to(`n${i}@example.test`).length, 1);
  });
}

it("signup: ONE returning buyer. Checkout and first invoice arrive together and the new customer id is kept", async () => {
  // Both events change the same row: one moves it to the new Stripe customer,
  // the other clears the failed-card flag. Whichever lands last used to undo the
  // first, leaving the row on the OLD customer, whose cancellation then cut off
  // the person who had just paid.
  for (let gap = 0; gap <= 60; gap += 5) {      // the invoice event lands this many ms after the checkout
    const r2 = bucket([row({ payment_failing: "2026-12-18", payment_detail: { attempt: 6 } })], { latency: 10 });
    await Promise.all([
      pay(r2, "a@example.test", "cus_NEW", "sub_NEW"),
      new Promise((r) => setTimeout(r, gap)).then(() => send(r2, "invoice.paid", { customer: "cus_NEW", customer_email: "a@example.test",
        amount_paid: 9900, billing_reason: "subscription_create" })),
    ]);
    assert.equal(r2.rows()[0].customer, "cus_NEW");
    await end(r2, "cus_A", "sub_A");           // Stripe gives up on the old card
    assert.equal(r2.rows()[0].active, true, "they are paying on the new one");
    await end(r2, "cus_NEW", "sub_NEW");
    assert.equal(r2.rows()[0].active, false, "and a real cancellation still works");
  }
});

it("two subscriptions: cancelling the NEWER keeps the feed, cancelling both ends it", async () => {
  const r2 = bucket([]);
  await pay(r2, "b@example.test", "cus_1", "sub_1");
  await pay(r2, "b@example.test", "cus_2", "sub_2");
  assert.equal(r2.rows().length, 1);
  assert.equal(alerts(/paying twice/).length, 1);
  const res = await end(r2, "cus_2", "sub_2");
  assert.equal(res.body.still_subscribed, true);
  assert.equal(r2.rows()[0].active, true);
  assert.equal(r2.rows()[0].customer, "cus_1", "the row now names the one still billing");
  assert.equal(alerts(/still active/).length, 1);
  assert.equal((await end(r2, "cus_1", "sub_1")).body.deactivated, 1);
  assert.equal(r2.rows()[0].active, false);
});

it("two subscriptions: cancelling the OLDER keeps the feed, then the newer ends it", async () => {
  const r2 = bucket([]);
  await pay(r2, "b@example.test", "cus_1", "sub_1");
  await pay(r2, "b@example.test", "cus_2", "sub_2");
  await end(r2, "cus_1", "sub_1");
  assert.equal(r2.rows()[0].active, true);
  assert.equal(r2.rows()[0].customer, "cus_2");
  await end(r2, "cus_2", "sub_2");
  assert.equal(r2.rows()[0].active, false);
});

for (const first of ["old", "new"]) {
  it(`today's customers (no subscription id on their row) who pay twice: the ${first} one is cancelled first`, async () => {
    const r2 = bucket([row()]);
    await pay(r2, "a@example.test", "cus_NEW", "sub_NEW");
    assert.equal(alerts(/paying twice/).length, 1);
    const order = first === "old" ? [["cus_A", "sub_A"], ["cus_NEW", "sub_NEW"]] : [["cus_NEW", "sub_NEW"], ["cus_A", "sub_A"]];
    await end(r2, ...order[0]);
    assert.equal(r2.rows()[0].active, true);
    await end(r2, ...order[1]);
    assert.equal(r2.rows()[0].active, false);
  });
}

it("today's customers: a plain cancellation works as before, and nobody else's row changes", async () => {
  const other = row({ email: "c@example.test", customer: "cus_C" });
  const r2 = bucket([row(), other]);
  assert.equal((await end(r2, "cus_A", "sub_A")).body.deactivated, 1);
  assert.equal(r2.rows()[0].active, false);
  assert.deepEqual(r2.rows()[1], other);
  assert.equal(mail.length, 0);
  assert.equal((await end(r2, "cus_unknown", "sub_x")).body.deactivated, 0);
});

it("coming back after leaving: reactivated once, no warning, and the next cancellation works", async () => {
  const r2 = bucket([row({ active: false, cancelled: "2026-11-15" })]);
  await pay(r2, " A@Example.test ", "cus_NEW", "sub_NEW");
  assert.equal(r2.rows().length, 1);
  assert.equal(r2.rows()[0].active, true);
  assert.equal(r2.rows()[0].cancelled, undefined);
  assert.equal(r2.rows()[0].token, row().token, "their old download link works again");
  assert.equal(alerts(/twice/).length, 0);
  await end(r2, "cus_A", "sub_A");            // a late event for the old one
  assert.equal(r2.rows()[0].active, true);
  await end(r2, "cus_NEW", "sub_NEW");
  assert.equal(r2.rows()[0].active, false);
  await pay(r2, "a@example.test", "cus_3", "sub_3");
  await end(r2, "cus_3", "sub_3");
  assert.equal(r2.rows()[0].active, false);
});

it("the same checkout delivered twice does not look like a second subscription", async () => {
  const r2 = bucket([row()]);
  await pay(r2, "b@example.test", "cus_B", "sub_B");
  await pay(r2, "b@example.test", "cus_B", "sub_B");
  await pay(r2, "a@example.test", "cus_A", "sub_A");   // an old event for a row without ids
  assert.equal(alerts(/twice/).length, 0);
  await end(r2, "cus_B", "sub_B"); await end(r2, "cus_A", "sub_A");
  assert.deepEqual(r2.rows().map((s) => s.active), [false, false]);
});

it("a different product's subscription ending on the same Stripe customer does not stop the feed", async () => {
  const r2 = bucket([]);
  await pay(r2, "b@example.test", "cus_B", "sub_B");
  await end(r2, "cus_B", "sub_other_product");
  assert.equal(r2.rows()[0].active, true);
});

it("a fraud hold still switches off the whole row, whatever subscriptions it lists", async () => {
  const r2 = bucket([]);
  await pay(r2, "b@example.test", "cus_1", "sub_1");
  await pay(r2, "b@example.test", "cus_2", "sub_2");
  await send(r2, "charge.dispute.created", { id: "dp_1", customer: "cus_2", customer_email: "b@example.test" });
  assert.equal(r2.rows()[0].active, false);
});

it("one-time packs and the other product's small charges never touch the list", async () => {
  const r2 = bucket([row()]);
  assert.equal((await pay(r2, "p@example.test", "cus_P", undefined, { mode: "payment", amount_total: 4900 })).status, 200);
  assert.equal(to("p@example.test").length, 1);
  await pay(r2, "q@example.test", "cus_Q", "sub_Q", { amount_total: 435 });
  assert.equal(to("q@example.test").length, 0);
  assert.deepEqual(r2.rows(), [row()]);
});
