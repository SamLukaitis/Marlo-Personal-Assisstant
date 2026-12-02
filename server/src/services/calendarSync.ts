// One plan, every calendar. When the user tells Marlo about a plan, it's added to each of their
// calendars with the asked-for role (personal by default) — Google and iCloud both — and recorded
// as a "plan" with one copy per calendar. Moving it, renaming it, changing its alerts or deleting
// it then changes every copy, so the calendars never drift apart.
//
// Events Marlo didn't create (made on the phone, or invitations) are edited where they are; they
// aren't copied to other calendars. Nothing here guesses that two events are "the same" from their
// titles (see [[feedback_avoid_fuzzy_heuristics_prefer_simplicity]]): a copy is linked only because
// Marlo created it.
//
// Alerts: every new event gets the user's alerts (DEFAULT_ALERTS unless they turned that off or
// asked for others). A clock-time alert ("9am on the day") is re-placed whenever the event moves.
import { DateTime } from "luxon";
import { getAccount, getSetting, setSetting, isAdmin } from "../db/store.js";
import {
  addPlanCopy,
  createPlan,
  findPlanCopyByEvent,
  getIcloudAccount,
  getPlan,
  listPlanCopies,
  markPlanDeleted,
  removePlanCopy,
  setCalendarRole as storeCalendarRole,
  updatePlan,
  type CalendarRole,
  type CalendarSource,
  type PlanCopyRow,
  type PlanRow,
} from "../db/calendarStore.js";
import {
  icloudDeleteEvent,
  icloudGetEvent,
  icloudPutEvent,
  newEventHref,
  IcloudRequestError,
} from "../providers/icloudCalendar.js";
import type { CalendarEvent, EventInput, EventSnapshot } from "../providers/types.js";
import { buildIcs, updateVEvent, parseIcs } from "./ics.js";
import {
  DEFAULT_ALERTS,
  describeAlerts,
  icalTriggers,
  minutesBeforeStart,
  alertsFromMinutes,
  type AlertAnchor,
  type EventAlert,
} from "./eventAlerts.js";
import {
  calendarRef,
  icloudCreds,
  invalidateCalendarTargets,
  listCalendarTargets,
  parseCalendarRef,
  shortCalendarLabel,
  sourceLabel,
  targetsForRole,
  describeTargetsForModel,
  type CalendarTarget,
} from "./calendarTargets.js";
import {
  hubListEvents,
  hubCreateEvent,
  hubUpdateEvent,
  hubDeleteEvent,
  hubGetEventSnapshot,
  describeProviderError,
} from "./hub.js";
import {
  appendCalendarLog,
  countCalendarChangesSince,
  findUndoOf,
  getCalendarLogEntry,
  listCalendarLog,
  verifyCalendarLog,
  type LogEntry,
} from "../db/calendarLog.js";
import { describeEventTimeForUser } from "./calendarTime.js";

// ---- preferences -----------------------------------------------------------------------------

export interface CalendarPrefs {
  // The master switch for the new planning behaviour: adding plans from chat without being asked,
  // and putting each plan on every personal calendar (Google AND iCloud) kept in sync. Off = Marlo
  // adds an event only when asked, to one calendar, as before.
  planning: boolean;
  reminders: boolean; // WhatsApp reminders before events (their alerts, plus always 30 min before)
  morningSummary: boolean; // 09:00 WhatsApp list of today's events
  emailOffers: boolean; // "Add this booking to your calendar?" from the inbox
  defaultAlerts: boolean; // new events get DEFAULT_ALERTS
}

const PREFS_KEY = "calendar_prefs";

// Everything is on for admins by default and off for everyone else until they ask: this is new
// behaviour (several WhatsApp messages per event, events added without asking), so testers
// shouldn't get it unannounced. Every part reads this one function.
export function getCalendarPrefs(ownerId: number): CalendarPrefs {
  const on = isAdmin(ownerId);
  const defaults: CalendarPrefs = { planning: on, reminders: on, morningSummary: on, emailOffers: on, defaultAlerts: on };
  const raw = getSetting(ownerId, PREFS_KEY);
  if (!raw) return defaults;
  try {
    return { ...defaults, ...(JSON.parse(raw) as Partial<CalendarPrefs>) };
  } catch {
    return defaults;
  }
}

// Stores only what the user actually changed, so the rest keeps following the admin default.
export function setCalendarPrefs(ownerId: number, patch: Partial<CalendarPrefs>): CalendarPrefs {
  let stored: Partial<CalendarPrefs> = {};
  try {
    stored = JSON.parse(getSetting(ownerId, PREFS_KEY) ?? "{}") as Partial<CalendarPrefs>;
  } catch {
    stored = {};
  }
  setSetting(ownerId, PREFS_KEY, JSON.stringify({ ...stored, ...patch }));
  return getCalendarPrefs(ownerId);
}

// ---- refs ------------------------------------------------------------------------------------
//
// The model refers to an event by a ref: "plan:12" for one Marlo keeps on several calendars, or
// "<source>:<accountId>:<eventId>" (+ ":<calendarId>" for a Google calendar other than the main
// one) for a single event. iCloud event ids are their URL path.

export function eventRef(e: CalendarEvent): string {
  if (e.planId !== undefined) return `plan:${e.planId}`;
  if (e.provider === "icloud") return `icloud:${e.accountId}:${new URL(e.id).pathname}`;
  const cal = e.calendarId && e.calendarId !== "primary" ? `:${e.calendarId}` : "";
  return `${e.provider}:${e.accountId}:${e.id}${cal}`;
}

