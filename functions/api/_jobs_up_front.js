// JOBS UP FRONT: up to ten of this week's new jobs inside the Monday email.
//
// weekly-send.js builds today's email exactly as before, then hands it here. This file
// gives back either that email with the jobs added, or the very same string.
//
// THE RULE THAT MATTERS: the paid email can never get worse. Every function returns null
// or today's email the moment anything is off, and weekly-send.js wraps the call again.
//
// TWO PRIVATE FILES sit in the same bucket as subscribers.json. Both are put there BY HAND
// with wrangler, on Sunday evening after the refresh. No workflow writes them, the engine does
// not make them, and neither name may ever be added to upload-bundle.js's ALLOWED_KEYS or
// get-object.js's READABLE set. If nobody puts them there, the email is today's email.
//
// 1. THE ON SWITCH is jobs-settings.json: who gets the jobs, and for which trade and towns.
// Missing, unreadable or "on" not true = nobody sees a change. It holds customer email
// addresses, each written exactly as in the send log.
//   { "on": true,
//     "everyone_else": "ten" | "off",            customers with no line of their own
//     "customers": { "email": "off" | { "trade": "tile", "area": "Cape Cod", "towns": ["Falmouth"] } } }
//
// 2. THE JOBS are latest-jobs.json, made on our own PC by jobs_up_front.py from the exact
// latest-weekly.zip in the bucket. It carries that zip's MD5, and R2's etag for a zip is the
// same MD5. So the jobs shown are always from the exact file attached, or they are not shown.
// Any later refresh makes a new zip, and the old jobs file then stops counting by itself.

export const SETTINGS_KEY = "jobs-settings.json", JOBS_KEY = "latest-jobs.json";
const MAX = 10, MIN = 3, DAYS = 7, NEAR_MILES = 25, MAX_EMAIL = 20_000, MAX_FILE = 600_000, DAY = 86400_000;

// Which jobs come first, in the words the customer reads. Each line is the FIRST table in
// jobs_up_front.py (private, not in this repo) word for word, and its own test,
// test_jobs_up_front.py, reads this file and fails if one changes alone.
// Above the jobs he reads the short rule. This full one sits under them.
export const TRADES = {
  any: { name: "Building work", rule: "First: new homes and buildings, additions and ADUs. Then: full remodels, remodels listed at $100,000 or more, tenant and office fit outs. Last: basements and attics, garage rooms, kitchens and baths, smaller remodels." },
  drywall: { name: "Drywall and plaster", rule: "First: new homes and buildings, other permits at new homes, additions and ADUs, basements and attics, garage rooms, full remodels, remodels listed at $100,000 or more, tenant and office fit outs. Then: kitchens and baths, smaller remodels, wall, ceiling and water damage work." },
  insulation: { name: "Insulation", rule: "First: new homes and buildings, other permits at new homes, additions and ADUs, basements and attics, garage rooms, full remodels, remodels listed at $100,000 or more, tenant and office fit outs. Then: kitchens and baths, smaller remodels, wall, ceiling and water damage work." },
  sitework: { name: "Site work", rule: "First: new homes and buildings, tear downs, septic, water and sewer lines, digging and grading, drainage, foundations, retaining walls, paving, pools. Then: additions and ADUs, garages, decks. Last: other permits at new homes." },
  tile: { name: "Tile and stone", rule: "First: kitchens and baths, tile work. Then: new homes and buildings, additions and ADUs, basements and attics, full remodels. Last: other permits at new homes." },
  windows: { name: "Windows, doors and millwork", rule: "First: new homes and buildings, additions and ADUs. Then: window and door jobs, full remodels." },
};
// What jobs_up_front.py leaves out for these two trades, said above the jobs. The same test checks it.
const LEFT_OUT = { insulation: " Permits that already list insulation are left out.", windows: " Window and door swaps on their own are left out." };
const SHORT = "The work that fits your trade most comes first, then the newest.", NEWEST = "Newest first in each group.";

