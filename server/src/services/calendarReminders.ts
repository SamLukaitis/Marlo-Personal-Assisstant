// Marlo's WhatsApp reminders for calendar events, kept consistent with the events themselves:
// - before each timed event, at every one of the event's own alert times (read back from Google /
//   iCloud / Outlook), and always 30 minutes before;
// - at 09:00 each morning, one message listing the day's events (this also stands in for every
//   "9am on the day" alert, so those don't arrive twice).
//
// How it stays right when events move: every scheduler tick (5 min) the reminders for the next 8
// days are recomputed from the calendars and replace the queue. A moved event gets new reminders
// and its old ones vanish; a deleted one simply has none. Each reminder's key is title + start +
// fire time, so the same event on Google and iCloud reminds once, and the sent ledger stops a
// reminder going twice. The 15-second reminder loop (reminderScheduler.ts) sends what's due.
//
// These are reminders the user asked for, like set_reminder's, so they don't go through the
// attention gate's daily cap or quiet hours.
import { DateTime } from "luxon";
import { listPhoneNumbersForUser } from "../db/store.js";
import {
  replaceReminderQueue,
  listDueCalendarReminders,
  markCalendarRemindersSent,
  listOwnersWithQueuedReminders,
  type QueuedReminder,
} from "../db/calendarStore.js";
import type { CalendarEvent } from "../providers/types.js";
import { hubListEventsBetween } from "./hub.js";
import { getCalendarPrefs, type CalendarPrefs } from "./calendarSync.js";
import { getUserTimezone } from "./userTimezone.js";
import { sendToAllNumbers } from "./proactiveDelivery.js";
import { isWhatsAppConfigured } from "../providers/whatsapp.js";
import { describeMinutes } from "./eventAlerts.js";

export const MORNING_HOUR = 9;
export const ALWAYS_MINUTES_BEFORE = 30;
const LOOKAHEAD_MS = 8 * 24 * 60 * 60 * 1000;
const MAX_MINUTES_BEFORE = 7 * 24 * 60;
// After a restart or a slow tick, a reminder up to this late is still worth sending (the event
// hasn't started yet — checked separately); the morning summary is worth it until noon.
const RECOMPUTE_GRACE_MS = 10 * 60 * 1000;
const MORNING_STALE_AFTER_MS = 3 * 60 * 60 * 1000;

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}

interface Placed {
  e: CalendarEvent;
  startMs: number;
  endMs: number;
  allDay: boolean;
  localDate: string;
}

function place(e: CalendarEvent, zone: string): Placed | null {
  const allDay = !!e.allDay || /^\d{4}-\d{2}-\d{2}$/.test(e.start);
  const start = allDay ? DateTime.fromISO(e.start, { zone }).startOf("day") : DateTime.fromISO(e.start, { setZone: true }).setZone(zone);
  const end = allDay ? DateTime.fromISO(e.end || e.start, { zone }).startOf("day") : DateTime.fromISO(e.end || e.start, { setZone: true }).setZone(zone);
  if (!start.isValid) return null;
  return { e, startMs: start.toMillis(), endMs: end.isValid ? end.toMillis() : start.toMillis(), allDay, localDate: start.toISODate()! };
}

function clock(ms: number, zone: string): string {
  return DateTime.fromMillis(ms, { zone }).toFormat("HH:mm");
}

function lead(p: Placed, fireMs: number, zone: string): string {
  const title = `*${p.e.title}*`;
  const where = p.e.location ? ` (${p.e.location})` : "";
  if (p.allDay) {
    const days = Math.round(DateTime.fromMillis(p.startMs, { zone }).diff(DateTime.fromMillis(fireMs, { zone }).startOf("day"), "days").days);
    const when = days <= 0 ? "today" : days === 1 ? "tomorrow" : DateTime.fromMillis(p.startMs, { zone }).toFormat("cccc d LLL");
    return `${title} ${when}${where}`;
  }
  const minutes = Math.round((p.startMs - fireMs) / 60_000);
  const sameDay = DateTime.fromMillis(p.startMs, { zone }).hasSame(DateTime.fromMillis(fireMs, { zone }), "day");
  if (minutes <= 0) return `${title} now${where}`;
  if (minutes < 12 * 60 && sameDay) return `${title} in ${describeMinutes(minutes)}, at ${clock(p.startMs, zone)}${where}`;
  const isTomorrow = DateTime.fromMillis(p.startMs, { zone }).hasSame(DateTime.fromMillis(fireMs, { zone }).plus({ days: 1 }), "day");
  const day = isTomorrow ? "tomorrow" : DateTime.fromMillis(p.startMs, { zone }).toFormat("cccc d LLL");
  return `${title} ${day} at ${clock(p.startMs, zone)}${where}`;
}

function isMorningSlot(fireMs: number, localDate: string, zone: string): boolean {
  const at = DateTime.fromMillis(fireMs, { zone });
  return at.toISODate() === localDate && at.hour === MORNING_HOUR && at.minute === 0;
}