type SingleRef = { source: CalendarSource; accountId: number; eventId: string; calendarId: string };
type ParsedRef = { plan: PlanRow } | { single: SingleRef } | { error: string };

function parseEventRef(ownerId: number, ref: string): ParsedRef {
  const trimmed = ref.trim();
  const plan = trimmed.match(/^plan:(\d+)$/);
  if (plan) {
    const row = getPlan(ownerId, Number(plan[1]));
    return row ? { plan: row } : { error: "That event no longer exists. Call list_upcoming_events for a fresh list." };
  }
  const m = trimmed.match(/^(google|microsoft|icloud):(\d+):(.+)$/);
  if (!m) return { error: `"${ref}" isn't an event_ref from list_upcoming_events — copy it exactly.` };
  const source = m[1] as CalendarSource;
  const accountId = Number(m[2]);
  let rest = m[3];
  let calendarId = "primary";
  let eventId = rest;
  if (source === "icloud") {
    const account = getIcloudAccount(ownerId, accountId);
    if (!account) return { error: "That iCloud calendar isn't connected any more." };
    const origin = account.homeUrl ? new URL(account.homeUrl).origin : "https://caldav.icloud.com";
    eventId = new URL(rest, origin).toString();
    calendarId = eventId.slice(0, eventId.lastIndexOf("/") + 1);
  } else {
    if (!getAccount(ownerId, accountId)) return { error: "That calendar account isn't connected any more." };
    if (source === "google") {
      const lastColon = rest.lastIndexOf(":");
      if (lastColon > 0) {
        calendarId = rest.slice(lastColon + 1);
        eventId = rest.slice(0, lastColon);
      }
    }
    rest = eventId;
  }
  // An event Marlo keeps on several calendars is always changed as a whole.
  const copy = findPlanCopyByEvent(ownerId, source, accountId, eventId);
  if (copy) {
    const row = getPlan(ownerId, copy.planId);
    if (row) return { plan: row };
  }
  return { single: { source, accountId, eventId, calendarId } };
}

// The legacy account_id + event_id form (still accepted from older conversation turns).
export function legacyRef(ownerId: number, accountId: number, eventId: string): string {
  const account = getAccount(ownerId, accountId);
  return `${account?.provider ?? "google"}:${accountId}:${eventId}`;
}

// ---- times and alerts ------------------------------------------------------------------------

export interface PlanTimes {
  start: string;
  end: string;
  allDay: boolean;
  startTimeZone?: string;
  endTimeZone?: string;
}

function startInstant(t: Pick<PlanTimes, "start" | "allDay" | "startTimeZone">, zone: string): number {
  if (t.allDay) return DateTime.fromISO(t.start, { zone }).startOf("day").toMillis();
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(t.start);
  return (hasZone ? DateTime.fromISO(t.start, { setZone: true }) : DateTime.fromISO(t.start, { zone: t.startTimeZone ?? zone })).toMillis();
}

function anchorFor(t: PlanTimes, zone: string): AlertAnchor {
  return t.allDay ? { allDay: true, date: t.start } : { allDay: false, startMs: startInstant(t, zone) };
}

function alertMinutesFor(alerts: EventAlert[], t: PlanTimes, zone: string): number[] {
  const anchor = anchorFor(t, zone);
  return alerts.map((a) => minutesBeforeStart(a, anchor, zone)).filter((m) => (t.allDay ? true : m >= 0));
}

function eventInput(plan: Pick<PlanRow, "title" | "location" | "description">, t: PlanTimes, alerts: EventAlert[] | null, zone: string, calendarId: string): EventInput {
  return {
    title: plan.title,
    start: t.start,
    end: t.end,
    ...(t.startTimeZone ? { startTimeZone: t.startTimeZone } : {}),
    ...(t.endTimeZone ? { endTimeZone: t.endTimeZone } : {}),
    ...(t.allDay ? { allDay: true } : {}),
    ...(plan.location ? { location: plan.location } : {}),
    ...(plan.description ? { description: plan.description } : {}),
    calendarId,
    ...(alerts ? { alertMinutes: alertMinutesFor(alerts, t, zone) } : {}),
  };
}

function planTimes(p: PlanRow): PlanTimes {
  return {
    start: p.start,
    end: p.end,
    allDay: p.allDay,
    ...(p.startTz ? { startTimeZone: p.startTz } : {}),
    ...(p.endTz ? { endTimeZone: p.endTz } : {}),
  };
}

// ---- writing to one calendar -----------------------------------------------------------------

async function createOn(ownerId: number, target: { source: CalendarSource; accountId: number; calendarId: string }, input: EventInput, alerts: EventAlert[] | null, zone: string): Promise<string> {
  if (target.source === "icloud") {
    const account = getIcloudAccount(ownerId, target.accountId);
    if (!account) throw new Error("iCloud account not connected");
    const { uid, href } = newEventHref(target.calendarId);
    const t: PlanTimes = { start: input.start, end: input.end, allDay: !!input.allDay, startTimeZone: input.startTimeZone, endTimeZone: input.endTimeZone };
    const ics = buildIcs({ ...input, uid, triggers: alerts ? icalTriggers(alerts, anchorFor(t, zone), zone) : undefined });
    await icloudPutEvent(icloudCreds(account), href, ics, { create: true });
    return href;
  }
  const created = await hubCreateEvent(ownerId, target.accountId, input);
  return created.id;
}

