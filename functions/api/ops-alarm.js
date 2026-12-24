// MassPermits: owner alarm for the internal daily job (Pages Function).
//
// WHY THIS EXISTS. An office computer checks its own daily job every weekday
// afternoon and stores one small status object in private R2. If the job fails,
// the status is red. If the computer is off or its check is broken, the status
// is late or missing. Both must reach the owner the same day, so this function
// reads that object and emails the owner. A green or quiet day sends nothing.
//
// WHO MAY CALL IT
//   1. GitHub Actions on this repo's main branch (the same OIDC check as
//      mail-owner.js). This is the clock that notices silence.
//   2. A caller that has JUST written to the private bucket: it puts a fresh
//      random run number in ops-alarm-status.json or ops-alarm-kick.json and
//      names the same number in X-Ops-Run within ten minutes. That proves
//      bucket write access and nothing else, and the number dies by itself.
// Nothing the caller sends is used, except ?drill=silent from GitHub (a test).
//
// WHAT IT CAN DO. Read two objects, write ops-alarm-sent.json, and send mail to
// the owner. The recipient comes from the server's settings, never from a
// caller or from the stored object. It touches no customer object, and
// it answers with counts only, because workflow logs here are public.
//
// ONE EMAIL PER PROBLEM PER DAY, and one more the same day when the problem
// reaches something that was not in that email. ops-alarm-sent.json holds the last day each
// problem was mailed. The send happens before that record is written: if the
// record is lost the owner gets a second copy, never none.

import { verifyGitHubOIDC } from "./_github-oidc.js";

export const STATUS_KEY = "ops-alarm-status.json";
export const KICK_KEY = "ops-alarm-kick.json";
export const SENT_KEY = "ops-alarm-sent.json";
const RUN_MAX_AGE_MS = 10 * 60_000;
const DAY_MS = 86400_000;
const CHECKIN_FROM = 15 * 60;       // 3:00 PM Eastern: the first check that counts for the day
const SILENT_AFTER = 15 * 60 + 45;  // 3:45 PM Eastern: no check by now means silence

export async function onRequestPost({ request, env }) {
  const now = Date.now();
  const auth = await allowed(request, env, now);
  if (!auth.ok) return json({ error: "unauthorized", reason: auth.reason }, 401);

  const status = await readJson(env, STATUS_KEY);
  const drill = auth.by === "github" && new URL(request.url).searchParams.get("drill") === "silent";
  const { day, problems } = drill ? silentDrill(now) : judge(status.value, status.uploaded, now);

  const sent = (await readJson(env, SENT_KEY)).value || {};
  const told = sent.told && typeof sent.told === "object" ? sent.told : {};
  const mail = problems.filter((p) => shouldTell(told[p.key], p, day));
  if (!mail.length) return json({ ok: true, told: 0 });

  const { subject, text, html } = compose(mail);
  const to = String(env.OPS_ALARM_TO || env.OWNER_EMAIL || "patrick@masspermits.com")
    .split(",").map((s) => s.trim()).filter(Boolean);
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
      // Two clocks can call in the same second. The mail service keeps one. The
      // short hash of the names lets a longer list go out later the same day.
      "Idempotency-Key": `ops-alarm/${day}/${hash(mail.map((p) => p.key + ":" + [...p.towns].sort()).join("|"))}/` +
        mail.map((p) => p.key).join("+").slice(0, 200),
    },
    body: JSON.stringify({ from: env.FROM_EMAIL, to, subject, text, html }),
  });
  // 409: this very notice was already accepted a moment ago.
  if (!resp.ok && resp.status !== 409) return json({ ok: false, error: "mail " + resp.status }, 502);

  for (const p of mail) {
    const had = told[p.key] && told[p.key].day === day && Array.isArray(told[p.key].towns) ? told[p.key].towns : [];
    told[p.key] = { day, towns: [...new Set([...had, ...p.towns])] };
  }
  for (const k of Object.keys(told)) {
    if (!(Date.parse(told[k].day) > now - 45 * DAY_MS)) delete told[k];
  }
  await env.BUNDLES.put(SENT_KEY, JSON.stringify({ told, at: new Date(now).toISOString() }),
    { httpMetadata: { contentType: "application/json" } });
  return json({ ok: true, told: mail.length });
}

