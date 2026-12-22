// MassPermits: the stop list (R2 key optout.json). Shared by every automatic
// prospect or reader email.
//
// WHY THIS EXISTS. The nurture follow-ups have always said: Reply "stop" to
// opt out. Nothing read those replies. A sample requester replied "Stop" on
// 2026-12-01 and still got the pricing follow-up on 2026-12-04, because the
// only suppression the sender knew about was paying subscribers. This file is
// the list those replies now go on, and every marketing or follow-up sender
// checks it before every send.
//
// FORMAT (written by hand or by the main session, never by a public endpoint):
//   {"version":1,"updated":"<ISO time>","emails":["lowercase@example.com", ...]}
// Addresses are compared trimmed and lower-cased on both sides, so a hand edit
// that leaves capitals or spaces still matches.
//
// FAILS CLOSED. readOptout() throws when the object is missing, is not JSON,
// has the wrong version or shape, or holds an entry that is not an address.
// Callers that send marketing mail catch that and send NOTHING, exactly as
// newsletter-send.js already does when subscribers.json cannot be read. A
// skipped marketing day costs almost nothing; mailing someone who asked us to
// stop is the thing this file exists to prevent.
//
// This module makes no network call and writes nothing. It never logs or
// returns an address: the error messages carry counts and positions only,
// because the callers' callers print responses into public Actions logs.

export const OPTOUT_KEY = "optout.json";

export const normEmail = (s) => String(s == null ? "" : s).trim().toLowerCase();

// An ALLOW list, not a ban list (review 12-21: a ban list let invisible
// Unicode, a stray leading quote or asterisk, 'prospects/' prefixes and
// lookalike letters through, and those never matched a recipient).
// Local part: ASCII letters, digits and _ % + ' & = -, single dots between
// them, starting with a letter or digit (so O'Brien is accepted). Domain:
// dotted ASCII labels ending in a 2+ letter TLD or an xn-- punycode TLD.
// Entries are lower-cased first. Anything else fails the whole list closed.
const EMAIL_SHAPE = /^[a-z0-9](?:[a-z0-9_%+'&=-]|\.(?=[a-z0-9_%+'&=-]))*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:[a-z]{2,}|xn--[a-z0-9]+(?:-[a-z0-9]+)*)$/;

// Returns a Set of normalized addresses. Throws an Error whose message starts
// with "optout.json" and says what was wrong; it never contains an address.
export async function readOptout(bucket) {
  let obj;
  try {
    obj = await bucket.get(OPTOUT_KEY);
  } catch (e) {
    throw new Error("optout.json read failed (" + String((e && e.message) || e).slice(0, 60) + ")");
  }
  if (!obj) throw new Error("optout.json missing");
  let data;
  try {
    data = JSON.parse(await obj.text());
  } catch {
    // The parser's own message is NOT passed on: V8 quotes a slice of the
    // input in it, and the input is a list of addresses.
    throw new Error("optout.json unparseable (not valid JSON)");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("optout.json is not an object");
  }
  if (data.version !== 1) throw new Error("optout.json version is not 1");
  if (!Array.isArray(data.emails)) throw new Error("optout.json emails is not an array");
  const out = new Set();
  data.emails.forEach((e, i) => {
    if (typeof e !== "string") throw new Error("optout.json entry " + i + " is not a string");
    const v = normEmail(e);
    if (!v) return; // a blank line in a hand edit stops nobody and hides nobody
    // A BARE address only. Anything else ('Name <a@b.com>' pasted from Gmail,
    // 'mailto:a@b.com', a trailing comma) would never equal a recipient, so the
    // person it was meant to stop would still be mailed. Reject it here so the
    // whole sender fails closed until the entry is fixed.
    if (!EMAIL_SHAPE.test(v)) throw new Error("optout.json entry " + i + " is not a bare email address");
    out.add(v);
  });
  return out;
}

export function isOptedOut(set, email) {
  return set.has(normEmail(email));
}