async function updateOn(
  ownerId: number,
  target: { source: CalendarSource; accountId: number; calendarId: string; eventId: string },
  changes: Partial<EventInput>,
  alerts: EventAlert[] | null,
  times: PlanTimes | null,
  zone: string
): Promise<void> {
  if (target.source === "icloud") {
    const account = getIcloudAccount(ownerId, target.accountId);
    if (!account) throw new Error("iCloud account not connected");
    const creds = icloudCreds(account);
    const { ics, etag } = await icloudGetEvent(creds, target.eventId);
    let triggers: string[] | undefined;
    if (alerts && times) triggers = icalTriggers(alerts, anchorFor(times, zone), zone);
    const updated = updateVEvent(ics, {
      ...(changes.title !== undefined ? { title: changes.title } : {}),
      ...(changes.location !== undefined ? { location: changes.location } : {}),
      ...(changes.description !== undefined ? { description: changes.description } : {}),
      ...(changes.start !== undefined && changes.end !== undefined
        ? { start: changes.start, end: changes.end, startTimeZone: changes.startTimeZone, endTimeZone: changes.endTimeZone, allDay: changes.allDay }
        : {}),
      ...(triggers ? { triggers } : {}),
    });
    if ("error" in updated) throw new Error(updated.error);
    await icloudPutEvent(creds, target.eventId, updated.ics, { etag });
    return;
  }
  await hubUpdateEvent(ownerId, target.accountId, target.eventId, { ...changes, calendarId: target.calendarId });
}

async function deleteOn(ownerId: number, target: { source: CalendarSource; accountId: number; calendarId: string; eventId: string }): Promise<void> {
  if (target.source === "icloud") {
    const account = getIcloudAccount(ownerId, target.accountId);
    if (!account) return;
    await icloudDeleteEvent(icloudCreds(account), target.eventId);
    return;
  }
  if (!getAccount(ownerId, target.accountId)) return;
  await hubDeleteEvent(ownerId, target.accountId, target.eventId, target.calendarId);
}

function isGone(err: unknown): boolean {
  if (err instanceof IcloudRequestError) return err.status === 404 || err.status === 410;
  const e = err as { code?: number; status?: number; message?: string };
  const status = e?.code ?? e?.status;
  return status === 404 || status === 410 || /\b(404|410)\b|ErrorItemNotFound|not ?found/i.test(String(e?.message ?? ""));
}

function copyLabel(c: Pick<PlanCopyRow, "source" | "accountId" | "calendarId">, targets: CalendarTarget[]): string {
  const t = targets.find((x) => x.source === c.source && x.accountId === c.accountId && x.calendarId === c.calendarId);
  return t ? shortCalendarLabel(t, targets) : sourceLabel(c.source);
}

// ---- safety: the change log and a speed limit ------------------------------------------------
//
// Every change below is written to the append-only calendar change log (db/calendarLog.ts) with the
// event as it was before and after, so the user can see what Marlo did and undo any of it. A burst
// of changes (a runaway loop, or an email trying to steer Marlo) stops at MAX_CHANGES_PER_HOUR;
// undos are never blocked.

export const MAX_CHANGES_PER_HOUR = 30;
export type ChangeOrigin = "chat" | "email" | "undo";

function overBudget(ownerId: number, origin: ChangeOrigin): string | null {
  if (origin === "undo") return null;
  if (countCalendarChangesSince(ownerId, Date.now() - 60 * 60 * 1000) < MAX_CHANGES_PER_HOUR) return null;
  return (
    `Paused: Marlo has already made ${MAX_CHANGES_PER_HOUR} calendar changes in the last hour, which is more than ` +
    "anyone normally needs, so it has stopped as a safety measure. Nothing was changed. Tell the user, and that " +
    "they can see and undo recent changes (list_calendar_changes). It starts working again within the hour."
  );
}

function logOrigin(origin: ChangeOrigin): string {
  return origin === "email" ? "email_offer" : origin;
}

interface PlanSnapshot {
  kind: "plan";
  planId: number;
  plan: Omit<PlanRow, "id" | "ownerId">;
  copies: { source: CalendarSource; accountId: number; calendarId: string; eventId: string }[];
}

interface SingleSnapshot {
  kind: "single";
  target: SingleRef;
  event: EventSnapshot | null;
  ics?: string; // iCloud: the whole calendar object, so undo puts back exactly what was there
}

function planSnapshot(plan: PlanRow, copies: PlanCopyRow[]): PlanSnapshot {
  const { id, ownerId: _o, ...rest } = plan;
  return {
    kind: "plan",
    planId: id,
    plan: rest,
    copies: copies.map((c) => ({ source: c.source, accountId: c.accountId, calendarId: c.calendarId, eventId: c.eventId })),
  };
}

async function snapshotSingle(ownerId: number, t: SingleRef, zone: string): Promise<SingleSnapshot> {
  if (t.source === "icloud") {
    const account = getIcloudAccount(ownerId, t.accountId);
    if (!account) throw new Error("iCloud account not connected");
    const { ics } = await icloudGetEvent(icloudCreds(account), t.eventId);
    const parsed = parseIcs(ics, zone)[0];
    return {
      kind: "single",
      target: t,
      ics,
      event: parsed
        ? {
            title: parsed.title,
            start: parsed.start,
            end: parsed.end,
            allDay: parsed.allDay,
            ...(parsed.location ? { location: parsed.location } : {}),
            ...(parsed.description ? { description: parsed.description } : {}),
            alertMinutes: parsed.alertMinutes,
          }
        : null,
    };
  }
  return { kind: "single", target: t, event: await hubGetEventSnapshot(ownerId, t.accountId, t.eventId, t.calendarId) };
}

