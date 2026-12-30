// MassPermits — OIDC-gated "mail the owner" relay.
//
// Lets GitHub Actions crons deliver internal artifacts (the weekly PR pitch
// digest, alerts) to the owner's inbox via Resend WITHOUT a Resend key ever
// living in GitHub. Hard-locked: recipient is ALWAYS the owner — the caller
// chooses subject + HTML body only, never the destination. Same OIDC gate as
// upload-bundle (this public repo's main branch, keyless).

import { verifyGitHubOIDC } from "./_github-oidc.js";

const MAX_BYTES = 512 * 1024; // digest HTML is ~20KB; anything huge is a bug

export async function onRequestPost(context) {
  const { request, env } = context;
  const auth = await verifyGitHubOIDC(request);
  if (!auth.ok) return json({ error: "unauthorized", reason: auth.reason }, 401);

  const subject = (new URL(request.url).searchParams.get("subject") || "MassPermits automation").slice(0, 160);
  const html = await request.text();
  if (!html || html.length > MAX_BYTES) return json({ error: "bad body size" }, 400);

  const owner = env.OWNER_EMAIL || "patrick@masspermits.com";
  // An alarm goes to every address of the other owner alarm (ops-alarm.js): the
  // server setting OPS_ALARM_TO, comma separated. Everything else: the owner only.
  const to = subject.startsWith("MassPermits alarm")
    ? String(env.OPS_ALARM_TO || owner).split(",").map((s) => s.trim()).filter(Boolean)
    : [owner];
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: env.FROM_EMAIL, to, subject, html }),
  });
  if (!resp.ok) return json({ ok: false, error: "resend " + resp.status }, 502);
  // {ok:true} only (D29, 2026-09-27). Every caller is a workflow that prints
  // this response into a PUBLIC Actions log, and echoing `to` published the
  // owner's own address there. The caller already knows its subject.
  return json({ ok: true });
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}
