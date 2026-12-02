import { describe, it, expect, vi, beforeEach } from "vitest";

const google = vi.hoisted(() => ({
  googleListCalendars: vi.fn(),
  googleCreateEvent: vi.fn(),
  googleUpdateEvent: vi.fn(),
  googleDeleteEvent: vi.fn(),
  googleListEvents: vi.fn(),
  googleListEventsBetween: vi.fn(),
  googleGetEvent: vi.fn(),
}));
vi.mock("../providers/google.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/google.js")>()),
  ...google,
}));

const icloud = vi.hoisted(() => ({
  icloudListCalendars: vi.fn(),
  icloudDefaultCalendarUrl: vi.fn(),
  icloudListEventsBetween: vi.fn(),
  icloudPutEvent: vi.fn(),
  icloudGetEvent: vi.fn(),
  icloudDeleteEvent: vi.fn(),
}));
vi.mock("../providers/icloudCalendar.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/icloudCalendar.js")>()),
  ...icloud,
}));

import { findOrCreateUserByEmail, upsertAccount } from "../db/store.js";
import { upsertIcloudAccount, listPlanCopies } from "../db/calendarStore.js";
import {
  createPlanEvent,
  updateCalendarEvent,
  deleteCalendarEvent,
  listEventsForModel,
  setCalendarPrefs,
  setCalendarRoleByRef,
  getCalendarPrefs,
  undoCalendarChange,
  listCalendarChangesForModel,
  MAX_CHANGES_PER_HOUR,
} from "./calendarSync.js";
import { invalidateCalendarTargets } from "./calendarTargets.js";
import { parseIcs, buildIcs } from "./ics.js";

const zone = "Europe/London";
const HOME = "https://p42-caldav.icloud.com/123/calendars/home/";
const WORK = "https://p42-caldav.icloud.com/123/calendars/work/";
let n = 0;

function setup() {
  n++;
  const user = findOrCreateUserByEmail(`calsync-${n}-${Date.now()}@example.com`);
  const g = upsertAccount(user.id, { provider: "google", email: `g${n}@gmail.com`, accessToken: "t", refreshToken: "r", expiryDate: null });
  const i = upsertIcloudAccount(user.id, `me${n}@icloud.com`, "abcd-efgh", "https://p42-caldav.icloud.com/123/calendars/");
  invalidateCalendarTargets(user.id);
  setCalendarPrefs(user.id, { planning: true, defaultAlerts: true });
  return { user, g, i };
}

const dinner = { start: "2026-12-04T20:00:00", end: "2026-12-04T21:00:00", allDay: false, startTimeZone: zone, endTimeZone: zone };

beforeEach(() => {
  for (const f of [...Object.values(google), ...Object.values(icloud)]) f.mockReset();
  google.googleListCalendars.mockImplementation(async (a: { email: string }) => [
    { id: "primary", name: a.email, primary: true, writable: true },
    { id: "work@group.calendar.google.com", name: "Work", primary: false, writable: true },
  ]);
  google.googleCreateEvent.mockImplementation(async (a: { id: number }, input: { title: string; start: string; end: string }) => ({
    id: "g-evt-1",
    accountId: a.id,
    provider: "google",
    title: input.title,
    start: input.start,
    end: input.end,
  }));
  google.googleUpdateEvent.mockResolvedValue({ id: "g-evt-1" });
  icloud.icloudListCalendars.mockResolvedValue([
    { url: HOME, name: "Home", writable: true },
    { url: WORK, name: "Work", writable: true },
  ]);
  icloud.icloudDefaultCalendarUrl.mockResolvedValue(HOME);
  icloud.icloudPutEvent.mockResolvedValue(undefined);
});

