import { describe, it, expect } from "vitest";
import { DateTime } from "luxon";
import {
  DEFAULT_ALERTS,
  parseAlertsInput,
  googleReminders,
  microsoftReminder,
  icalTriggers,
  parseIcalTrigger,
  minutesBeforeStart,
  alertInstant,
  describeAlerts,
  type AlertAnchor,
} from "./eventAlerts.js";

const zone = "Europe/London";
const at = (iso: string) => DateTime.fromISO(iso, { zone }).toMillis();

describe("the default alerts the user asked for", () => {
  it("are 1 hour, 30 min and 15 min before, and 9am on the day", () => {
    expect(describeAlerts(DEFAULT_ALERTS)).toBe("1 hour, 30 min and 15 min before; 09:00 on the day");
  });

  it("place 9am on the day as minutes before an evening event", () => {
    const anchor: AlertAnchor = { allDay: false, startMs: at("2026-12-04T20:00:00") };
    expect(googleReminders(DEFAULT_ALERTS, anchor, zone).overrides.map((o) => o.minutes)).toEqual([660, 60, 30, 15]);
  });

  it("drop the 9am alert for an event that starts before 9am", () => {
    const anchor: AlertAnchor = { allDay: false, startMs: at("2026-12-04T07:30:00") };
    expect(googleReminders(DEFAULT_ALERTS, anchor, zone).overrides.map((o) => o.minutes)).toEqual([60, 30, 15]);
  });

  it("mean 9am local time on either side of a clock change", () => {
    // UK clocks go back at 02:00 on 25 Oct 2026: 9am is 08:00Z the day before and 09:00Z that day.
    const nineAm = { dayOffset: 0, time: "09:00" };
    expect(alertInstant(nineAm, { allDay: false, startMs: at("2026-10-24T20:00:00") }, zone)).toBe(Date.parse("2026-10-24T08:00:00Z"));
    expect(alertInstant(nineAm, { allDay: false, startMs: at("2026-10-25T20:00:00") }, zone)).toBe(Date.parse("2026-10-25T09:00:00Z"));
    // A "day before at 6pm" alert for an event just after the change spans the extra hour.
    expect(minutesBeforeStart({ dayOffset: -1, time: "18:00" }, { allDay: false, startMs: at("2026-10-25T09:00:00") }, zone)).toBe(16 * 60);
  });
});

describe("parseAlertsInput", () => {
  it("reads minutes and clock times, and drops duplicates", () => {
    expect(parseAlertsInput([{ minutes_before: 30 }, { time: "9:00" }, { minutes_before: 30 }, { time: "18:00", day_offset: -1 }])).toEqual([
      { minutesBefore: 30 },
      { dayOffset: 0, time: "09:00" },
      { dayOffset: -1, time: "18:00" },
    ]);
  });

  it("accepts an empty list (alerts off) and refuses nonsense", () => {
    expect(parseAlertsInput([])).toEqual([]);
    expect(parseAlertsInput([{ time: "25:00" }])).toHaveProperty("error");
    expect(parseAlertsInput([{ minutes_before: -5 }])).toHaveProperty("error");
    expect(parseAlertsInput([{ time: "09:00", day_offset: 2 }])).toHaveProperty("error");
    expect(parseAlertsInput("30")).toHaveProperty("error");
  });
});

describe("provider limits", () => {
  it("gives Outlook its one reminder: the earliest", () => {
    const anchor: AlertAnchor = { allDay: false, startMs: at("2026-12-04T20:00:00") };
    expect(microsoftReminder(DEFAULT_ALERTS, anchor, zone)).toEqual({ isReminderOn: true, reminderMinutesBeforeStart: 660 });
    expect(microsoftReminder([], anchor, zone)).toEqual({ isReminderOn: false });
  });

  it("keeps at most 5 Google reminders", () => {
    const anchor: AlertAnchor = { allDay: false, startMs: at("2026-12-04T20:00:00") };
    const many = [5, 10, 15, 20, 25, 30, 35].map((m) => ({ minutesBefore: m }));
    expect(googleReminders(many, anchor, zone).overrides).toHaveLength(5);
  });

  it("can't give Google an on-the-day alert for an all-day event, but iCloud can", () => {
    const anchor: AlertAnchor = { allDay: true, date: "2026-12-19" };
    expect(googleReminders([{ dayOffset: 0, time: "09:00" }], anchor, zone).overrides).toEqual([]);
    expect(icalTriggers([{ dayOffset: 0, time: "09:00" }, { dayOffset: -1, time: "18:00" }], anchor, zone)).toEqual([
      "TRIGGER:PT9H",
      "TRIGGER:-PT6H",
    ]);
  });
});

describe("iCloud alarm triggers", () => {
  it("writes relative alerts as durations and clock times as exact instants", () => {
    const anchor: AlertAnchor = { allDay: false, startMs: at("2026-12-04T20:00:00") };
    expect(icalTriggers(DEFAULT_ALERTS, anchor, zone)).toEqual([
      "TRIGGER:-PT1H",
      "TRIGGER:-PT30M",
      "TRIGGER:-PT15M",
      "TRIGGER;VALUE=DATE-TIME:20261204T090000Z",
    ]);
  });

  it("reads triggers back as minutes before the start", () => {
    const start = at("2026-12-04T20:00:00");
    expect(parseIcalTrigger("TRIGGER:-PT30M", start)).toBe(30);
    expect(parseIcalTrigger("TRIGGER;VALUE=DURATION:-P1D", start)).toBe(1440);
    expect(parseIcalTrigger("TRIGGER:-PT1H30M", start)).toBe(90);
    expect(parseIcalTrigger("TRIGGER:PT9H", start)).toBe(-540);
    expect(parseIcalTrigger("TRIGGER;VALUE=DATE-TIME:20261204T090000Z", start)).toBe(660);
    expect(parseIcalTrigger("TRIGGER;RELATED=END:-PT5M", start)).toBeNull();
  });
});
