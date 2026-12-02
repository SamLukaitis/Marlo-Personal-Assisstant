// "Add this to your calendar?" for bookings, appointments and deadlines Marlo finds in the inbox.
//
// importantEmailAlerts.ts hands over each flagged email once it has read the full body. For a
// confirmed booking with a date, or a bill/official letter with a due date, Marlo queues one
// question with Add / Change / Skip buttons. Add runs create_calendar_event with exactly the
// details shown (no model call), so it lands on the same calendars, with the same alerts, as a
// plan made in chat. Change hands the conversation back to the model.
//
// One question per booking: keyed like the attention gate (reference, flight + date, merchant +
// date), so the confirmation and the "your booking is tomorrow" email don't both ask. Questions
// found during quiet hours (22:00–07:00) wait until the morning; they don't count toward the
// daily alert cap. If the calendar already has an event starting at exactly that time (Gmail
// often adds flights by itself), the question says so rather than Marlo deciding it's a duplicate.
import { DateTime, IANAZone } from "luxon";
import { listAccounts, createPendingAction, listPhoneNumbersForUser, type AttentionDetails } from "../db/store.js";
import { listIcloudAccounts, queueCalendarOffer, listDueCalendarOffers, markCalendarOfferSent } from "../db/calendarStore.js";
import { eventKeyFor, inQuietHours, nextAllowedTime } from "./attentionRules.js";
import { getCalendarPrefs } from "./calendarSync.js";
import { getUserTimezone } from "./userTimezone.js";
import { hubListEventsBetween } from "./hub.js";
import { sendProactiveMessageWithButtons } from "./outbound.js";
import { isWhatsAppConfigured } from "../providers/whatsapp.js";
import { describeEventTimeForUser } from "./calendarTime.js";
import { listCalendarTargets, targetsForRole, shortCalendarLabel } from "./calendarTargets.js";

const OFFER_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const OFFER_CATEGORIES_WITH_EVENT = new Set(["reservation_confirmed"]);
const OFFER_CATEGORIES_WITH_DEADLINE = new Set(["invoice_due", "government_mail"]);

// The create_calendar_event input the Add button runs, plus what's needed to word the question.
export interface CalendarProposal {
  input: Record<string, unknown>;
  title: string;
  emailSubject?: string;
}

function localClock(iso: string, zone: string): string | null {
  const d = DateTime.fromISO(iso, { setZone: true }).setZone(zone);
  return d.isValid ? d.toFormat("yyyy-MM-dd'T'HH:mm:ss") : null;
}

// Pure: the event to propose for one flagged email, or null when there's nothing to put on a
// calendar (no date, or it's already over).
export function proposalFromEmail(category: string, details: AttentionDetails, zone: string, now: number): CalendarProposal | null {
  const description = details.emailSubject ? `From your email: ${details.emailSubject}` : undefined;
  if (OFFER_CATEGORIES_WITH_EVENT.has(category) && details.eventStart) {
    const title = details.calendarTitle?.trim() || details.merchant?.trim() || details.emailSubject?.trim();
    if (!title) return null;
    const start = details.eventStart.trim();
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(start);
    const input: Record<string, unknown> = { title, origin: "email", ...(details.location ? { location: details.location } : {}), ...(description ? { description } : {}) };
    if (dateOnly) {
      const endDate = details.eventEnd?.trim().slice(0, 10);
      // A hotel: check-in to check-out, shown as the nights stayed (the last day is check-out day).
      input.start = start;
      if (endDate && endDate > start) input.end = endDate;
      if (DateTime.fromISO(endDate && endDate > start ? endDate : start, { zone }).endOf("day").toMillis() < now) return null;
    } else {
      const tz = details.eventTimezone && IANAZone.isValidZone(details.eventTimezone) ? details.eventTimezone : null;
      const hasOffset = /(Z|[+-]\d{2}:?\d{2})$/i.test(start);
      if (tz && hasOffset) {
        input.start = localClock(start, tz);
        input.start_timezone = tz;
      } else {
        input.start = start;
        if (tz) input.start_timezone = tz;
      }
      if (!input.start) return null;
      const end = details.eventEnd?.trim();
      if (end && !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
        input.end = end; // with its own offset — an exact instant, e.g. a flight's arrival abroad
      }
      const startMs = hasOffset ? DateTime.fromISO(start, { setZone: true }).toMillis() : DateTime.fromISO(start, { zone: tz ?? zone }).toMillis();
      if (!(startMs > now)) return null;
    }
    return { input, title, ...(details.emailSubject ? { emailSubject: details.emailSubject } : {}) };
  }
  if (OFFER_CATEGORIES_WITH_DEADLINE.has(category) && details.dueDate) {
    const due = details.dueDate.trim().slice(0, 10);
    if (DateTime.fromISO(due, { zone }).endOf("day").toMillis() < now) return null;
    const what = details.calendarTitle?.trim() || (details.merchant ? `Due: ${details.merchant}${details.amount ? ` (${details.amount})` : ""}` : details.emailSubject?.trim());
    if (!what) return null;
    return {
      input: { title: what, start: due, origin: "email", ...(description ? { description } : {}) },
      title: what,
      ...(details.emailSubject ? { emailSubject: details.emailSubject } : {}),
    };
  }
  return null;
}

function hasCalendar(ownerId: number): boolean {
  return listAccounts(ownerId).some((a) => !a.authBroken) || listIcloudAccounts(ownerId).some((a) => !a.authBroken);
}