async function allowed(request, env, now) {
  if (request.headers.get("authorization")) {
    const a = await verifyGitHubOIDC(request);
    return a.ok ? { ok: true, by: "github" } : { ok: false, reason: a.reason };
  }
  const run = request.headers.get("x-ops-run") || "";
  if (!/^[0-9a-f]{32}$/.test(run)) return { ok: false, reason: "no-run" };
  for (const key of [STATUS_KEY, KICK_KEY]) {
    const o = await readJson(env, key);
    const age = now - (o.uploaded || 0);
    if (o.value && o.value.run === run && age < RUN_MAX_AGE_MS) return { ok: true, by: "run" };
  }
  return { ok: false, reason: "run" };
}

// What is wrong right now. Before noon Eastern the day before is judged, so a
// clock that fires late in the night still reports the right day.
export function judge(status, uploaded, now) {
  const et = eastern(now);
  const day = et.minutes < 12 * 60 ? shift(et.day, -1) : et.day;
  const over = et.day !== day;
  const st = status && typeof status === "object" && !Array.isArray(status) ? status : null;
  const quiet = new Set(Array.isArray(st && st.quiet_days) ? st.quiet_days : []);
  const weekday = new Date(day + "T12:00:00Z").getUTCDay();
  const business = weekday >= 1 && weekday <= 5 && !quiet.has(day);

  // A test report is mailed only while it is fresh, and never counts as a check.
  const isDrill = !!st && st.drill === true;
  if (isDrill && now - (uploaded || 0) < RUN_MAX_AGE_MS) {
    const id = String(st.run || "").slice(0, 8).replace(/[^0-9a-f]/g, "");
    return { day, problems: list(st).map((p) => ({ ...p, key: `drill-${id}-${p.key}` })) };
  }

  const today = business && st && !isDrill && st.day === day;
  const problems = today ? list(st) : [];
  if (today && st.light === "red" && !problems.length) {
    problems.push({
      key: "red_no_reason", towns: [], repeat: "daily",
      title: "The alarm on your computer is red but did not say why",
      say: "Your computer checked the daily data job and found something wrong, but its report holds no reason.",
      next: "Tell Claude: the town alarm is red without a reason, look at its log.",
    });
  }
  if (business && (over || et.minutes >= SILENT_AFTER)) {
    const last = uploaded ? eastern(uploaded) : null;
    const seen = !isDrill && last && (last.day > day || (last.day === day && last.minutes >= CHECKIN_FROM));
    if (!seen) {
      problems.unshift(silent(day, last));
    } else if (!st || (st.day === day && !["green", "red"].includes(st.light))) {
      problems.unshift({
        key: "bad_status", towns: [], repeat: "daily",
        title: "The alarm on your computer sent something unreadable",
        say: "Your computer checked in, but its report does not say whether the daily data job is fine.",
        next: "Tell Claude: the alarm status from my computer is unreadable.",
      });
    } else if (st.day !== day) {
      problems.unshift({
        key: "wrong_day", towns: [], repeat: "daily",
        title: "The alarm on your computer looked at the wrong day",
        say: `Your computer checked in, but its report is not about ${dayWords(day)}, so nobody checked that day.`,
        next: "Tell Claude: the town alarm reports the wrong day, check the clock and the alarm on my computer.",
      });
    }
  }
  return { day, problems };
}

function silent(day, last) {
  const seen = last
    ? `It last checked in on ${dayWords(last.day)} at ${clock(last.minutes)}.`
    : "It has never checked in.";
  return {
    key: "computer_silent", towns: [], repeat: "daily",
    title: "Your computer did not check in, so the daily data job may not have run",
    say: `Your computer was due to report on the daily data job by 3:05 PM on ${dayWords(day)} and did not. ` +
      `${seen} It may be off, asleep, offline or signed out, or its alarm may be broken.`,
    next: "Turn the computer on, sign in and open the Claude app. The alarm on it checks again by itself and tells " +
      "you if anything was missed.",
  };
}

function silentDrill(now) {
  const day = eastern(now).day;
  const p = silent(day, null);
  return { day, problems: [{ ...p, key: `drill-silent-${now}`, title: "TEST: " + p.title,
    say: "This is a test of the alarm, not a real problem. A real one would read: " + p.say }] };
}

// Only known fields, capped, and no address or markup whatever was stored.
function list(st) {
  return (Array.isArray(st.problems) ? st.problems : []).slice(0, 12)
    .filter((p) => p && typeof p === "object")
    .map((p) => ({
      key: String(p.key || "other").replace(/[^a-z0-9_-]/gi, "").slice(0, 40) || "other",
      title: plain(p.title, 120) || "Something is wrong with the daily data job",
      say: plain(p.say, 750),
      next: plain(p.next, 450),
      towns: (Array.isArray(p.towns) ? p.towns : []).slice(0, 400).map((t) => plain(t, 30)),
      repeat: p.repeat === "new" ? "new" : "daily",
    }));
}

