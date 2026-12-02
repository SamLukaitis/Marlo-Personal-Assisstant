// Calendar event alerts ("notifications") in one shape that every calendar understands, so an
// event Marlo keeps on Google and iCloud gets the same alerts on both, and Marlo's own WhatsApp
// reminders fire at the same moments (calendarReminders.ts).
//
// Two kinds of alert, matching what people actually say:
// - { minutesBefore: 30 }               "30 minutes before"
// - { dayOffset: 0, time: "09:00" }     "9am on the day" (dayOffset -1 = the day before)
//
// Pure — no I/O. Each provider's limits are applied here, not guessed at in the provider code:
// - Google: up to 5 popup reminders, each 0..40320 minutes before the start. For an all-day event
//   the start is midnight, so "9am on the day" (after the start) can't be expressed there.
// - Outlook: one reminder only, so it gets the earliest one.
// - iCloud (CalDAV): any number of VALARMs, relative or at an exact time.
import { DateTime } from "luxon";

export type EventAlert = { minutesBefore: number } | { dayOffset: number; time: string };

// What the user asked for on 2026-12-02: every new event reminds 1 hour, 30 minutes and 15
// minutes before, and at 9am that morning.
export const DEFAULT_ALERTS: EventAlert[] = [
  { minutesBefore: 60 },
  { minutesBefore: 30 },
  { minutesBefore: 15 },
  { dayOffset: 0, time: "09:00" },
];

const MAX_MINUTES_BEFORE = 4 * 7 * 24 * 60; // Google's limit: 4 weeks
const GOOGLE_MAX_OVERRIDES = 5;
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;

// Where the event starts, enough to place alerts: an exact instant for a timed event, a local date
// for an all-day one (its alerts are relative to midnight in the user's zone).
export type AlertAnchor = { allDay: false; startMs: number } | { allDay: true; date: string };

// Validates what the model passed. Returns the alerts, or an error string to hand back to it.
export function parseAlertsInput(raw: unknown): EventAlert[] | { error: string } {
  if (!Array.isArray(raw)) return { error: "alerts must be a list." };
  const out: EventAlert[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return { error: "each alert must be an object." };
    const a = item as Record<string, unknown>;
    if (typeof a.minutes_before === "number") {
      const m = Math.round(a.minutes_before);
      if (m < 0 || m > MAX_MINUTES_BEFORE) return { error: `minutes_before must be between 0 and ${MAX_MINUTES_BEFORE}.` };
      out.push({ minutesBefore: m });
    } else if (typeof a.time === "string") {
      const match = a.time.trim().match(TIME);
      if (!match) return { error: `alert time "${a.time}" must be HH:MM, 24-hour.` };
      const dayOffset = typeof a.day_offset === "number" ? Math.round(a.day_offset) : 0;
      if (dayOffset > 0 || dayOffset < -28) return { error: "day_offset must be 0 (the day of the event) or negative (days before)." };
      out.push({ dayOffset, time: `${match[1].padStart(2, "0")}:${match[2]}` });
    } else {
      return { error: "each alert needs minutes_before, or time (HH:MM) with an optional day_offset." };
    }
  }
  return dedupeAlerts(out);
}

function alertKey(a: EventAlert): string {
  return "minutesBefore" in a ? `m${a.minutesBefore}` : `t${a.dayOffset}@${a.time}`;
}

