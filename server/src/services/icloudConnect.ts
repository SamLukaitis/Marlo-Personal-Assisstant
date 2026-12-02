// Connecting iCloud Calendar: Marlo sends a private link, the user enters their Apple ID and an
// app-specific password on that page (never in chat — chat history isn't encrypted and goes to the
// model), Marlo checks the login against iCloud, stores the password encrypted, and confirms on
// WhatsApp with the calendars it found.
//
// The link carries a signed token (owner + expiry, HMAC'd with a key derived from ENCRYPTION_KEY),
// valid for an hour and usable once. No table needed: the only state is the "used" marker.
import crypto from "node:crypto";
import { SERVER_URL } from "../config.js";
import { getSetting, setSetting, listPhoneNumbersForUser } from "../db/store.js";
import { upsertIcloudAccount } from "../db/calendarStore.js";
import { icloudFindHome, icloudListCalendars, icloudDefaultCalendarUrl, IcloudAuthError } from "../providers/icloudCalendar.js";
import { invalidateCalendarTargets } from "./calendarTargets.js";
import { sendScriptedLink, sendScriptedText } from "./whatsappReply.js";

const TOKEN_TTL_MS = 60 * 60 * 1000;
const USED_KEY = "icloud_connect_used_token";

function key(): Buffer {
  const secret = process.env.ENCRYPTION_KEY;
  if (!secret) throw new Error("ENCRYPTION_KEY is not set");
  return crypto.createHash("sha256").update(`icloud-connect:${secret}`).digest();
}

function sign(payload: string): string {
  return crypto.createHmac("sha256", key()).update(payload).digest("base64url");
}

export function createIcloudConnectToken(ownerId: number, now = Date.now()): string {
  const payload = Buffer.from(`${ownerId}.${now + TOKEN_TTL_MS}`).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

// The owner the token was issued to, or null when it's forged, expired or already used.
export function verifyIcloudConnectToken(token: string, now = Date.now()): number | null {
  const [payload, sig] = String(token ?? "").split(".");
  if (!payload || !sig) return null;
  const expected = sign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const [ownerRaw, expRaw] = Buffer.from(payload, "base64url").toString().split(".");
  const ownerId = Number(ownerRaw);
  if (!Number.isInteger(ownerId) || !(Number(expRaw) > now)) return null;
  if (getSetting(ownerId, USED_KEY) === sig) return null;
  return ownerId;
}

function markTokenUsed(ownerId: number, token: string): void {
  setSetting(ownerId, USED_KEY, token.split(".")[1] ?? "");
}

export function icloudConnectUrl(ownerId: number): string {
  return `${SERVER_URL}/connect/icloud?t=${createIcloudConnectToken(ownerId)}`;
}

// The connect_icloud_calendar tool. On WhatsApp the link goes out as a button; on the web the
// model shows the URL itself.
export async function sendIcloudConnectLink(ownerId: number, phone?: string): Promise<Record<string, unknown>> {
  const url = icloudConnectUrl(ownerId);
  if (!phone) return { ok: true, url, note: "Show the user this link. It works once, for an hour." };
  await sendScriptedLink(
    phone,
    "Tap below to connect your *iCloud Calendar*. You'll need an app-specific password from Apple. The page shows you how to make one in about a minute. The link works once, for an hour.",
    "Connect iCloud",
    url
  );
  return {
    ok: true,
    sent: "The link was sent as its own message. Don't repeat it; just say it's there.",
  };
}

export type ConnectOutcome = { ok: true; calendars: string[] } | { ok: false; message: string };

export async function completeIcloudConnect(token: string, appleId: string, password: string): Promise<ConnectOutcome> {
  const ownerId = verifyIcloudConnectToken(token);
  if (ownerId === null) return { ok: false, message: "This link has expired or was already used. Ask Marlo for a new one." };
  const email = appleId.trim();
  // App-specific passwords are shown as xxxx-xxxx-xxxx-xxxx; spaces from copying are harmless.
  const pass = password.replace(/\s+/g, "");
  if (!email || !pass) return { ok: false, message: "Enter your Apple ID email and the app-specific password." };
  try {
    const homeUrl = await icloudFindHome({ appleId: email, password: pass });
    const calendars = await icloudListCalendars({ appleId: email, password: pass, homeUrl });
    const main = await icloudDefaultCalendarUrl({ appleId: email, password: pass, homeUrl }, calendars);
    upsertIcloudAccount(ownerId, email, pass, homeUrl);
    markTokenUsed(ownerId, token);
    invalidateCalendarTargets(ownerId);
    const names = calendars.map((c) => (c.url === main ? `${c.name} (main)` : c.name));
    void confirmOnWhatsApp(ownerId, names);
    return { ok: true, calendars: names };
  } catch (err) {
    if (err instanceof IcloudAuthError) {
      return {
        ok: false,
        message:
          "Apple didn't accept that. Check the email is your Apple ID, and use an app-specific password (not your normal Apple password).",
      };
    }
    console.error("icloudConnect: couldn't reach iCloud", err);
    return { ok: false, message: "Couldn't reach iCloud just now. Try again in a minute." };
  }
}

async function confirmOnWhatsApp(ownerId: number, names: string[]): Promise<void> {
  const phone = listPhoneNumbersForUser(ownerId)[0]?.phone;
  if (!phone) return;
  const text =
    `iCloud Calendar connected. I can see: ${names.join(", ")}.\n\n` +
    "New plans you tell me about now go on your main iCloud calendar *and* your Google calendar, and I keep them in sync. " +
    'Say "use my Work calendar for work" or "which calendars do you use?" to change that.';
  await sendScriptedText(phone, text, ownerId).catch((err) => console.error("icloudConnect: confirmation didn't send", err));
}