describe("a plan goes on both calendars and stays in sync", () => {
  it("creates it on the personal (main) calendar in Google AND iCloud, with the default alerts on both", async () => {
    const { user, g } = setup();
    const result = await createPlanEvent(user.id, zone, { title: "Dinner with Sam", times: dinner, role: "personal", origin: "chat" });

    expect(result).toMatchObject({ event_ref: expect.stringMatching(/^plan:\d+$/), saved_on: expect.arrayContaining(["Google", "iCloud"]) });
    expect(result.alerts).toBe("1 hour, 30 min and 15 min before; 09:00 on the day");

    // Google: main calendar, alerts as minutes before (09:00 → 11 hours before 20:00).
    const [account, input] = google.googleCreateEvent.mock.calls[0];
    expect(account.id).toBe(g.id);
    expect(input).toMatchObject({ calendarId: "primary", alertMinutes: [60, 30, 15, 660] });

    // iCloud: a new object in the main (Home) calendar, the same alerts as VALARMs.
    const [, href, ics, precondition] = icloud.icloudPutEvent.mock.calls[0];
    expect(href.startsWith(HOME)).toBe(true);
    expect(precondition).toEqual({ create: true });
    const [parsed] = parseIcs(ics, zone);
    expect(parsed).toMatchObject({ title: "Dinner with Sam", start: "2026-12-04T20:00:00Z" });
    expect(parsed.alertMinutes.sort((a, b) => a - b)).toEqual([15, 30, 60, 660]);

    expect(listPlanCopies(user.id, Number(String(result.event_ref).split(":")[1]))).toHaveLength(2);
  });

  it("lists the two copies as ONE event, on both calendars", async () => {
    const { user, g, i } = setup();
    const result = await createPlanEvent(user.id, zone, { title: "Dinner with Sam", times: dinner, role: "personal", origin: "chat" });
    const href = icloud.icloudPutEvent.mock.calls[0][1];
    google.googleListEvents.mockResolvedValue([
      { id: "g-evt-1", accountId: g.id, accountEmail: g.email, provider: "google", title: "Dinner with Sam", start: "2026-12-04T20:00:00Z", end: "2026-12-04T21:00:00Z", alertMinutes: [660, 60, 30, 15] },
      { id: "other", accountId: g.id, accountEmail: g.email, provider: "google", title: "Gym", start: "2026-12-05T08:00:00Z", end: "2026-12-05T09:00:00Z", alertMinutes: [10] },
    ]);
    icloud.icloudListEventsBetween.mockImplementation(async (_c: unknown, cal: string) =>
      cal === HOME
        ? [{ uid: "x", href, calendarUrl: HOME, title: "Dinner with Sam", start: "2026-12-04T20:00:00Z", end: "2026-12-04T21:00:00Z", allDay: false, alertMinutes: [15], recurring: false }]
        : []
    );

    const events = await listEventsForModel(user.id, 7, zone);

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ event_ref: result.event_ref, title: "Dinner with Sam", on: ["Google", "iCloud"] });
    expect(events[0].alerts).toBe("1 hour, 30 min and 15 min before; 09:00 on the day");
    expect(events[1]).toMatchObject({ event_ref: `google:${g.id}:other`, on: ["Google"], alerts: "10 min before" });
    // The work calendars have no role, so they aren't read; the main ones are.
    expect(icloud.icloudListEventsBetween.mock.calls.map((c) => c[1])).toEqual([HOME]);
    expect(i.id).toBeGreaterThan(0);
  });

  it("moves every copy, and re-places the 9am alert for the new day and time", async () => {
    const { user } = setup();
    const result = await createPlanEvent(user.id, zone, { title: "Dinner with Sam", times: dinner, role: "personal", origin: "chat" });
    const href = icloud.icloudPutEvent.mock.calls[0][1];
    const createdIcs = icloud.icloudPutEvent.mock.calls[0][2];
    icloud.icloudGetEvent.mockResolvedValue({ ics: createdIcs, etag: '"e1"' });

    const moved = await updateCalendarEvent(user.id, zone, String(result.event_ref), {
      times: { start: "2026-12-05T19:00:00", end: "2026-12-05T20:00:00", allDay: false, startTimeZone: zone, endTimeZone: zone },
    });

    expect(moved).toMatchObject({ saved_on: expect.arrayContaining(["Google", "iCloud"]) });
    const [, eventId, input] = google.googleUpdateEvent.mock.calls[0];
    expect(eventId).toBe("g-evt-1");
    expect(input).toMatchObject({ start: "2026-12-05T19:00:00", alertMinutes: [60, 30, 15, 600] });
    const [, putHref, ics, precondition] = icloud.icloudPutEvent.mock.calls[1];
    expect(putHref).toBe(href);
    expect(precondition).toEqual({ etag: '"e1"' });
    const [e] = parseIcs(ics, zone);
    expect(e.start).toBe("2026-12-05T19:00:00Z");
    expect(e.alertMinutes.sort((a, b) => a - b)).toEqual([15, 30, 60, 600]);
  });

  it("changes the alerts on every copy, and finds the plan from either copy's own ref", async () => {
    const { user, g } = setup();
    await createPlanEvent(user.id, zone, { title: "Dinner with Sam", times: dinner, role: "personal", origin: "chat" });
    icloud.icloudGetEvent.mockResolvedValue({ ics: icloud.icloudPutEvent.mock.calls[0][2], etag: '"e1"' });

    const result = await updateCalendarEvent(user.id, zone, `google:${g.id}:g-evt-1`, { alerts: [{ minutesBefore: 120 }] });

    expect(result.alerts).toBe("2 hours before");
    expect(google.googleUpdateEvent.mock.calls[0][2]).toMatchObject({ alertMinutes: [120] });
    expect(parseIcs(icloud.icloudPutEvent.mock.calls[1][2], zone)[0].alertMinutes).toEqual([120]);
  });

  it("deletes every copy", async () => {
    const { user } = setup();
    const result = await createPlanEvent(user.id, zone, { title: "Dinner with Sam", times: dinner, role: "personal", origin: "chat" });

    const deleted = await deleteCalendarEvent(user.id, String(result.event_ref));

    expect(deleted).toMatchObject({ ok: true, deleted_from: expect.arrayContaining(["Google", "iCloud"]) });
    expect(google.googleDeleteEvent).toHaveBeenCalledWith(expect.anything(), "g-evt-1", "primary");
    expect(icloud.icloudDeleteEvent).toHaveBeenCalledTimes(1);
    expect(await deleteCalendarEvent(user.id, String(result.event_ref))).toHaveProperty("error");
  });

  it("keeps the copies that worked when one calendar refuses, and says which", async () => {
    const { user } = setup();
    icloud.icloudPutEvent.mockRejectedValueOnce(new Error("iCloud down"));

    const result = await createPlanEvent(user.id, zone, { title: "Dinner with Sam", times: dinner, role: "personal", origin: "chat" });

    expect(result).toMatchObject({ saved_on: ["Google"], not_saved_on: ["iCloud"] });
  });
});

