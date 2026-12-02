// iCloud Calendar over CalDAV (RFC 4791), signed in with the user's Apple ID and an app-specific
// password (appleid.apple.com → Sign-In and Security → App-Specific Passwords). Apple has no
// OAuth for calendars, so this is the only direct route.
//
// Plain fetch + a small tolerant XML reader rather than a DAV library: Marlo needs five requests
// (find the principal, find the calendar home, list calendars, query events, PUT/DELETE one
// event), and iCloud's responses are predictable apart from namespace prefixes, which the reader
// ignores.
//
// Repeating events: events are queried with CALDAV:expand so the server returns one VEVENT per
// occurrence. If a server ignores expand, a repeating event shows only when its first occurrence
// falls in the window (logged) — `npm run icloud:probe` checks this against a real account.
import crypto from "node:crypto";
import { DateTime } from "luxon";
import { parseIcs, type IcsEvent } from "../services/ics.js";

export const ICLOUD_CALDAV_URL = "https://caldav.icloud.com/";

export interface IcloudCredentials {
  appleId: string;
  password: string;
  // Found on connect and stored, so each request goes straight to the user's partition host.
  homeUrl?: string | null;
}

export interface IcloudCalendar {
  url: string;
  name: string;
  writable: boolean;
}

export interface IcloudEvent extends IcsEvent {
  href: string; // absolute URL of the calendar object — the event's id
  etag?: string;
  calendarUrl: string;
}

export class IcloudAuthError extends Error {
  constructor() {
    super("iCloud rejected the Apple ID or app-specific password");
    this.name = "IcloudAuthError";
  }
}

export class IcloudRequestError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
    this.name = "IcloudRequestError";
  }
}

// ---- tiny XML reader -------------------------------------------------------------------------

