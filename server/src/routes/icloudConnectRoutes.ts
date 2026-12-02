import express, { Router } from "express";
import { verifyIcloudConnectToken, completeIcloudConnect } from "../services/icloudConnect.js";

// Public, mounted before the blanket /api requireAuth (like phoneActionRoutes): the person arrives
// from a WhatsApp link with no web session. The signed one-time token in the URL is the only
// credential (services/icloudConnect.ts). A plain HTML form, no client JavaScript.
export const icloudConnectRoutes = Router();

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function page(body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Connect iCloud Calendar</title>
<style>
:root{--bg:#f7f6f3;--card:#fff;--text:#1d1d1f;--muted:#6e6e73;--accent:#0a7c5a;--line:#e3e1dc;--err:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#141414;--card:#1e1e1e;--text:#f2f2f2;--muted:#a1a1a6;--accent:#3ccf9a;--line:#333;--err:#ff8a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:460px;margin:0 auto;padding:32px 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:24px}
h1{font-size:22px;margin:0 0 8px}p,li{color:var(--muted)}ol{padding-left:20px}a{color:var(--accent)}
label{display:block;font-weight:600;margin:16px 0 6px}input{width:100%;padding:12px;border:1px solid var(--line);border-radius:10px;font-size:16px;background:var(--bg);color:var(--text)}
button{margin-top:20px;width:100%;padding:14px;border:0;border-radius:10px;background:var(--accent);color:#fff;font-size:16px;font-weight:600}
.err{color:var(--err);font-weight:600}.small{font-size:13px}
</style></head><body><main><div class="card">${body}</div></main></body></html>`;
}

function form(token: string, error?: string, appleId = ""): string {
  return page(`<h1>Connect iCloud Calendar</h1>
<p>Marlo needs an <strong>app-specific password</strong> to use your iCloud calendar. It's not your normal Apple password, and you can revoke it any time.</p>
<ol>
<li>Go to <a href="https://account.apple.com/account/manage" target="_blank" rel="noopener">account.apple.com</a> and sign in.</li>
<li>Open <strong>Sign-In and Security → App-Specific Passwords</strong>.</li>
<li>Tap <strong>+</strong>, name it "Marlo", and copy the password it shows.</li>
</ol>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/connect/icloud" autocomplete="off">
<input type="hidden" name="t" value="${escapeHtml(token)}">
<label for="apple_id">Apple ID email</label>
<input id="apple_id" name="apple_id" type="email" inputmode="email" autocapitalize="none" required value="${escapeHtml(appleId)}">
<label for="password">App-specific password</label>
<input id="password" name="password" type="password" placeholder="xxxx-xxxx-xxxx-xxxx" autocapitalize="none" required>
<button type="submit">Connect</button>
</form>
<p class="small">Marlo stores the password encrypted and uses it only to read and change your calendar.</p>`);
}

icloudConnectRoutes.get("/connect/icloud", (req, res) => {
  const token = String(req.query.t ?? "");
  res.set("Cache-Control", "no-store").set("Referrer-Policy", "no-referrer").type("html");
  if (verifyIcloudConnectToken(token) === null) {
    res.status(410).send(page(`<h1>Link expired</h1><p>This link has expired or was already used. Ask Marlo on WhatsApp for a new one: "connect my iCloud calendar".</p>`));
    return;
  }
  res.send(form(token));
});

icloudConnectRoutes.post("/connect/icloud", express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const token = String(body.t ?? "");
  const appleId = String(body.apple_id ?? "");
  res.set("Cache-Control", "no-store").set("Referrer-Policy", "no-referrer").type("html");
  const outcome = await completeIcloudConnect(token, appleId, String(body.password ?? ""));
  if (!outcome.ok) {
    res.status(400).send(verifyIcloudConnectToken(token) === null ? page(`<h1>Couldn't connect</h1><p>${escapeHtml(outcome.message)}</p>`) : form(token, outcome.message, appleId));
    return;
  }
  res.send(
    page(`<h1>Connected</h1><p>Marlo can now use your iCloud calendars: ${escapeHtml(outcome.calendars.join(", "))}.</p><p>You can close this page and go back to WhatsApp.</p>`)
  );
});
