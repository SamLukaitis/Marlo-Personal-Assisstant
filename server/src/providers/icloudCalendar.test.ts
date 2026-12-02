import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  icloudFindHome,
  icloudListCalendars,
  icloudDefaultCalendarUrl,
  icloudListEventsBetween,
  icloudPutEvent,
  icloudDeleteEvent,
  multistatus,
  IcloudAuthError,
} from "./icloudCalendar.js";

// Shaped like iCloud's real 207 responses: its own namespace prefixes, a partition host for the
// calendar home, and a Reminders list (VTODO only) mixed in with the calendars.
const PRINCIPAL = `<?xml version="1.0"?><multistatus xmlns="DAV:"><response><href>/</href><propstat><prop>
<current-user-principal><href>/123456/principal/</href></current-user-principal></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`;
const HOME = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/123456/principal/</d:href>
<d:propstat><d:prop><cal:calendar-home-set><d:href xmlns:d="DAV:">https://p42-caldav.icloud.com:443/123456/calendars/</d:href></cal:calendar-home-set></d:prop>
<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
const CALENDARS = `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
<response><href>/123456/calendars/</href><propstat><prop><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response>
<response><href>/123456/calendars/home/</href><propstat><prop><displayname>Home</displayname><resourcetype><collection/><C:calendar/></resourcetype>
<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
<current-user-privilege-set><privilege><read/></privilege><privilege><write/></privilege></current-user-privilege-set></prop><status>HTTP/1.1 200 OK</status></propstat></response>
<response><href>/123456/calendars/work/</href><propstat><prop><displayname>Work &amp; Projects</displayname><resourcetype><collection/><C:calendar/></resourcetype>
<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
<current-user-privilege-set><privilege><all/></privilege></current-user-privilege-set></prop><status>HTTP/1.1 200 OK</status></propstat></response>
<response><href>/123456/calendars/tasks/</href><propstat><prop><displayname>Reminders</displayname><resourcetype><collection/><C:calendar/></resourcetype>
<C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set></prop><status>HTTP/1.1 200 OK</status></propstat></response>
</multistatus>`;
const DEFAULT_CAL = `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><response><href>/123456/calendars/</href>
<propstat><prop><C:schedule-default-calendar-URL><href>/123456/calendars/work/</href></C:schedule-default-calendar-URL></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`;
const EVENTS = `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
<response><href>/123456/calendars/home/abc.ics</href><propstat><prop><getetag>"etag-1"</getetag><C:calendar-data><![CDATA[BEGIN:VCALENDAR
BEGIN:VEVENT
UID:abc
DTSTART:20261204T200000Z
DTEND:20261204T210000Z
SUMMARY:Dinner
BEGIN:VALARM
TRIGGER:-PT15M
END:VALARM
END:VEVENT
END:VCALENDAR
]]></C:calendar-data></prop><status>HTTP/1.1 200 OK</status></propstat></response>
<response><href>/123456/calendars/home/weekly.ics</href><propstat><prop><getetag>"etag-2"</getetag><C:calendar-data>BEGIN:VCALENDAR
BEGIN:VEVENT
UID:weekly
DTSTART:20261207T090000Z
DTEND:20261207T093000Z
RECURRENCE-ID:20261207T090000Z
SUMMARY:Stand-up &amp; plan
END:VEVENT
END:VCALENDAR
</C:calendar-data></prop><status>HTTP/1.1 200 OK</status></propstat></response>
</multistatus>`;

const creds = { appleId: "jake@icloud.com", password: "abcd-efgh-ijkl-mnop", homeUrl: "https://p42-caldav.icloud.com:443/123456/calendars/" };
let fetchMock: ReturnType<typeof vi.fn>;