function decodeXml(text: string): string {
  const cdata = text.match(/^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/);
  if (cdata) return cdata[1];
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

// Inner XML of every element with this local name, whatever its namespace prefix.
export function xmlElements(xml: string, localName: string): string[] {
  const re = new RegExp(`<(?:[\\w.-]+:)?${localName}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</(?:[\\w.-]+:)?${localName}\\s*>)`, "g");
  const out: string[] = [];
  for (const m of xml.matchAll(re)) out.push(m[1] ?? "");
  return out;
}

export function xmlText(xml: string, localName: string): string | undefined {
  const first = xmlElements(xml, localName)[0];
  return first === undefined ? undefined : decodeXml(first.trim());
}

export function xmlHas(xml: string, localName: string): boolean {
  return new RegExp(`<(?:[\\w.-]+:)?${localName}[\\s/>]`).test(xml);
}

// The <response> blocks of a 207 Multi-Status body, keeping only the successful propstat.
export function multistatus(xml: string): { href: string; props: string }[] {
  return xmlElements(xml, "response").map((r) => {
    const href = xmlText(r, "href") ?? "";
    const okProps = xmlElements(r, "propstat")
      .filter((p) => /\s200\s/.test(` ${xmlText(p, "status") ?? ""} `))
      .join("\n");
    return { href, props: okProps };
  });
}

// ---- HTTP ------------------------------------------------------------------------------------

async function dav(
  creds: IcloudCredentials,
  method: string,
  url: string,
  options: { body?: string; depth?: "0" | "1"; headers?: Record<string, string> } = {}
): Promise<{ status: number; text: string; headers: Headers }> {
  const auth = Buffer.from(`${creds.appleId}:${creds.password}`).toString("base64");
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Basic ${auth}`,
      ...(options.body !== undefined && method !== "PUT" ? { "Content-Type": "application/xml; charset=utf-8" } : {}),
      ...(options.depth ? { Depth: options.depth } : {}),
      ...options.headers,
    },
    body: options.body,
    redirect: "follow",
  });
  const text = await res.text();
  if (res.status === 401 || res.status === 403) throw new IcloudAuthError();
  if (res.status >= 400) {
    throw new IcloudRequestError(res.status, `iCloud ${method} ${new URL(url).pathname} failed: ${res.status} ${text.slice(0, 200)}`);
  }
  return { status: res.status, text, headers: res.headers };
}

const NS = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"';

// Apple ID + app password → the user's calendar home URL. Throws IcloudAuthError on a bad login.
export async function icloudFindHome(creds: IcloudCredentials): Promise<string> {
  const principalRes = await dav(creds, "PROPFIND", ICLOUD_CALDAV_URL, {
    depth: "0",
    body: `<?xml version="1.0"?><d:propfind ${NS}><d:prop><d:current-user-principal/></d:prop></d:propfind>`,
  });
  const principalBlock = xmlElements(principalRes.text, "current-user-principal")[0];
  const principalHref = principalBlock !== undefined ? xmlText(principalBlock, "href") : undefined;
  if (!principalHref) throw new IcloudRequestError(500, "iCloud didn't say where this account's calendars are");
  const principalUrl = new URL(principalHref, ICLOUD_CALDAV_URL).toString();

  const homeRes = await dav(creds, "PROPFIND", principalUrl, {
    depth: "0",
    body: `<?xml version="1.0"?><d:propfind ${NS}><d:prop><c:calendar-home-set/></d:prop></d:propfind>`,
  });
  const homeBlock = xmlElements(homeRes.text, "calendar-home-set")[0];
  const homeHref = homeBlock !== undefined ? xmlText(homeBlock, "href") : undefined;
  if (!homeHref) throw new IcloudRequestError(500, "iCloud didn't return a calendar home");
  return new URL(homeHref, principalUrl).toString();
}

async function homeOf(creds: IcloudCredentials): Promise<string> {
  return creds.homeUrl || (await icloudFindHome(creds));
}

// Calendars that hold events (iCloud's Reminders lists are also calendars, VTODO-only — skipped).
export async function icloudListCalendars(creds: IcloudCredentials): Promise<IcloudCalendar[]> {
  const home = await homeOf(creds);
  const res = await dav(creds, "PROPFIND", home, {
    depth: "1",
    body:
      `<?xml version="1.0"?><d:propfind ${NS}><d:prop><d:displayname/><d:resourcetype/>` +
      `<c:supported-calendar-component-set/><d:current-user-privilege-set/></d:prop></d:propfind>`,
  });
  const calendars: IcloudCalendar[] = [];
  for (const { href, props } of multistatus(res.text)) {
    const resourcetype = xmlElements(props, "resourcetype")[0] ?? "";
    if (!xmlHas(resourcetype, "calendar")) continue;
    const comps = xmlElements(props, "supported-calendar-component-set")[0];
    if (comps !== undefined && comps.trim() && !/name="VEVENT"/i.test(comps)) continue;
    const privileges = xmlElements(props, "current-user-privilege-set")[0];
    const writable = privileges === undefined || !privileges.trim() || xmlHas(privileges, "write") || xmlHas(privileges, "all");
    calendars.push({
      url: new URL(href, home).toString(),
      name: xmlText(props, "displayname") || "Calendar",
      writable,
    });
  }
  return calendars;
}

// The calendar new events go to when the user hasn't picked one (RFC 6638's default calendar),
// or the first writable one when the server doesn't say.
export async function icloudDefaultCalendarUrl(creds: IcloudCredentials, calendars: IcloudCalendar[]): Promise<string | null> {
  const writable = calendars.filter((c) => c.writable);
  try {
    const home = await homeOf(creds);
    const res = await dav(creds, "PROPFIND", home, {
      depth: "0",
      body: `<?xml version="1.0"?><d:propfind ${NS}><d:prop><c:schedule-default-calendar-URL/></d:prop></d:propfind>`,
    });
    const block = xmlElements(res.text, "schedule-default-calendar-URL")[0];
    const href = block !== undefined ? xmlText(block, "href") : undefined;
    if (href) {
      const url = new URL(href, home).toString();
      if (writable.some((c) => c.url === url)) return url;
    }
  } catch (err) {
    if (err instanceof IcloudAuthError) throw err;
  }
  return writable[0]?.url ?? null;
}

function utcStamp(d: Date): string {
  return DateTime.fromJSDate(d, { zone: "utc" }).toFormat("yyyyLLdd'T'HHmmss'Z'");
}

export async function icloudListEventsBetween(
  creds: IcloudCredentials,
  calendarUrl: string,
  from: Date,
  to: Date,
  homeZone: string
): Promise<IcloudEvent[]> {
  const range = `start="${utcStamp(from)}" end="${utcStamp(to)}"`;
  const query = (expand: boolean) =>
    `<?xml version="1.0"?><c:calendar-query ${NS}><d:prop><d:getetag/>` +
    (expand ? `<c:calendar-data><c:expand ${range}/></c:calendar-data>` : `<c:calendar-data/>`) +
    `</d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">` +
    `<c:time-range ${range}/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
  let res;
  try {
    res = await dav(creds, "REPORT", calendarUrl, { depth: "1", body: query(true) });
  } catch (err) {
    if (!(err instanceof IcloudRequestError) || err.status >= 500) throw err;
    res = await dav(creds, "REPORT", calendarUrl, { depth: "1", body: query(false) });
  }
  const fromMs = from.getTime();
  const toMs = to.getTime();
  const events: IcloudEvent[] = [];
  for (const { href, props } of multistatus(res.text)) {
    const data = xmlText(props, "calendar-data");
    if (!data) continue;
    const etag = xmlText(props, "getetag");
    const parsed = parseIcs(data, homeZone);
    // An expanded series: the master VEVENT (with RRULE) is dropped in favour of its occurrences.
    const occurrences = parsed.some((e) => e.recurrenceId) ? parsed.filter((e) => e.recurrenceId) : parsed;
    for (const e of occurrences) {
      if (e.recurring && !e.recurrenceId) {
        console.warn("icloud: a repeating event came back unexpanded — only its first occurrence is shown");
      }
      const startMs = DateTime.fromISO(e.start, { zone: homeZone }).toMillis();
      const endMs = DateTime.fromISO(e.end, { zone: homeZone }).toMillis();
      if (endMs <= fromMs || startMs >= toMs) continue;
      events.push({ ...e, href: new URL(href, calendarUrl).toString(), calendarUrl, ...(etag ? { etag } : {}) });
    }
  }
  return events;
}

export async function icloudGetEvent(creds: IcloudCredentials, href: string): Promise<{ ics: string; etag?: string }> {
  const res = await dav(creds, "GET", href);
  return { ics: res.text, etag: res.headers.get("etag") ?? undefined };
}

export function newEventHref(calendarUrl: string): { uid: string; href: string } {
  const uid = `${crypto.randomUUID().toUpperCase()}@marlo`;
  const base = calendarUrl.endsWith("/") ? calendarUrl : `${calendarUrl}/`;
  return { uid, href: new URL(`${encodeURIComponent(uid)}.ics`, base).toString() };
}

// Creates (ifNoneMatch) or replaces (ifMatch = the etag that was read) one calendar object.
export async function icloudPutEvent(
  creds: IcloudCredentials,
  href: string,
  ics: string,
  precondition: { create: true } | { etag?: string }
): Promise<void> {
  const headers: Record<string, string> = { "Content-Type": "text/calendar; charset=utf-8" };
  if ("create" in precondition) headers["If-None-Match"] = "*";
  else if (precondition.etag) headers["If-Match"] = precondition.etag;
  await dav(creds, "PUT", href, { body: ics, headers });
}

export async function icloudDeleteEvent(creds: IcloudCredentials, href: string): Promise<void> {
  try {
    await dav(creds, "DELETE", href);
  } catch (err) {
    // Already gone (deleted on the phone) is the outcome that was asked for.
    if (err instanceof IcloudRequestError && err.status === 404) return;
    throw err;
  }
}