function when(start: string, end: string, allDay: boolean, zone: string): string {
  return describeEventTimeForUser(start, end, allDay, zone).replace(/ \([^)]*time\)$/, "");
}

// ---- the operations the assistant calls ------------------------------------------------------

export interface CreatePlanArgs {
  title: string;
  times: PlanTimes;
  location?: string;
  description?: string;
  alerts?: EventAlert[] | null; // undefined = the user's default; null = the calendar's own default
  role: "personal" | "work";
  only?: CalendarSource;
  accountId?: number; // one specific Google/Outlook account
  origin: ChangeOrigin;
  undoesId?: number;
  // Undo of a delete: put it back on exactly these calendars.
  exactTargets?: { source: CalendarSource; accountId: number; calendarId: string }[];
}

export async function createPlanEvent(ownerId: number, zone: string, args: CreatePlanArgs): Promise<Record<string, unknown>> {
  const paused = overBudget(ownerId, args.origin);
  if (paused) return { error: paused };
  const prefs = getCalendarPrefs(ownerId);
  const { targets, complete } = await listCalendarTargets(ownerId);
  let chosen: CalendarTarget[];
  if (args.exactTargets) {
    chosen = args.exactTargets.map(
      (x) =>
        targets.find((t) => t.source === x.source && t.accountId === x.accountId && t.calendarId === x.calendarId) ?? {
          ...x,
          calendarName: "calendar",
          accountLabel: sourceLabel(x.source),
          isMain: x.calendarId === "primary",
          writable: true,
          role: args.role,
        }
    );
  } else if (args.accountId !== undefined) {
    chosen = targets.filter((t) => t.source !== "icloud" && t.accountId === args.accountId && t.isMain);
    // Account listed but its calendar list didn't load: still write to its main calendar.
    if (!chosen.length && getAccount(ownerId, args.accountId)) {
      const account = getAccount(ownerId, args.accountId)!;
      const source = account.provider as CalendarSource;
      chosen = [{ source, accountId: account.id, calendarId: "primary", calendarName: "main calendar", accountLabel: account.email, isMain: true, writable: true, role: args.role }];
    }
  } else {
    chosen = targetsForRole(targets, args.role, args.only);
    // Planning off (everyone but admins, until they turn it on): one calendar, like before.
    if (!prefs.planning && chosen.length > 1) {
      return {
        error:
          "Not saved: the user has more than one calendar. Ask which one this goes on, then call again with " +
          'account_id (a Google/Outlook account) or only="icloud".',
        calendars: describeTargetsForModel(chosen),
      };
    }
  }
  if (!chosen.length) {
    if (!targets.length) {
      return { error: complete ? "Not saved: no calendar is connected." : "Not saved: I couldn't reach the user's calendars just now. Try again shortly." };
    }
    return {
      error:
        `Not saved: no calendar is set as the user's ${args.role} calendar${args.only ? ` in ${sourceLabel(args.only)}` : ""}. ` +
        "Ask which of these calendars to use (by name), call set_calendar_role with its calendar_ref, then create the event again.",
      calendars: describeTargetsForModel(targets),
    };
  }

  const alerts = args.alerts === null ? null : args.alerts ?? (prefs.defaultAlerts ? DEFAULT_ALERTS : null);
  const plan = createPlan(ownerId, {
    title: args.title,
    start: args.times.start,
    end: args.times.end,
    allDay: args.times.allDay,
    startTz: args.times.startTimeZone ?? null,
    endTz: args.times.endTimeZone ?? null,
    location: args.location ?? null,
    description: args.description ?? null,
    alerts: alerts ?? [],
    role: args.role,
    origin: args.origin,
  });

  const savedOn: string[] = [];
  const failed: string[] = [];
  await Promise.all(
    chosen.map(async (t) => {
      try {
        const eventId = await createOn(ownerId, t, eventInput(plan, args.times, alerts, zone, t.calendarId), alerts, zone);
        addPlanCopy(ownerId, { planId: plan.id, source: t.source, accountId: t.accountId, calendarId: t.calendarId, eventId });
        savedOn.push(shortCalendarLabel(t, targets));
      } catch (err) {
        console.error(`calendarSync: create on ${t.source} failed for user ${ownerId}: ${describeProviderError(err)}`);
        failed.push(shortCalendarLabel(t, targets));
      }
    })
  );
  // Calendars answer in any order; report them in a fixed one.
  const order = chosen.map((t) => shortCalendarLabel(t, targets));
  savedOn.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  failed.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  if (!savedOn.length) {
    markPlanDeleted(ownerId, plan.id);
    return { error: `Not saved: ${failed.join(" and ")} refused the event. Nothing was created.` };
  }
  const changeId = appendCalendarLog(ownerId, {
    action: "create",
    origin: logOrigin(args.origin),
    summary: `Added "${plan.title}" (${when(plan.start, plan.end, plan.allDay, zone)}) to ${savedOn.join(" and ")}`,
    eventRef: `plan:${plan.id}`,
    after: planSnapshot(plan, listPlanCopies(ownerId, plan.id)),
    undoesId: args.undoesId ?? null,
  });
  return {
    event_ref: `plan:${plan.id}`,
    change_id: changeId,
    title: plan.title,
    saved_as: describeEventTimeForUser(args.times.start, args.times.end, args.times.allDay, zone) || undefined,
    saved_on: savedOn,
    alerts: alerts ? describeAlerts(alerts) : "the calendar's own default",
    ...(failed.length
      ? { not_saved_on: failed, note: `Tell the user it couldn't be added to ${failed.join(" and ")}.` }
      : {}),
    ...(complete ? {} : { warning: "One calendar account couldn't be reached, so the event may be missing there." }),
  };
}