// Called by importantEmailAlerts.ts for every flagged email after enrichment. Never throws.
export async function offerEmailEventForCalendar(ownerId: number, category: string, details: AttentionDetails, fallbackKey: string): Promise<void> {
  try {
    if (!getCalendarPrefs(ownerId).emailOffers || !hasCalendar(ownerId)) return;
    const zone = getUserTimezone(ownerId);
    if (!zone) return;
    const now = Date.now();
    const proposal = proposalFromEmail(category, details, zone, now);
    if (!proposal) return;
    const sendAfter = inQuietHours(now, zone) ? nextAllowedTime(now, zone, null) : now;
    if (!queueCalendarOffer(ownerId, `cal:${eventKeyFor(details, fallbackKey)}`, proposal, sendAfter)) return;
    if (sendAfter <= now) await sendDueCalendarOffers(ownerId);
  } catch (err) {
    console.error(`calendarOffers: couldn't offer a calendar event for user ${ownerId}`, err);
  }
}

// Pure: the question text. `clash` names an event already at that exact start time.
export function offerText(p: CalendarProposal, when: string, calendars: string[], clash: string | null): string {
  const where = typeof p.input.location === "string" ? `\n📍 ${p.input.location}` : "";
  const on = calendars.length ? ` to ${calendars.join(" and ")}` : "";
  const clashLine = clash ? `\n\nYou already have *${clash}* at that time, so it may be there already.` : "";
  const from = p.emailSubject ? `\nFrom: ${p.emailSubject}` : "";
  return `📅 Add this${on}?\n*${p.title}*, ${when}${where}${from}${clashLine}`;
}

async function existingAtSameStart(ownerId: number, input: Record<string, unknown>, zone: string): Promise<string | null> {
  const start = String(input.start ?? "");
  const hasOffset = /(Z|[+-]\d{2}:?\d{2})$/i.test(start);
  const at = /^\d{4}-\d{2}-\d{2}$/.test(start)
    ? null
    : hasOffset
      ? DateTime.fromISO(start, { setZone: true })
      : DateTime.fromISO(start, { zone: typeof input.start_timezone === "string" ? input.start_timezone : zone });
  if (!at?.isValid) return null;
  const ms = at.toMillis();
  const { events } = await hubListEventsBetween(ownerId, new Date(ms - 60_000), new Date(ms + 60_000)).catch(() => ({ events: [] }));
  const same = events.find((e) => !e.allDay && Math.abs(DateTime.fromISO(e.start, { setZone: true }).toMillis() - ms) < 60_000);
  return same?.title ?? null;
}

function whenText(input: Record<string, unknown>, zone: string): string {
  const start = String(input.start);
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    const end = typeof input.end === "string" ? DateTime.fromISO(input.end).plus({ days: 1 }).toISODate()! : DateTime.fromISO(start).plus({ days: 1 }).toISODate()!;
    return describeEventTimeForUser(start, end, true, zone);
  }
  const startZone = typeof input.start_timezone === "string" ? input.start_timezone : zone;
  const s = /(Z|[+-]\d{2}:?\d{2})$/i.test(start) ? DateTime.fromISO(start, { setZone: true }) : DateTime.fromISO(start, { zone: startZone });
  if (!s.isValid) return start;
  const local = s.setZone(startZone);
  return `${local.toFormat("ccc d LLL, HH:mm")}${startZone !== zone ? ` (${startZone} time)` : ""}`;
}

// Scheduler step, and straight after queueing outside quiet hours.
export async function sendDueCalendarOffers(ownerId: number, now = Date.now()): Promise<void> {
  if (!isWhatsAppConfigured()) return;
  const due = listDueCalendarOffers(ownerId, now);
  if (!due.length) return;
  const phone = listPhoneNumbersForUser(ownerId)[0]?.phone;
  const zone = getUserTimezone(ownerId);
  if (!phone || !zone) return;
  const { targets } = await listCalendarTargets(ownerId).catch(() => ({ targets: [] }));
  const calendars = targetsForRole(targets, "personal").map((t) => shortCalendarLabel(t, targets));
  for (const { eventKey, payload } of due) {
    const p = payload as CalendarProposal;
    // Marked first: a failed send is not retried, so one broken question can't repeat every tick.
    markCalendarOfferSent(ownerId, eventKey);
    try {
      const clash = await existingAtSameStart(ownerId, p.input, zone);
      const text = offerText(p, whenText(p.input, zone), calendars, clash);
      const actionId = createPendingAction(ownerId, "confirm", text, JSON.stringify({ tool: "create_calendar_event", input: p.input }), OFFER_TTL_MS);
      await sendProactiveMessageWithButtons(
        phone,
        text,
        [
          { id: `pa:${actionId}:yes`, title: "Add to calendar" },
          { id: `pa:${actionId}:edit`, title: "Change" },
          { id: `pa:${actionId}:no`, title: "Skip" },
        ],
        "alert",
        `[Offered to add this to the calendar: ${JSON.stringify(p.input)}. If they say yes in words, call create_calendar_event with these details; if they want changes, apply them.]`,
        `${text}\n\nReply "add it" or "skip".`
      );
    } catch (err) {
      console.error(`calendarOffers: couldn't send a calendar question to user ${ownerId}`, err);
    }
  }
}