const NUMBER = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
const MONTH = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const nice = (d) => MONTH[+d.slice(5, 7) - 1] + " " + +d.slice(8, 10);
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const list = (a) => (a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]);
const isDay = (s) => typeof s === "string" && /^\d{4}-\d\d-\d\d$/.test(s) && new Date(s + "T00:00:00Z").toISOString().startsWith(s);
const dayBefore = (d, n) => new Date(Date.parse(d) - n * DAY).toISOString().slice(0, 10);
const isTown = (t) => typeof t === "string" && /^[A-Za-z ]{3,24}$/.test(t);
const isPart = (r) => typeof r === "string" && /^[A-Za-z0-9 ]{0,32}$/.test(r);
// Nothing printed may hold a tag, an email address, a link, an exclamation mark, a long dash or
// any other odd mark, or a phone number however it is typed: 508-555-0100, (508)5550100, 5085550100.
// The same line stands in jobs_up_front.py and its tests compare the two.
const BAD = /[<>@!]|[^\x20-\x7e]|https?:|www\.|\d{3}[ .)-]{1,2}\d{4}|\d{3}\D{0,3}\d{3}\D{0,3}\d{4}|\d{7,}/i;
const ADDRESS = /^[1-9](?!.*(?: -|- ))[A-Za-z0-9' ,.#\/-]{3,43}$/;

// Every job is checked again here, whatever the maker already did. One bad job spoils the
// file: a file we cannot trust is not used at all.
export function poolOk(p, etag, nowMs) {
  try {
    if (p.schema !== 1 || !/^[0-9a-f]{32}$/.test(etag) || p.zip_md5 !== etag || !isDay(p.built)) return false;
    const hi = p.built, lo = dayBefore(hi, DAYS - 1), age = nowMs - Date.parse(hi);
    if (age < 0 || age > 9 * DAY) return false;
    if (p.regions !== undefined && !(Array.isArray(p.regions) && p.regions.length <= 12 && p.regions.every((r) => r && isPart(r)))) return false;
    return Array.isArray(p.jobs) && p.jobs.length >= MIN && p.jobs.length <= 1000 && p.jobs.every((j) =>
      isDay(j.date) && j.date >= lo && j.date <= hi && (j.status === "issued" || j.status === "applied") &&
      isTown(j.town) && [j.region, j.address, j.zip].every((x) => typeof x === "string") && isPart(j.region) && ADDRESS.test(j.address) && /^(0[12]\d{3})?$/.test(j.zip) &&
      typeof j.work === "string" && j.work.length > 0 && j.work.length <= 160 && typeof j.company === "string" && j.company.length <= 48 &&
      !BAD.test(j.work + " | " + j.company + " | " + j.address) && Number.isInteger(j.value) && j.value >= 0 && j.value < 1e9 &&
      j.fit && typeof j.fit === "object" && Object.values(j.fit).every((n) => n === 1 || n === 2 || n === 3));
  } catch { return false; }
}

export function lineOk(s) {
  return !!(s && typeof s === "object" && Object.hasOwn(TRADES, s.trade) && typeof s.area === "string" && /^[A-Za-z ,']{3,48}$/.test(s.area) &&
    Array.isArray(s.towns) && s.towns.length > 0 && s.towns.length <= 351 && s.towns.every(isTown));
}

function miles(a, b) {
  const r = Math.PI / 180, h = Math.sin((b[0] - a[0]) * r / 2) ** 2 +
    Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin((b[1] - a[1]) * r / 2) ** 2;
  return 7917.5 * Math.asin(Math.sqrt(h));
}

// The wanted kind of job first, then the newest, then town and street so the order never wobbles.
const order = (rank) => (a, b) => rank(a) - rank(b) || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) ||
  (a.town + a.address < b.town + b.address ? -1 : 1);

// One customer's jobs: his towns first. Nearby jobs only fill what is left, closest first.
export function pickFor(pool, line) {
  const mine = new Set(line.towns), rank = (j) => j.fit[line.trade], fits = pool.jobs.filter((j) => j.fit[line.trade]);
  const own = fits.filter((j) => mine.has(j.town)).sort(order(rank)).slice(0, MAX);
  const from = line.towns.map((t) => pool.centers && pool.centers[t]).filter(Boolean), far = {};
  for (const j of fits) {
    const c = pool.centers && pool.centers[j.town];
    far[j.town] ??= c && from.length ? Math.min(...from.map((f) => miles(f, c))) : 999;
  }
  const near = fits.filter((j) => !mine.has(j.town) && far[j.town] <= NEAR_MILES)
    .sort((a, b) => rank(a) - rank(b) || far[a.town] - far[b.town] || order(rank)(a, b)).slice(0, MAX - own.length).sort(order(rank));
  return { own, near };
}

// The same ten for a customer we know nothing about: taken in turn from each part of the state
// that has one, in the "any" order, never more than two from one town.
export function pickEveryone(pool) {
  const left = pool.jobs.filter((j) => j.region && j.fit.any).sort(order((j) => j.fit.any));
  const size = {}, towns = {}, out = [];
  for (const j of left) size[j.region] = (size[j.region] || 0) + 1;
  const regions = Object.keys(size).sort((a, b) => size[b] - size[a] || (a < b ? -1 : 1));
  for (let more = true; more && out.length < MAX;) {
    more = false;
    for (const r of regions) {
      const i = left.findIndex((j) => j.region === r && (towns[j.town] || 0) < 2);
      if (i < 0 || out.length >= MAX) continue;
      const [j] = left.splice(i, 1);
      towns[j.town] = (towns[j.town] || 0) + 1; out.push(j); more = true;
    }
  }
  return regions.map((r) => [r, out.filter((j) => j.region === r)]).filter((g) => g[1].length);
}

// The block itself, or "" for no block. line = null means the ten for everyone.
export function blockHtml(pool, line) {
  const small = "font-size:14px;color:#556", say = [], end = [];
  const dates = `Permits dated ${nice(dayBefore(pool.built, DAYS - 1))} to ${nice(pool.built)}.`;
  let groups, title, rule;
  if (line) {
    const t = TRADES[line.trade], { own, near } = pickFor(pool, line), n = own.length + near.length;
    if (n < MIN) return "";                                  // too thin to be worth his time
    groups = [["In your towns", own], ["Nearby, within about " + NEAR_MILES + " miles", near]].filter((g) => g[1].length);
    title = `${NUMBER[n]} new jobs for you`;
    say.push(`${t.name}, ${line.area}. ${dates} ${SHORT}${LEFT_OUT[line.trade] || ""}`);
    const where = [...new Set(own.map((j) => j.town))];
    if (!near.length && where.length === 1) say.push(`${n === MAX ? "All ten are" : "They are all"} in ${where[0]} this week.`);
    if (near.length) say.push(own.length ? `Only ${NUMBER[own.length].toLowerCase()} ${own.length > 1 ? "fit" : "fits"} in your towns this week, so ${near.length > 1 ? "the rest are" : "the last one is"} nearby.`
      : "None fit in your towns this week, so these are nearby.");
    rule = `The order. ${t.rule} ${NEWEST}`;
    end.push("Job wording is from the permit, shortened. These jobs are in the attached file too.");
    const quiet = [...new Set(line.towns)].filter((x) => Number.isInteger(pool.no_words?.[x]) && pool.no_words[x] > 0);
    const q = quiet.reduce((a, x) => a + pool.no_words[x], 0);
    if (q > 1) end.push(`So are ${q} more new building permits in ${quiet.length > 3 ? quiet.length + " of your towns" : list(quiet)} that do not say what the work is.`);
    end.push("Want a different trade or different towns here? Reply and tell me.");
  } else {
    groups = pickEveryone(pool);
    const n = groups.reduce((a, g) => a + g[1].length, 0);
    if (n < MIN) return "";
    title = `${NUMBER[n]} new jobs from around the state`;
    say.push(`${dates} Taken in turn from each part of the state that has one, never more than two from one town.`);
    const none = (pool.regions || []).filter((r) => !groups.some((g) => g[0] === r));
    if (none.length) say.push(`Nothing fits this list this week from ${none.slice(0, -1).join(", ")}${none.length > 1 ? " or " : ""}${none[none.length - 1]}.`);
    rule = `The order under each heading. ${TRADES.any.rule} ${NEWEST}`;
    end.push("Job wording is from the permit, shortened. These jobs are in the attached file too. Want this list cut to your trade and towns? Reply and tell me which.");
  }
  const out = [`<h3 style="font-size:18px;margin:22px 0 4px">${title}</h3><p style="margin:0 0 6px;${small}">${say.map(esc).join(" ")}</p>`];
  for (const [label, jobs] of groups) {
    if (!line || groups.length > 1) out.push(`<p style="margin:18px 0 0;padding:0 0 3px;border-bottom:1px solid #ccd;font-weight:700;${small}">${esc(label)}</p>`);
    for (const j of jobs) {
      out.push(`<p style="margin:12px 0 0;font-size:16px;line-height:1.4"><b>${esc(j.address)}, ${esc(j.town)}, MA${j.zip ? " " + j.zip : ""}</b><br>${esc(j.work)}<br>` +
        `<span style="${small}">Permit ${j.status === "issued" ? "issued" : "applied for"}, dated ${nice(j.date)}.` +
        (j.company ? ` Company on the permit: ${esc(j.company.replace(/\.$/, ""))}.` : "") +
        (j.value ? ` Value listed: $${String(j.value).replace(/\B(?=(\d{3})+$)/g, ",")}.` : "") + "</span></p>");
    }
  }
  out.push(`<p style="margin:20px 0 8px;${small}">${esc(rule)}</p><p style="margin:0 0 22px;${small}">${end.map(esc).join(" ")}</p>`);
  return out.join("");
}

// Today's email in its own pieces: heading, greeting, the town line (only when there is a
// count), how to open the file, button (only with a link of his own), footer. If the shipped
// words ever change shape, this stops matching and today's email goes out until someone looks.
const PIECES = /^(<div [^>]*><h2 [^>]*>[^<]*<\/h2>)(<p>Hi[^<]*<\/p>)(<p>This week's file covers [^<]*<\/p>)?(<p><b>Open [\s\S]*?<\/p>)(<p [^>]*><a [\s\S]*?<\/a><\/p><p [^>]*>[^<]*<\/p>)?(<p style="color:#667;font-size:13px">[\s\S]*<\/p><\/div>)$/;

// Every piece keeps every word. Only the button and how to open the file move, to under the
// jobs, so one short line above the jobs says where the button went.
export function putInEmail(today, block) {
  try {
    const m = PIECES.exec(today);
    if (!block || !m) return today;
    const [, head, hi, towns = "", open, button = "", foot] = m;
    const where = button ? '<p style="font-size:14px;color:#556">The download button is under the jobs.</p>' : "";
    const made = head + hi + towns + where + block + button + open + foot;
    return new TextEncoder().encode(made).length <= MAX_EMAIL ? made : today;
  } catch { return today; }
}

// Called once per send. Returns null (nobody sees a change) or { shown, put(html, email) }.
export async function prepare(bucket, etag, nowMs = Date.now()) {
  try {
    const so = await bucket.get(SETTINGS_KEY);
    if (!so || so.size > MAX_FILE) return null;
    const set = JSON.parse(await so.text());
    if (!set || set.on !== true || !set.customers || typeof set.customers !== "object" || Array.isArray(set.customers)) return null;
    const po = await bucket.get(JOBS_KEY);
    if (!po || po.size > MAX_FILE) return null;
    const pool = JSON.parse(await po.text());
    if (!poolOk(pool, etag, nowMs)) return null;
    const lines = new Map(Object.entries(set.customers).map(([k, v]) => [k.trim().toLowerCase(), v]));
    return {
      shown: 0,
      put(html, email) {
        try {
          const key = String(email || "").trim().toLowerCase();
          const line = lines.has(key) ? lines.get(key) ?? "off" : set.everyone_else === "ten" ? null : "off";
          if (line !== null && !lineOk(line)) return html;   // "off", or a line with a mistake in it
          const out = putInEmail(html, blockHtml(pool, line));
          if (out !== html) this.shown++;
          return out;
        } catch { return html; }
      },
    };
  } catch { return null; }
}