export interface UpdateArgs {
  title?: string;
  times?: Partial<PlanTimes>;
  location?: string;
  description?: string;
  alerts?: EventAlert[];
}

export interface ChangeOpts {
  origin?: ChangeOrigin;
  undoesId?: number;
}

export async function updateCalendarEvent(
  ownerId: number,
  zone: string,
  ref: string,
  args: UpdateArgs,
  opts: ChangeOpts = {}
): Promise<Record<string, unknown>> {
  const origin = opts.origin ?? "chat";
  const paused = overBudget(ownerId, origin);
  if (paused) return { error: paused };
  const parsed = parseEventRef(ownerId, ref);
  if ("error" in parsed) return { error: `Not saved: ${parsed.error}` };
  const timeChange = args.times && (args.times.start !== undefined || args.times.end !== undefined) ? args.times : undefined;
  if (timeChange && (timeChange.start === undefined || timeChange.end === undefined)) {
    return { error: "Not saved: when moving an event pass both start and end, so its length stays right." };
  }
  const nextTimes: PlanTimes | null = timeChange
    ? {
        start: timeChange.start!,
        end: timeChange.end!,
        allDay: !!timeChange.allDay,
        ...(timeChange.startTimeZone ? { startTimeZone: timeChange.startTimeZone } : {}),
        ...(timeChange.endTimeZone ? { endTimeZone: timeChange.endTimeZone } : {}),
      }
    : null;

  if ("plan" in parsed) {
    const plan = parsed.plan;
    const next = nextTimes ?? planTimes(plan);
    const alerts = args.alerts ?? (plan.alerts.length ? plan.alerts : null);
    const updated: PlanRow = {
      ...plan,
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.location !== undefined ? { location: args.location || null } : {}),
      ...(args.description !== undefined ? { description: args.description || null } : {}),
      start: next.start,
      end: next.end,
      allDay: next.allDay,
      startTz: next.startTimeZone ?? null,
      endTz: next.endTimeZone ?? null,
      alerts: alerts ?? [],
    };
    // A move re-places clock-time alerts ("9am on the day"), so alerts go with every time change.
    const sendAlerts = args.alerts !== undefined || (nextTimes && alerts) ? alerts : null;
    const changes: Partial<EventInput> = {
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.location !== undefined ? { location: args.location } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(nextTimes
        ? {
            start: next.start,
            end: next.end,
            allDay: next.allDay,
            ...(next.startTimeZone ? { startTimeZone: next.startTimeZone } : {}),
            ...(next.endTimeZone ? { endTimeZone: next.endTimeZone } : {}),
          }
        : {}),
      ...(sendAlerts ? { alertMinutes: alertMinutesFor(sendAlerts, next, zone) } : {}),
    };
    const { targets } = await listCalendarTargets(ownerId).catch(() => ({ targets: [] as CalendarTarget[] }));
    const copies = listPlanCopies(ownerId, plan.id);
    const before = planSnapshot(plan, copies);
    const savedOn: string[] = [];
    const failed: string[] = [];
    const gone: string[] = [];
    await Promise.all(
      copies.map(async (c) => {
        try {
          await updateOn(ownerId, c, changes, sendAlerts, next, zone);
          savedOn.push(copyLabel(c, targets));
        } catch (err) {
          if (isGone(err)) {
            removePlanCopy(ownerId, c.id);
            gone.push(copyLabel(c, targets));
            return;
          }
          console.error(`calendarSync: update on ${c.source} failed for user ${ownerId}: ${describeProviderError(err)}`);
          failed.push(copyLabel(c, targets));
        }
      })
    );
    const order = targets.map((t) => shortCalendarLabel(t, targets));
    for (const list of [savedOn, failed, gone]) list.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    if (!savedOn.length) {
      return { error: `Not saved: ${[...failed, ...gone].join(" and ") || "no calendar"} couldn't be updated. Nothing changed.` };
    }
    updatePlan(ownerId, updated);
    const changeId = appendCalendarLog(ownerId, {
      action: "update",
      origin: logOrigin(origin),
      summary: `Changed "${plan.title}"${args.title && args.title !== plan.title ? ` (now "${args.title}")` : ""}: ${describeChange(args, updated, zone)} on ${savedOn.join(" and ")}`,
      eventRef: `plan:${plan.id}`,
      before,
      after: planSnapshot(updated, listPlanCopies(ownerId, plan.id)),
      undoesId: opts.undoesId ?? null,
    });
    return {
      event_ref: `plan:${plan.id}`,
      change_id: changeId,
      title: updated.title,
      saved_as: describeEventTimeForUser(updated.start, updated.end, updated.allDay, zone) || undefined,
      saved_on: savedOn,
      alerts: alerts ? describeAlerts(alerts) : "the calendar's own default",
      ...(failed.length ? { not_saved_on: failed, note: `Tell the user ${failed.join(" and ")} didn't take the change.` } : {}),
      ...(gone.length ? { deleted_elsewhere: gone, note_deleted: `It had already been deleted from ${gone.join(" and ")}.` } : {}),
    };
  }

  const single = parsed.single;
  let before: SingleSnapshot;
  try {
    before = await snapshotSingle(ownerId, single, zone);
  } catch (err) {
    if (isGone(err)) return { error: "Not saved: that event has been deleted from the calendar." };
    return { error: `Not saved: ${err instanceof Error ? err.message : "couldn't read the event"}` };
  }
  // Alerts on someone else's event need its start to place clock-time alerts.
  const anchorTimes: PlanTimes | null =
    nextTimes ?? (before.event ? { start: before.event.start, end: before.event.end, allDay: before.event.allDay } : null);
  if (args.alerts && !anchorTimes) return { error: "Not saved: couldn't read that event's time to place its alerts." };
  const changes: Partial<EventInput> = {
    ...(args.title !== undefined ? { title: args.title } : {}),
    ...(args.location !== undefined ? { location: args.location } : {}),
    ...(args.description !== undefined ? { description: args.description } : {}),
    ...(nextTimes
      ? { start: nextTimes.start, end: nextTimes.end, allDay: nextTimes.allDay, startTimeZone: nextTimes.startTimeZone, endTimeZone: nextTimes.endTimeZone }
      : {}),
    ...(args.alerts && anchorTimes ? { alertMinutes: alertMinutesFor(args.alerts, anchorTimes, zone) } : {}),
  };
  try {
    await updateOn(ownerId, single, changes, args.alerts ?? null, anchorTimes, zone);
  } catch (err) {
    if (isGone(err)) return { error: "Not saved: that event has been deleted from the calendar." };
    return { error: `Not saved: ${err instanceof Error ? err.message : "the calendar refused the change"}` };
  }
  const after = await snapshotSingle(ownerId, single, zone).catch(() => null);
  const title = before.event?.title ?? "event";
  const changeId = appendCalendarLog(ownerId, {
    action: "update",
    origin: logOrigin(origin),
    summary: `Changed "${title}"${args.title && args.title !== title ? ` (now "${args.title}")` : ""}: ${describeChange(args, nextTimes ? { ...nextTimes } : null, zone)} on ${sourceLabel(single.source)}`,
    eventRef: ref,
    before,
    after,
    undoesId: opts.undoesId ?? null,
  });
  return {
    event_ref: ref,
    change_id: changeId,
    ...(args.title ? { title: args.title } : {}),
    ...(nextTimes ? { saved_as: describeEventTimeForUser(nextTimes.start, nextTimes.end, nextTimes.allDay, zone) } : {}),
    ...(args.alerts ? { alerts: describeAlerts(args.alerts) } : {}),
    note: "This event is only on one calendar (it wasn't created by Marlo), so only that copy changed.",
  };
}

