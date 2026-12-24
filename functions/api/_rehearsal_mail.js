// MassPermits monday rehearsal: the weekly email, rendered without sending it.
//
// A byte-for-byte mirror of ONLY the html and subject expressions of
// sendEmail() in weekly-send.js (the `dl`, `note` and `html` expressions, the
// subject ternary and the attachment filename template). Nothing else is
// copied: there is no network call in this file. The one deliberate change is
// `d`, which takes the date it is given so a rehearsal can render a chosen day.
//
// Do NOT improve the copy. The mirror must reproduce today's shipped text
// exactly, stale sentences included; rehearsal_mirror.test.mjs fails the moment
// the two differ. Re-synced 2026-10-04 with weekly-send.js as it stands after
// the dash removal and the coverage rewording (main f73ca0af9 and later).

export function renderWeekly({ name, token, coverage, date }) {
  name = name || "";
  token = token || "";
  coverage = coverage || null;
  const first = name ? " " + name.split(" ")[0] : "";
  const d = date || new Date().toISOString().slice(0, 10);
  // Self-serve download button: the always-works fallback when a spam filter
  // strips or quarantines the attachment (see functions/api/my-leads.js).
  const dl = token
    ? '<p style="margin:18px 0"><a href="https://masspermits.com/api/my-leads?t=' + token + '" ' +
      'style="background:#0e7c6b;color:#fff;font-weight:700;padding:11px 20px;border-radius:8px;' +
      'text-decoration:none;display:inline-block">Download this week\'s leads &rarr;</a></p>' +
      '<p style="color:#667;font-size:12.5px">Attachment not showing? Use the button above. Same file, ' +
      'straight from masspermits.com. Add leads@masspermits.com to your contacts so it always reaches your inbox.</p>'
    : "";
  // One plain line with the real town count (Patrick, 2026-12-24). It replaced
  // the coverage box, the subject warning and the comparison with the old
  // total. towns_in_file is counted from the weekly zip itself when it is built.
  // Never use live_sources here: that counts the towns that answered that day, so
  // it misses carried towns (12-23: it said 55, the zip held 80). No number, no
  // line: a count we cannot read is never guessed.
  const towns = coverage ? Number(coverage.towns_in_file) : 0;
  const note = Number.isInteger(towns) && towns > 1 ? (
    `<p>This week's file covers ${towns} Massachusetts towns.` +
    (coverage.monthly_sources && coverage.monthly_sources.length
      ? " Some towns report once a month or less, so their jobs arrive in batches."
      : "") + "</p>"
  ) : "";
  const html =
    '<div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:560px;color:#0e1622">' +
    '<h2 style="color:#0e7c6b">This week\'s MassPermits leads 📋</h2>' +
    `<p>Hi${first}, your building-permit leads for the week are attached.</p>` +
    note +
    '<p><b>Open MassPermits-Leads.html</b> in any browser. It is an interactive dashboard: live charts, ' +
    'filter by trade &amp; town, look up any contractor\'s active jobs, and click any permit for the ' +
    'full record. CSVs included too.</p>' +
    dl +
    '<p style="color:#667;font-size:13px">Sourced from public municipal building-permit records. ' +
    'Just reply with any questions.<br>MassPermits · masspermits.com</p></div>';
  const subject = "Your weekly MassPermits leads";
  const attachmentName = `MassPermits-weekly-${d}.zip`;
  return { subject, html, attachmentName };
}