function reply(status: number, body = "", headers: Record<string, string> = {}) {
  return new Response(body, { status, headers });
}

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("finding the calendars", () => {
  it("follows principal → calendar home on the partition host, with Basic auth", async () => {
    fetchMock.mockResolvedValueOnce(reply(207, PRINCIPAL)).mockResolvedValueOnce(reply(207, HOME));
    const home = await icloudFindHome({ appleId: creds.appleId, password: creds.password });
    expect(home).toBe("https://p42-caldav.icloud.com/123456/calendars/");
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("https://caldav.icloud.com/123456/principal/");
    expect(init.method).toBe("PROPFIND");
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from(`${creds.appleId}:${creds.password}`).toString("base64")}`);
  });

  it("turns a 401 into IcloudAuthError so the user is told to fix the password", async () => {
    fetchMock.mockResolvedValueOnce(reply(401));
    await expect(icloudFindHome(creds)).rejects.toBeInstanceOf(IcloudAuthError);
  });

  it("lists event calendars only, and finds the default one", async () => {
    fetchMock.mockResolvedValueOnce(reply(207, CALENDARS));
    const calendars = await icloudListCalendars(creds);
    expect(calendars).toEqual([
      { url: "https://p42-caldav.icloud.com/123456/calendars/home/", name: "Home", writable: true },
      { url: "https://p42-caldav.icloud.com/123456/calendars/work/", name: "Work & Projects", writable: true },
    ]);
    fetchMock.mockResolvedValueOnce(reply(207, DEFAULT_CAL));
    expect(await icloudDefaultCalendarUrl(creds, calendars)).toBe("https://p42-caldav.icloud.com/123456/calendars/work/");
  });

  it("falls back to the first writable calendar when the server has no default", async () => {
    fetchMock.mockResolvedValueOnce(reply(404, ""));
    const calendars = [{ url: "https://x/a/", name: "A", writable: false }, { url: "https://x/b/", name: "B", writable: true }];
    expect(await icloudDefaultCalendarUrl(creds, calendars)).toBe("https://x/b/");
  });
});

describe("events", () => {
  it("queries with expand and reads each occurrence with its URL, etag and alarms", async () => {
    fetchMock.mockResolvedValueOnce(reply(207, EVENTS));
    const cal = "https://p42-caldav.icloud.com/123456/calendars/home/";
    const events = await icloudListEventsBetween(creds, cal, new Date("2026-12-01T00:00:00Z"), new Date("2026-12-10T00:00:00Z"), "Europe/London");
    const [, init] = fetchMock.mock.calls[0];
    expect(init.method).toBe("REPORT");
    expect(init.body).toContain('<c:expand start="20261201T000000Z" end="20261210T000000Z"/>');
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ href: `${cal}abc.ics`, etag: '"etag-1"', title: "Dinner", alertMinutes: [15], recurring: false });
    expect(events[1]).toMatchObject({ title: "Stand-up & plan", recurring: true });
  });

  it("retries without expand when the server refuses it", async () => {
    fetchMock.mockResolvedValueOnce(reply(400, "bad request")).mockResolvedValueOnce(reply(207, EVENTS));
    const events = await icloudListEventsBetween(creds, "https://p42-caldav.icloud.com/123456/calendars/home/", new Date("2026-12-01"), new Date("2026-12-10"), "Europe/London");
    expect(events).toHaveLength(2);
    expect(fetchMock.mock.calls[1][1].body).not.toContain("expand");
  });

  it("creates with If-None-Match and updates with the etag that was read", async () => {
    fetchMock.mockImplementation(async () => reply(201));
    await icloudPutEvent(creds, "https://x/a.ics", "BEGIN:VCALENDAR", { create: true });
    await icloudPutEvent(creds, "https://x/a.ics", "BEGIN:VCALENDAR", { etag: '"e1"' });
    expect(fetchMock.mock.calls[0][1].headers["If-None-Match"]).toBe("*");
    expect(fetchMock.mock.calls[1][1].headers["If-Match"]).toBe('"e1"');
    expect(fetchMock.mock.calls[1][1].headers["Content-Type"]).toBe("text/calendar; charset=utf-8");
  });

  it("treats deleting an event that's already gone as done", async () => {
    fetchMock.mockResolvedValueOnce(reply(404));
    await expect(icloudDeleteEvent(creds, "https://x/a.ics")).resolves.toBeUndefined();
  });
});

describe("multistatus", () => {
  it("ignores properties that came back 404", () => {
    const xml = `<multistatus xmlns="DAV:"><response><href>/a/</href>
<propstat><prop><displayname>A</displayname></prop><status>HTTP/1.1 200 OK</status></propstat>
<propstat><prop><getctag/></prop><status>HTTP/1.1 404 Not Found</status></propstat></response></multistatus>`;
    const [r] = multistatus(xml);
    expect(r.href).toBe("/a/");
    expect(r.props).toContain("displayname");
    expect(r.props).not.toContain("getctag");
  });
});