function describeChange(args: UpdateArgs, now: { start: string; end: string; allDay: boolean } | null, zone: string): string {
  const parts: string[] = [];
  if (args.times && now) parts.push(`moved to ${when(now.start, now.end, now.allDay, zone)}`);
  if (args.title !== undefined) parts.push("renamed");
  if (args.location !== undefined) parts.push(args.location ? `place set to ${args.location}` : "place removed");
  if (args.description !== undefined) parts.push("notes changed");
  if (args.alerts) parts.push(`alerts now ${describeAlerts(args.alerts)}`);
  return parts.join(", ") || "updated";
}

export async function deleteCalendarEvent(ownerId: number, ref: string, opts: ChangeOpts = {}, zone = "UTC"): Promise<Record<string, unknown>> {
  const origin = opts.origin ?? "chat";
  const paused = overBudget(ownerId, origin);
  if (paused) return { error: paused };
  const parsed = parseEventRef(ownerId, ref);
  if ("error" in parsed) return { error: parsed.error };
  if ("plan" in parsed) {
    const plan = parsed.plan;
    const { targets } = await listCalendarTargets(ownerId).catch(() => ({ targets: [] as CalendarTarget[] }));
    const copies = listPlanCopies(ownerId, plan.id);
    const before = planSnapshot(plan, copies);
    const failed: string[] = [];
    await Promise.all(
      copies.map(async (c) => {
        try {
          await deleteOn(ownerId, c);
        } catch (err) {
          if (isGone(err)) return;
          console.error(`calendarSync: delete on ${c.source} failed for user ${ownerId}: ${describeProviderError(err)}`);
          failed.push(copyLabel(c, targets));
        }
      })
    );
    if (failed.length) {
      return { error: `Couldn't delete it from ${failed.join(" and ")}. The other copies were removed; try again for the rest.` };
    }
    markPlanDeleted(ownerId, plan.id);
    const from = copies.map((c) => copyLabel(c, targets));
    const changeId = appendCalendarLog(ownerId, {
      action: "delete",
      origin: logOrigin(origin),
      summary: `Deleted "${plan.title}" (${when(plan.start, plan.end, plan.allDay, zone)}) from ${from.join(" and ")}`,
      eventRef: ref,
      before,
      undoesId: opts.undoesId ?? null,
    });
    return { ok: true, change_id: changeId, deleted_from: from };
  }
  let before: SingleSnapshot | null = null;
  try {
    before = await snapshotSingle(ownerId, parsed.single, zone);
  } catch (err) {
    if (isGone(err)) return { ok: true, note: "It was already deleted." };
    throw err;
  }
  try {
    await deleteOn(ownerId, parsed.single);
  } catch (err) {
    if (!isGone(err)) throw err;
  }
  const title = before.event?.title ?? "event";
  const changeId = appendCalendarLog(ownerId, {
    action: "delete",
    origin: logOrigin(origin),
    summary: `Deleted "${title}"${before.event ? ` (${when(before.event.start, before.event.end, before.event.allDay, zone)})` : ""} from ${sourceLabel(parsed.single.source)}`,
    eventRef: ref,
    before,
    undoesId: opts.undoesId ?? null,
  });
  return { ok: true, change_id: changeId };
}