// Pure: the reminders that should exist right now for these events.
export function computeCalendarReminders(
  events: CalendarEvent[],
  prefs: Pick<CalendarPrefs, "reminders" | "morningSummary">,
  zone: string,
  now: number
): QueuedReminder[] {
  const placed = events.map((e) => place(e, zone)).filter((p): p is Placed => !!p);
  const out = new Map<string, QueuedReminder>();

  if (prefs.reminders) {
    for (const p of placed) {
      const offsets = new Set((p.e.alertMinutes ?? []).filter((m) => m <= MAX_MINUTES_BEFORE && (p.allDay || m > 0)));
      if (!p.allDay) offsets.add(ALWAYS_MINUTES_BEFORE);
      for (const m of offsets) {
        const fireMs = p.startMs - m * 60_000;
        if (fireMs < now - RECOMPUTE_GRACE_MS) continue;
        if (!p.allDay && fireMs >= p.startMs) continue;
        if (prefs.morningSummary && isMorningSlot(fireMs, p.localDate, zone)) continue;
        const key = `ev:${slug(p.e.title)}:${p.startMs}:${fireMs}`;
        out.set(key, { key, fireAt: fireMs, eventStart: p.allDay ? p.endMs : p.startMs, text: lead(p, fireMs, zone) });
      }
    }
  }

  if (prefs.morningSummary) {
    // Today and the next days in the window, each with its own 09:00 summary.
    const byDay = new Map<string, Placed[]>();
    for (const p of placed) {
      const firstDay = DateTime.fromMillis(p.startMs, { zone }).startOf("day");
      const lastMs = p.allDay ? p.endMs - 1 : p.startMs;
      for (let d = firstDay; d.toMillis() <= lastMs; d = d.plus({ days: 1 })) {
        const list = byDay.get(d.toISODate()!) ?? [];
        list.push(p);
        byDay.set(d.toISODate()!, list);
        if (!p.allDay) break;
      }
    }
    for (const [date, list] of byDay) {
      const fireMs = DateTime.fromISO(date, { zone }).set({ hour: MORNING_HOUR }).toMillis();
      if (fireMs < now - MORNING_STALE_AFTER_MS) continue;
      // An event already over by 09:00 isn't worth listing.
      const shown = list.filter((p) => p.allDay || p.endMs > fireMs).sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.startMs - b.startMs);
      if (!shown.length) continue;
      const lines = shown.map((p) => {
        const where = p.e.location ? ` (${p.e.location})` : "";
        if (p.allDay) return `• All day: ${p.e.title}${where}`;
        const sameDayEnd = DateTime.fromMillis(p.endMs, { zone }).toISODate() === date && p.endMs > p.startMs;
        return `• ${clock(p.startMs, zone)}${sameDayEnd ? `–${clock(p.endMs, zone)}` : ""} ${p.e.title}${where}`;
      });
      const key = `morning:${date}`;
      out.set(key, { key, fireAt: fireMs, eventStart: fireMs + MORNING_STALE_AFTER_MS, text: `📅 *Today*\n${lines.join("\n")}` });
    }
  }

  return [...out.values()].sort((a, b) => a.fireAt - b.fireAt);
}

// Scheduler step (every 5 minutes). Skips users who have neither reminders nor the summary on.
export async function refreshCalendarReminders(ownerId: number, now = Date.now()): Promise<void> {
  const prefs = getCalendarPrefs(ownerId);
  if (!prefs.reminders && !prefs.morningSummary) {
    replaceReminderQueue(ownerId, []);
    return;
  }
  const zone = getUserTimezone(ownerId);
  if (!zone) return; // without a timezone "9am" and "in 30 min, at 20:00" can't be placed
  const { events, complete } = await hubListEventsBetween(ownerId, new Date(now - RECOMPUTE_GRACE_MS), new Date(now + LOOKAHEAD_MS));
  // A calendar that couldn't be read mustn't wipe its reminders — keep the old queue this time.
  if (!complete && events.length === 0) return;
  replaceReminderQueue(ownerId, computeCalendarReminders(events, prefs, zone, now));
}

// Pure: what one owner's due reminders look like as a single message, and which keys to skip as
// too late to be worth sending.
export function composeDueReminders(due: QueuedReminder[], now: number): { text: string | null; keys: string[]; stale: string[] } {
  const fresh = due.filter((r) => r.eventStart > now);
  const stale = due.filter((r) => r.eventStart <= now).map((r) => r.key);
  if (!fresh.length) return { text: null, keys: [], stale };
  const morning = fresh.filter((r) => r.key.startsWith("morning:"));
  const before = fresh.filter((r) => !r.key.startsWith("morning:"));
  const parts: string[] = morning.map((r) => r.text);
  if (before.length === 1) parts.push(`⏰ ${before[0].text}`);
  else if (before.length > 1) parts.push(`⏰ Coming up:\n${before.map((r) => `• ${r.text}`).join("\n")}`);
  return { text: parts.join("\n\n"), keys: fresh.map((r) => r.key), stale };
}

export async function sendDueCalendarReminders(ownerId: number, now = Date.now()): Promise<void> {
  const due = listDueCalendarReminders(ownerId, now);
  if (!due.length) return;
  const { text, keys, stale } = composeDueReminders(due, now);
  if (stale.length) markCalendarRemindersSent(ownerId, stale);
  if (!text) return;
  const numbers = listPhoneNumbersForUser(ownerId).map((r) => r.phone);
  if (!numbers.length || !isWhatsAppConfigured()) {
    markCalendarRemindersSent(ownerId, keys);
    return;
  }
  const itemKey = `calendar-reminder:${keys.join("|")}`.slice(0, 500);
  const ok = await sendToAllNumbers(ownerId, itemKey, numbers, text, "alert", "calendarReminders");
  // A failed send stays due and is retried on the next 15-second tick.
  if (ok) markCalendarRemindersSent(ownerId, keys);
}

// Called from reminderScheduler.ts's 15-second loop: one indexed query finds who has anything due.
export async function sendAllDueCalendarReminders(now = Date.now()): Promise<void> {
  for (const ownerId of listOwnersWithQueuedReminders(now)) {
    await sendDueCalendarReminders(ownerId, now).catch((err) =>
      console.error(`calendarReminders: send failed for user ${ownerId}`, err)
    );
  }
}