describe("personal and work calendars", () => {
  it("asks which calendar is for work until one is set, then uses only that", async () => {
    const { user, g } = setup();
    const before = await createPlanEvent(user.id, zone, { title: "Board meeting", times: dinner, role: "work", origin: "chat" });
    expect(before.error).toMatch(/no calendar is set as the user's work calendar/);
    expect(before.calendars).toEqual(expect.arrayContaining([expect.objectContaining({ calendar: "Work", role: "none" })]));

    expect(await setCalendarRoleByRef(user.id, `google:${g.id}:work@group.calendar.google.com`, "work")).toMatchObject({ ok: true, role: "work" });
    const after = await createPlanEvent(user.id, zone, { title: "Board meeting", times: dinner, role: "work", origin: "chat" });

    expect(after).toMatchObject({ saved_on: ["Google: Work"] });
    expect(google.googleCreateEvent.mock.calls[0][1]).toMatchObject({ calendarId: "work@group.calendar.google.com" });
    expect(icloud.icloudPutEvent).not.toHaveBeenCalled();
  });

  it("puts a plan in one service only when asked", async () => {
    const { user } = setup();
    const result = await createPlanEvent(user.id, zone, { title: "Haircut", times: dinner, role: "personal", only: "icloud", origin: "chat" });
    expect(result).toMatchObject({ saved_on: ["iCloud"] });
    expect(google.googleCreateEvent).not.toHaveBeenCalled();
  });

  it("leaves alerts to the calendar's default when the user turned default alerts off", async () => {
    const { user } = setup();
    setCalendarPrefs(user.id, { defaultAlerts: false });
    const result = await createPlanEvent(user.id, zone, { title: "Haircut", times: dinner, role: "personal", origin: "chat" });
    expect(result.alerts).toBe("the calendar's own default");
    expect(google.googleCreateEvent.mock.calls[0][1].alertMinutes).toBeUndefined();
    expect(parseIcs(icloud.icloudPutEvent.mock.calls[0][2], zone)[0].alertMinutes).toEqual([]);
  });
});

describe("events Marlo didn't create", () => {
  it("are edited where they are, keeping the rest of Apple's event", async () => {
    const { user, i } = setup();
    const href = `${HOME}apple-made.ics`;
    icloud.icloudGetEvent.mockResolvedValue({
      ics: buildIcs({ uid: "apple-made", title: "Yoga", start: "2026-12-06T09:00:00Z", end: "2026-12-06T10:00:00Z" }),
      etag: '"e9"',
    });

    const result = await updateCalendarEvent(user.id, zone, `icloud:${i.id}:/123/calendars/home/apple-made.ics`, { title: "Hot yoga" });

    expect(result).toMatchObject({ title: "Hot yoga", note: expect.stringContaining("only on one calendar") });
    expect(icloud.icloudPutEvent).toHaveBeenCalledWith(expect.anything(), href, expect.stringContaining("SUMMARY:Hot yoga"), { etag: '"e9"' });
    expect(google.googleUpdateEvent).not.toHaveBeenCalled();
  });
});

describe("preferences", () => {
  it("default to off for a non-admin and remember what's switched on", () => {
    const user = findOrCreateUserByEmail(`calprefs-${Date.now()}@example.com`);
    expect(getCalendarPrefs(user.id)).toEqual({ planning: false, reminders: false, morningSummary: false, emailOffers: false, defaultAlerts: false });
    setCalendarPrefs(user.id, { reminders: true });
    expect(getCalendarPrefs(user.id)).toMatchObject({ reminders: true, morningSummary: false });
  });
});

describe("the planning switch", () => {
  it("with planning off, adds to one calendar only and asks which when there's a choice", async () => {
    const { user, g } = setup();
    setCalendarPrefs(user.id, { planning: false });

    const ask = await createPlanEvent(user.id, zone, { title: "Dinner", times: dinner, role: "personal", origin: "chat" });
    expect(ask.error).toMatch(/more than one calendar/);
    expect(google.googleCreateEvent).not.toHaveBeenCalled();
    expect(icloud.icloudPutEvent).not.toHaveBeenCalled();

    const one = await createPlanEvent(user.id, zone, { title: "Dinner", times: dinner, role: "personal", accountId: g.id, origin: "chat" });
    expect(one).toMatchObject({ saved_on: ["Google"] });
    expect(icloud.icloudPutEvent).not.toHaveBeenCalled();
  });
});

describe("the change log and undo", () => {
  it("records every change with what it was before", async () => {
    const { user } = setup();
    const created = await createPlanEvent(user.id, zone, { title: "Dinner with Sam", times: dinner, role: "personal", origin: "chat" });
    icloud.icloudGetEvent.mockResolvedValue({ ics: icloud.icloudPutEvent.mock.calls[0][2], etag: '"e1"' });
    await updateCalendarEvent(user.id, zone, String(created.event_ref), { title: "Dinner with Sam & Alex" });

    const log = listCalendarChangesForModel(user.id, zone) as { changes: Array<Record<string, unknown>>; log_intact: boolean };
    expect(log.log_intact).toBe(true);
    expect(log.changes.map((c) => c.what)).toEqual([
      'Changed "Dinner with Sam" (now "Dinner with Sam & Alex"): renamed on Google and iCloud',
      'Added "Dinner with Sam" (Fri 4 Dec 2026, 20:00–21:00) to Google and iCloud',
    ]);
  });

  it("undoes an add by deleting it from both calendars, and won't undo twice", async () => {
    const { user } = setup();
    const created = await createPlanEvent(user.id, zone, { title: "Dinner with Sam", times: dinner, role: "personal", origin: "chat" });

    const undone = await undoCalendarChange(user.id, zone, Number(created.change_id));

    expect(undone).toMatchObject({ ok: true, deleted_from: expect.arrayContaining(["Google", "iCloud"]) });
    expect(google.googleDeleteEvent).toHaveBeenCalledTimes(1);
    expect(icloud.icloudDeleteEvent).toHaveBeenCalledTimes(1);
    expect(await undoCalendarChange(user.id, zone, Number(created.change_id))).toMatchObject({ error: expect.stringMatching(/already undone/) });
  });

  it("undoes a move by putting every copy back at the old time, alerts included", async () => {
    const { user } = setup();
    const created = await createPlanEvent(user.id, zone, { title: "Dinner with Sam", times: dinner, role: "personal", origin: "chat" });
    icloud.icloudGetEvent.mockResolvedValue({ ics: icloud.icloudPutEvent.mock.calls[0][2], etag: '"e1"' });
    const moved = await updateCalendarEvent(user.id, zone, String(created.event_ref), {
      times: { start: "2026-12-05T19:00:00", end: "2026-12-05T20:00:00", allDay: false, startTimeZone: zone, endTimeZone: zone },
    });

    const undone = await undoCalendarChange(user.id, zone, Number(moved.change_id));

    expect(undone).toMatchObject({ saved_as: "Fri 4 Dec 2026, 20:00–21:00 (Europe/London time)" });
    expect(google.googleUpdateEvent.mock.calls[1][2]).toMatchObject({ start: "2026-12-04T20:00:00", alertMinutes: [60, 30, 15, 660] });
  });

  it("undoes a delete by putting it back on the same calendars", async () => {
    const { user } = setup();
    const created = await createPlanEvent(user.id, zone, { title: "Dinner with Sam", times: dinner, role: "personal", origin: "chat" });
    const deleted = await deleteCalendarEvent(user.id, String(created.event_ref), {}, zone);
    google.googleCreateEvent.mockClear();
    icloud.icloudPutEvent.mockClear();

    const restored = await undoCalendarChange(user.id, zone, Number(deleted.change_id));

    expect(restored).toMatchObject({ saved_on: expect.arrayContaining(["Google", "iCloud"]), title: "Dinner with Sam" });
    expect(google.googleCreateEvent.mock.calls[0][1]).toMatchObject({ calendarId: "primary", alertMinutes: [60, 30, 15, 660] });
    expect(icloud.icloudPutEvent.mock.calls[0][1].startsWith(HOME)).toBe(true);
  });

  it("puts an iCloud event Marlo didn't create back to the exact file it was", async () => {
    const { user, i } = setup();
    const original = buildIcs({ uid: "apple-made", title: "Yoga", start: "2026-12-06T09:00:00Z", end: "2026-12-06T10:00:00Z" });
    icloud.icloudGetEvent.mockResolvedValue({ ics: original, etag: '"e9"' });
    const changed = await updateCalendarEvent(user.id, zone, `icloud:${i.id}:/123/calendars/home/apple-made.ics`, { title: "Hot yoga" });
    icloud.icloudPutEvent.mockClear();

    await undoCalendarChange(user.id, zone, Number(changed.change_id));

    expect(icloud.icloudPutEvent).toHaveBeenCalledWith(expect.anything(), `${HOME}apple-made.ics`, original, { etag: '"e9"' });
  });

  it("restores a deleted Google event Marlo didn't create, with its old details", async () => {
    const { user, g } = setup();
    google.googleGetEvent.mockResolvedValue({ title: "Gym", start: "2026-12-05T08:00:00Z", end: "2026-12-05T09:00:00Z", allDay: false, alertMinutes: null });
    const deleted = await deleteCalendarEvent(user.id, `google:${g.id}:gym-1`, {}, zone);
    expect(google.googleDeleteEvent).toHaveBeenCalledWith(expect.anything(), "gym-1", "primary");

    const restored = await undoCalendarChange(user.id, zone, Number(deleted.change_id));

    expect(restored).toMatchObject({ ok: true, restored: "Gym" });
    expect(google.googleCreateEvent.mock.calls[0][1]).toMatchObject({ title: "Gym", start: "2026-12-05T08:00:00Z", alertsUseDefault: true });
  });

  it("stops after too many changes in an hour, but still allows undo", async () => {
    const { user } = setup();
    let last: Record<string, unknown> = {};
    for (let k = 0; k < MAX_CHANGES_PER_HOUR; k++) {
      last = await createPlanEvent(user.id, zone, { title: `Event ${k}`, times: dinner, role: "personal", origin: "chat" });
    }
    const blocked = await createPlanEvent(user.id, zone, { title: "One too many", times: dinner, role: "personal", origin: "chat" });

    expect(blocked.error).toMatch(/^Paused/);
    expect(await undoCalendarChange(user.id, zone, Number(last.change_id))).toMatchObject({ ok: true });
  });
});