// ---- undo ------------------------------------------------------------------------------------

// Reverses one logged change. The undo is itself logged (and can be undone). It works from what
// the log recorded, so it doesn't depend on anything the model remembers.
export async function undoCalendarChange(ownerId: number, zone: string, changeId: number): Promise<Record<string, unknown>> {
  const entry = getCalendarLogEntry(ownerId, changeId);
  if (!entry) return { error: "There's no change with that id. Call list_calendar_changes." };
  const already = findUndoOf(ownerId, changeId);
  if (already) return { error: `That change was already undone (change ${already.id}).` };
  const opts: ChangeOpts = { origin: "undo", undoesId: changeId };
  const before = entry.before as PlanSnapshot | SingleSnapshot | null;
  const after = entry.after as PlanSnapshot | SingleSnapshot | null;

  if (entry.action === "create") {
    if (after?.kind === "plan") {
      if (!getPlan(ownerId, after.planId)) return { error: "That event has already been deleted, so there's nothing to undo." };
      return deleteCalendarEvent(ownerId, `plan:${after.planId}`, opts, zone);
    }
    if (after?.kind === "single") return deleteCalendarEvent(ownerId, refForSingle(after.target), opts, zone);
    return { error: "This change can't be undone automatically." };
  }

  if (entry.action === "update") {
    if (before?.kind === "plan") {
      if (!getPlan(ownerId, before.planId)) return { error: "That event has since been deleted. Undo the delete first." };
      const p = before.plan;
      return updateCalendarEvent(
        ownerId,
        zone,
        `plan:${before.planId}`,
        {
          title: p.title,
          times: { start: p.start, end: p.end, allDay: p.allDay, ...(p.startTz ? { startTimeZone: p.startTz } : {}), ...(p.endTz ? { endTimeZone: p.endTz } : {}) },
          location: p.location ?? "",
          description: p.description ?? "",
          ...(p.alerts.length ? { alerts: p.alerts } : {}),
        },
        opts
      );
    }
    if (before?.kind === "single") return restoreSingle(ownerId, zone, before, entry, "update");
    return { error: "This change can't be undone automatically." };
  }

  // delete
  if (before?.kind === "plan") {
    const p = before.plan;
    return createPlanEvent(ownerId, zone, {
      title: p.title,
      times: { start: p.start, end: p.end, allDay: p.allDay, ...(p.startTz ? { startTimeZone: p.startTz } : {}), ...(p.endTz ? { endTimeZone: p.endTz } : {}) },
      ...(p.location ? { location: p.location } : {}),
      ...(p.description ? { description: p.description } : {}),
      alerts: p.alerts.length ? p.alerts : null,
      role: p.role === "work" ? "work" : "personal",
      origin: "undo",
      undoesId: changeId,
      exactTargets: before.copies.map((c) => ({ source: c.source, accountId: c.accountId, calendarId: c.calendarId })),
    });
  }
  if (before?.kind === "single") return restoreSingle(ownerId, zone, before, entry, "delete");
  return { error: "This change can't be undone automatically." };
}

function refForSingle(t: SingleRef): string {
  if (t.source === "icloud") return `icloud:${t.accountId}:${new URL(t.eventId).pathname}`;
  return `${t.source}:${t.accountId}:${t.eventId}${t.calendarId !== "primary" ? `:${t.calendarId}` : ""}`;
}

