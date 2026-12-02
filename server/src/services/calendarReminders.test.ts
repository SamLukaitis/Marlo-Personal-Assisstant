import { describe, it, expect } from "vitest";
import { DateTime } from "luxon";
import { computeCalendarReminders, composeDueReminders } from "./calendarReminders.js";
import type { CalendarEvent } from "../providers/types.js";

const zone = "Europe/London";
const at = (iso: string) => DateTime.fromISO(iso, { zone }).toMillis();
const on = { reminders: true, morningSummary: true };

function event(over: Partial<CalendarEvent>): CalendarEvent {
  return { id: "e", accountId: 1, accountEmail: "a", provider: "google", title: "Dinner with Sam", start: "2026-12-04T20:00:00Z", end: "2026-12-04T21:00:00Z", ...over };
}

describe("computeCalendarReminders", () => {
  it("reminds at each of the event's alerts and always 30 min before, with 9am folded into the morning summary", () => {
    const now = at("2026-12-04T06:00:00");
    const reminders = computeCalendarReminders([event({ alertMinutes: [660, 60, 30, 15], location: "Dishoom" })], on, zone, now);

    expect(reminders.map((r) => [DateTime.fromMillis(r.fireAt, { zone }).toFormat("HH:mm"), r.key.split(":")[0]])).toEqual([
      ["09:00", "morning"],
      ["19:00", "ev"],
      ["19:30", "ev"],
      ["19:45", "ev"],
    ]);
    expect(reminders[0].text).toBe("📅 *Today*\n• 20:00–21:00 Dinner with Sam (Dishoom)");
    expect(reminders[2].text).toBe("*Dinner with Sam* in 30 min, at 20:00 (Dishoom)");
    expect(reminders[1].text).toBe("*Dinner with Sam* in 1 hour, at 20:00 (Dishoom)");
  });

  it("adds the 30-minute reminder even when the event has no alerts of its own", () => {
    const reminders = computeCalendarReminders([event({ alertMinutes: [] })], { reminders: true, morningSummary: false }, zone, at("2026-12-04T06:00:00"));
    expect(reminders.map((r) => r.fireAt)).toEqual([at("2026-12-04T19:30:00")]);
  });

  it("keeps a separate 9am reminder when the morning summary is off", () => {
    const reminders = computeCalendarReminders([event({ alertMinutes: [660] })], { reminders: true, morningSummary: false }, zone, at("2026-12-04T06:00:00"));
    expect(reminders.map((r) => DateTime.fromMillis(r.fireAt, { zone }).toFormat("HH:mm"))).toEqual(["09:00", "19:30"]);
  });

  it("reminds once about an event that's on Google and iCloud separately (same title and time)", () => {
    const now = at("2026-12-04T06:00:00");
    const reminders = computeCalendarReminders(
      [event({ alertMinutes: [30] }), event({ provider: "icloud", id: "https://x/a.ics", alertMinutes: [30, 10] })],
      { reminders: true, morningSummary: false },
      zone,
      now
    );
    expect(reminders.map((r) => DateTime.fromMillis(r.fireAt, { zone }).toFormat("HH:mm"))).toEqual(["19:30", "19:50"]);
  });

  it("gives a moved event new reminders and drops the old ones", () => {
    const now = at("2026-12-04T06:00:00");
    const before = computeCalendarReminders([event({})], on, zone, now).map((r) => r.key);
    const after = computeCalendarReminders([event({ start: "2026-12-04T21:00:00Z", end: "2026-12-04T22:00:00Z" })], on, zone, now).map((r) => r.key);
    expect(after.filter((k) => k.startsWith("ev:")).some((k) => before.includes(k))).toBe(false);
  });

  it("leaves out reminders already in the past, and the summary once the morning is gone", () => {
    // 19:41: the 19:00 and 19:30 reminders are over 10 minutes late, and the morning has gone.
    expect(computeCalendarReminders([event({ alertMinutes: [60] })], on, zone, at("2026-12-04T19:41:00"))).toEqual([]);
    // 19:35: the 19:30 one is still worth sending — the event hasn't started.
    expect(computeCalendarReminders([event({ alertMinutes: [60] })], on, zone, at("2026-12-04T19:35:00")).map((r) => r.fireAt)).toEqual([
      at("2026-12-04T19:30:00"),
    ]);
  });

  it("lists all-day events first in the summary, and doesn't add a 30-minute reminder for them", () => {
    const now = at("2026-12-04T06:00:00");
    const reminders = computeCalendarReminders(
      [event({}), event({ title: "Mum's birthday", start: "2026-12-04", end: "2026-12-05", allDay: true, alertMinutes: [-540] })],
      on,
      zone,
      now
    );
    const morning = reminders.find((r) => r.key === "morning:2026-12-04");
    expect(morning?.text).toBe("📅 *Today*\n• All day: Mum's birthday\n• 20:00–21:00 Dinner with Sam");
    expect(reminders.filter((r) => r.text.includes("birthday") && r.key.startsWith("ev:"))).toEqual([]);
  });

  it("says 'tomorrow' for a day-before alert", () => {
    const reminders = computeCalendarReminders([event({ alertMinutes: [1440] })], { reminders: true, morningSummary: false }, zone, at("2026-12-03T06:00:00"));
    expect(reminders[0].text).toBe("*Dinner with Sam* tomorrow at 20:00");
  });

  it("sends nothing when both are switched off", () => {
    expect(computeCalendarReminders([event({ alertMinutes: [30] })], { reminders: false, morningSummary: false }, zone, at("2026-12-04T06:00:00"))).toEqual([]);
  });
});

describe("composeDueReminders", () => {
  it("puts everything due into one message, and skips reminders for events that already started", () => {
    const now = at("2026-12-04T19:31:00");
    const out = composeDueReminders(
      [
        { key: "ev:a", fireAt: at("2026-12-04T19:30:00"), eventStart: at("2026-12-04T20:00:00"), text: "*Dinner* in 30 min, at 20:00" },
        { key: "ev:b", fireAt: at("2026-12-04T19:30:00"), eventStart: at("2026-12-04T20:00:00"), text: "*Call Mum* in 30 min, at 20:00" },
        { key: "ev:c", fireAt: at("2026-12-04T18:00:00"), eventStart: at("2026-12-04T19:00:00"), text: "*Gym* in 1 hour, at 19:00" },
      ],
      now
    );
    expect(out.text).toBe("⏰ Coming up:\n• *Dinner* in 30 min, at 20:00\n• *Call Mum* in 30 min, at 20:00");
    expect(out.keys).toEqual(["ev:a", "ev:b"]);
    expect(out.stale).toEqual(["ev:c"]);
  });
});