// The same list as clean() in town_alarm.py: an address, a phone or a key, however it is spelled.
const HIDE = [
  [/\S+@\S+/g, "(address removed)"],
  [new RegExp("\\b[\\w.+-]+\\s*[(\\[]?\\s*\\bat\\b\\s*[)\\]]?\\s*[\\w-]+(?:(?:\\.|\\s\\.\\s|\\s+dot\\s+)[\\w-]+)*" +
    "(?:\\.|\\s\\.\\s|\\s+dot\\s+)(?:com|gov|org|net|us|edu)\\b", "gi"), "(address removed)"],
  [/(?<!\w)(?:\+?1[\s.-]*)?\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}(?!\w)/g, "(number removed)"],
  [new RegExp("\\b(?:sk|pk|rk|re|whsec|gh[a-z]|github_pat|xox[a-z]|glpat)[_-][\\w-]{8,}|\\bAKIA\\w{8,}|" +
    "\\bAIza[\\w-]{8,}|\\beyJ[\\w.-]{8,}|\\bbearer\\s+\\S{6,}|" +
    "\\b\\w*(?:key|token|secret|password)\\s*[:=]\\s*\\S+", "gi"), "(code removed)"],
];

function randomToken(s) {
  const kind = (c) => (/\d/.test(c) ? "d" : c === c.toUpperCase() ? "u" : "l");
  let flips = 0, digits = 0;
  for (let i = 1; i < s.length; i++) {
    const a = kind(s[i - 1]), b = kind(s[i]);
    flips += a !== b;
    digits += (a === "d") !== (b === "d");
  }
  return flips / s.length >= 0.4 || digits >= 5 ? "(code removed)" : s;
}

export function plain(v, max) {
  let s = String(v == null ? "" : v);
  for (const [rx, words] of HIDE) s = s.replace(rx, words);
  return s.replace(/[A-Za-z0-9]{20,}/g, randomToken)
    .replace(/[\u0000-\u001f<>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

// Once a day, and again the same day only when another town joins. "new": on a
// later day only when another town joins, or after a week.
export function shouldTell(prev, p, day) {
  if (!prev || !prev.day) return true;
  const had = new Set(Array.isArray(prev.towns) ? prev.towns : []);
  const joined = p.towns.some((t) => !had.has(t));
  if (prev.day >= day) return prev.day === day && joined;
  if (p.repeat !== "new") return true;
  return (Date.parse(day) - Date.parse(prev.day)) / DAY_MS >= 7 || joined;
}

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h.toString(16);
}

// First line: what is wrong and what happens next.
export function compose(problems) {
  const [p, ...rest] = problems;
  const more = rest.length ? ` (and ${rest.length} more)` : "";
  const subject = `MassPermits alarm: ${p.title}${more}`;
  const foot = "You get this once a day for each problem, and again the same day only if it grows. A day with nothing wrong sends nothing.";
  const text = `${p.title}. Next: ${p.next}\n\n${p.say}\n` +
    rest.map((x) => `\nAlso: ${x.title}.\n${x.say}\nNext: ${x.next}\n`).join("") + `\n${foot}\n`;
  const html = `<div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:560px;font-size:15px;line-height:1.5">` +
    `<p><b>${esc(p.title)}.</b> Next: ${esc(p.next)}</p><p>${esc(p.say)}</p>` +
    rest.map((x) => `<p style="border-top:1px solid #ddd;padding-top:12px"><b>${esc(x.title)}.</b><br>${esc(x.say)}<br>` +
      `Next: ${esc(x.next)}</p>`).join("") +
    `<p style="color:#667;font-size:13px">${esc(foot)}</p></div>`;
  return { subject, text, html };
}

function esc(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const ET = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

export function eastern(ms) {
  const x = Object.fromEntries(ET.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return { day: `${x.year}-${x.month}-${x.day}`, minutes: Number(x.hour) * 60 + Number(x.minute) };
}

function shift(day, n) {
  return new Date(Date.parse(day + "T12:00:00Z") + n * DAY_MS).toISOString().slice(0, 10);
}

function dayWords(day) {
  return new Date(day + "T12:00:00Z")
    .toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" });
}

function clock(m) {
  const h = Math.floor(m / 60);
  return `${h % 12 || 12}:${String(m % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

async function readJson(env, key) {
  const o = await env.BUNDLES.get(key);
  if (!o) return { value: null, uploaded: 0 };
  let value = null;
  try { value = JSON.parse(await o.text()); } catch { /* unreadable counts as no value */ }
  return { value, uploaded: o.uploaded ? new Date(o.uploaded).getTime() : 0 };
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj),
    { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