// Puts one event Marlo didn't create back the way it was: iCloud gets its exact original file back;
// Google/Outlook get their recorded fields back (a re-created Google/Outlook event is a new event
// with the same details — attendees and attachments aren't restored).
async function restoreSingle(
  ownerId: number,
  zone: string,
  before: SingleSnapshot,
  entry: LogEntry,
  undoing: "update" | "delete"
): Promise<Record<string, unknown>> {
  const t = before.target;
  const ev = before.event;
  const title = ev?.title ?? "event";
  try {
    let current: SingleSnapshot | null = null;
    let target = t;
    if (t.source === "icloud") {
      const account = getIcloudAccount(ownerId, t.accountId);
      if (!account || !before.ics) return { error: "That iCloud calendar isn't connected any more." };
      const creds = icloudCreds(account);
      if (undoing === "update") {
        current = await snapshotSingle(ownerId, t, zone);
        const { etag } = await icloudGetEvent(creds, t.eventId);
        await icloudPutEvent(creds, t.eventId, before.ics, { etag });
      } else {
        await icloudPutEvent(creds, t.eventId, before.ics, { create: true });
      }
    } else {
      if (!ev) return { error: "This change can't be undone automatically." };
      const input: EventInput = {
        title: ev.title,
        start: ev.start,
        end: ev.end,
        ...(ev.allDay ? { allDay: true } : {}),
        ...(ev.startTimeZone && !ev.allDay ? { startTimeZone: ev.startTimeZone } : {}),
        ...(ev.endTimeZone && !ev.allDay ? { endTimeZone: ev.endTimeZone } : {}),
        location: ev.location ?? "",
        description: ev.description ?? "",
        calendarId: t.calendarId,
        ...(ev.alertMinutes ? { alertMinutes: ev.alertMinutes } : { alertsUseDefault: true }),
      };
      if (undoing === "update") {
        current = await snapshotSingle(ownerId, t, zone);
        await hubUpdateEvent(ownerId, t.accountId, t.eventId, input);
      } else {
        const created = await hubCreateEvent(ownerId, t.accountId, input);
        target = { ...t, eventId: created.id };
      }
    }
    const changeId = appendCalendarLog(ownerId, {
      action: undoing === "update" ? "update" : "create",
      origin: "undo",
      summary: undoing === "update" ? `Put "${title}" back as it was before change ${entry.id}` : `Restored "${title}" (deleted in change ${entry.id})`,
      eventRef: refForSingle(target),
      before: current,
      after: { ...before, target },
      undoesId: entry.id,
    });
    return { ok: true, change_id: changeId, restored: title, event_ref: refForSingle(target) };
  } catch (err) {
    if (isGone(err)) return { error: "That event has since been deleted, so it can't be put back this way." };
    return { error: `Couldn't undo: ${err instanceof Error ? err.message : "the calendar refused"}` };
  }
}

// The user's recent calendar changes, newest first, for "what have you changed?" and undo.
export function listCalendarChangesForModel(ownerId: number, zone: string, limit = 15): Record<string, unknown> {
  const entries = listCalendarLog(ownerId, limit);
  const integrity = verifyCalendarLog(ownerId);
  return {
    changes: entries.map((e) => {
      const undoneBy = findUndoOf(ownerId, e.id);
      return {
        change_id: e.id,
        at: DateTime.fromMillis(e.createdAt, { zone }).toFormat("ccc d LLL, HH:mm"),
        what: e.summary,
        because: e.origin === "email_offer" ? "you tapped Add on an email" : e.origin === "undo" ? `undo of change ${e.undoesId}` : "chat",
        ...(undoneBy ? { undone: `by change ${undoneBy.id}` } : {}),
      };
    }),
    log_intact: integrity.ok,
    ...(integrity.ok ? {} : { warning: `The change log has been altered outside Marlo at entry ${integrity.brokenAt}. Tell the user.` }),
  };
}

// ---- reading, for the model ------------------------------------------------------------------

export async function listEventsForModel(ownerId: number, days: number, zone: string): Promise<Array<Record<string, unknown>>> {
  const events = await hubListEvents(ownerId, days);
  const { targets } = await listCalendarTargets(ownerId).catch(() => ({ targets: [] as CalendarTarget[] }));
  return events.map((e) => {
    const where = (e.copies ?? [{ provider: e.provider, accountId: e.accountId, accountEmail: e.accountEmail, calendarId: e.calendarId, id: e.id }]).map(
      (c) => copyLabel({ source: c.provider as CalendarSource, accountId: c.accountId, calendarId: c.calendarId ?? "primary" }, targets)
    );
    const plan = e.planId !== undefined ? getPlan(ownerId, e.planId) : null;
    const alerts = plan?.alerts.length ? plan.alerts : e.alertMinutes ? alertsFromMinutes(e.alertMinutes) : null;
    return {
      event_ref: eventRef(e),
      title: e.title,
      when: describeEventTimeForUser(e.start, e.end, e.allDay, zone),
      start: e.start,
      end: e.end,
      ...(e.allDay ? { all_day: true } : {}),
      ...(e.location ? { location: e.location } : {}),
      on: where,
      ...(alerts ? { alerts: describeAlerts(alerts) } : {}),
      ...(e.recurring ? { repeating: true } : {}),
    };
  });
}

export async function listCalendarsForModel(ownerId: number): Promise<Record<string, unknown>> {
  const { targets, complete } = await listCalendarTargets(ownerId);
  return {
    calendars: describeTargetsForModel(targets),
    ...(complete ? {} : { warning: "One account couldn't be reached, so its calendars are missing from this list." }),
  };
}

export async function setCalendarRoleByRef(ownerId: number, ref: string, role: CalendarRole): Promise<Record<string, unknown>> {
  const parsed = parseCalendarRef(ref);
  if (!parsed) return { error: `"${ref}" isn't a calendar_ref from list_calendars — copy it exactly.` };
  const { targets } = await listCalendarTargets(ownerId);
  const target = targets.find((t) => calendarRef(t) === calendarRef(parsed));
  if (!target) return { error: "That calendar wasn't found. Call list_calendars again." };
  if (role !== "none" && !target.writable) return { error: "That calendar is read-only, so Marlo can't add events to it." };
  storeCalendarRole(ownerId, {
    source: target.source,
    accountId: target.accountId,
    calendarId: target.calendarId,
    calendarName: target.calendarName,
    role,
  });
  invalidateCalendarTargets(ownerId);
  return { ok: true, calendar: `${target.accountLabel}: ${target.calendarName}`, role };
}