export function dedupeAlerts(alerts: EventAlert[]): EventAlert[] {
  const seen = new Set<string>();
  return alerts.filter((a) => {
    const key = alertKey(a);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function anchorStart(anchor: AlertAnchor, zone: string): DateTime {
  return anchor.allDay
    ? DateTime.fromISO(anchor.date, { zone }).startOf("day")
    : DateTime.fromMillis(anchor.startMs, { zone });
}

// The exact moment one alert goes off.
export function alertInstant(alert: EventAlert, anchor: AlertAnchor, zone: string): number {
  const start = anchorStart(anchor, zone);
  if ("minutesBefore" in alert) return start.minus({ minutes: alert.minutesBefore }).toMillis();
  const [h, m] = alert.time.split(":").map(Number);
  return start.startOf("day").plus({ days: alert.dayOffset }).set({ hour: h, minute: m, second: 0, millisecond: 0 }).toMillis();
}

// Minutes before the start that this alert fires — negative when it fires after the start (only
// possible for an all-day event, e.g. 9am on the day is 540 minutes after midnight).
export function minutesBeforeStart(alert: EventAlert, anchor: AlertAnchor, zone: string): number {
  const startMs = anchorStart(anchor, zone).toMillis();
  return Math.round((startMs - alertInstant(alert, anchor, zone)) / 60_000);
}

// A timed event's alert that would fire at or after it starts is pointless (9am alert on a 7am
// breakfast) — dropped. All-day alerts may fire after midnight; that's the point of them.
function usable(alert: EventAlert, anchor: AlertAnchor, zone: string): boolean {
  const before = minutesBeforeStart(alert, anchor, zone);
  if (before > MAX_MINUTES_BEFORE) return false;
  return anchor.allDay ? true : before >= 0;
}

export function googleReminders(
  alerts: EventAlert[],
  anchor: AlertAnchor,
  zone: string
): { useDefault: false; overrides: { method: "popup"; minutes: number }[] } {
  const minutes = [
    ...new Set(
      alerts
        .filter((a) => usable(a, anchor, zone))
        .map((a) => minutesBeforeStart(a, anchor, zone))
        .filter((m) => m >= 0)
    ),
  ]
    .sort((a, b) => b - a)
    .slice(0, GOOGLE_MAX_OVERRIDES);
  return { useDefault: false, overrides: minutes.map((m) => ({ method: "popup" as const, minutes: m })) };
}

export function microsoftReminder(
  alerts: EventAlert[],
  anchor: AlertAnchor,
  zone: string
): { isReminderOn: boolean; reminderMinutesBeforeStart?: number } {
  const minutes = alerts
    .filter((a) => usable(a, anchor, zone))
    .map((a) => minutesBeforeStart(a, anchor, zone))
    .filter((m) => m >= 0);
  if (!minutes.length) return { isReminderOn: false };
  return { isReminderOn: true, reminderMinutesBeforeStart: Math.max(...minutes) };
}

function isoDuration(minutes: number): string {
  const sign = minutes < 0 ? "-" : "";
  let rest = Math.abs(minutes);
  const days = Math.floor(rest / 1440);
  rest -= days * 1440;
  const hours = Math.floor(rest / 60);
  const mins = rest - hours * 60;
  const time = hours || mins ? `T${hours ? `${hours}H` : ""}${mins ? `${mins}M` : ""}` : days ? "" : "T0M";
  return `${sign}P${days ? `${days}D` : ""}${time}`;
}

// VALARM TRIGGER values. Relative to the start, which for an all-day event is midnight local time
// (so "9am on the day" is PT9H). A timed event's clock-time alert is written as an exact instant.
export function icalTriggers(alerts: EventAlert[], anchor: AlertAnchor, zone: string): string[] {
  return alerts
    .filter((a) => usable(a, anchor, zone))
    .map((a) => {
      if ("minutesBefore" in a || anchor.allDay) {
        return `TRIGGER:${isoDuration(-minutesBeforeStart(a, anchor, zone))}`;
      }
      const at = DateTime.fromMillis(alertInstant(a, anchor, zone), { zone: "utc" }).toFormat("yyyyLLdd'T'HHmmss'Z'");
      return `TRIGGER;VALUE=DATE-TIME:${at}`;
    });
}

// Reads a VALARM TRIGGER back into minutes before the start. null when it can't be read.
export function parseIcalTrigger(line: string, startMs: number): number | null {
  const colon = line.indexOf(":");
  if (colon < 0) return null;
  const params = line.slice(0, colon).toUpperCase();
  const value = line.slice(colon + 1).trim();
  if (params.includes("VALUE=DATE-TIME")) {
    const at = DateTime.fromFormat(value.replace(/Z$/, ""), "yyyyLLdd'T'HHmmss", { zone: "utc" });
    return at.isValid ? Math.round((startMs - at.toMillis()) / 60_000) : null;
  }
  if (params.includes("RELATED=END")) return null; // rare; not something Marlo writes
  const match = value.match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!match) return null;
  const [, sign, w, d, h, m] = match;
  const total = (+(w ?? 0)) * 10080 + (+(d ?? 0)) * 1440 + (+(h ?? 0)) * 60 + (+(m ?? 0));
  return sign === "-" ? total : -total;
}

// One readable line for the model and for confirmations: "1 hour, 30 min and 15 min before; 09:00 on the day".
export function describeAlerts(alerts: EventAlert[]): string {
  if (!alerts.length) return "no alerts";
  const rel = alerts
    .filter((a): a is { minutesBefore: number } => "minutesBefore" in a)
    .sort((a, b) => b.minutesBefore - a.minutesBefore)
    .map((a) => describeMinutes(a.minutesBefore));
  const abs = alerts
    .filter((a): a is { dayOffset: number; time: string } => "time" in a)
    .map((a) =>
      a.dayOffset === 0 ? `${a.time} on the day` : a.dayOffset === -1 ? `${a.time} the day before` : `${a.time} ${-a.dayOffset} days before`
    );
  const parts = [];
  if (rel.length) parts.push(`${joinList(rel)} before`);
  return [...parts, ...abs].join("; ");
}

export function describeMinutes(m: number): string {
  if (m === 0) return "at the start";
  if (m % 1440 === 0) return m === 1440 ? "1 day" : `${m / 1440} days`;
  if (m % 60 === 0) return m === 60 ? "1 hour" : `${m / 60} hours`;
  if (m > 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${m} min`;
}

function joinList(items: string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

// Turns stored alerts (as minutes-before read back from a calendar) into the tool's input shape.
export function alertsFromMinutes(minutes: number[]): EventAlert[] {
  return dedupeAlerts(minutes.map((m) => ({ minutesBefore: m })));
}
