// Which calendars the user has, across Google, Outlook and iCloud, and what each one is for:
// "personal", "work", or "none" (left out of new plans). New plans go to every calendar with the
// asked-for role, so "dinner with Sam" lands on the personal calendar in Google AND in iCloud.
//
// Default with nothing set: each account's main calendar is personal and nothing is work. The user
// changes that in chat ("my Work calendar in Google is for work", "don't put personal stuff in my
// Outlook") and it's stored in calendar_roles — no guessing from calendar names.
//
// Calendar lists are cached for a few minutes: the reminder refresh (calendarReminders.ts) reads
// calendars every scheduler tick, and the list itself almost never changes.
import { listAccounts, type AccountRow } from "../db/store.js";
import {
  listCalendarRoles,
  listIcloudAccounts,
  markIcloudAuthBroken,
  type CalendarRole,
  type CalendarSource,
  type IcloudAccountRow,
} from "../db/calendarStore.js";
import * as g from "../providers/google.js";
import {
  icloudListCalendars,
  icloudDefaultCalendarUrl,
  IcloudAuthError,
  type IcloudCredentials,
} from "../providers/icloudCalendar.js";
import { mailboxLabel } from "./mailboxLabel.js";

export interface CalendarTarget {
  source: CalendarSource;
  accountId: number;
  calendarId: string; // "primary" for Google's main calendar and Outlook's default; the URL for iCloud
  calendarName: string;
  accountLabel: string; // "Google (jake@gmail.com)", "iCloud (jake@icloud.com)"
  isMain: boolean;
  writable: boolean;
  role: CalendarRole;
}

const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map<number, { at: number; targets: CalendarTarget[] }>();

export function invalidateCalendarTargets(ownerId: number): void {
  cache.delete(ownerId);
}

export function icloudCreds(a: IcloudAccountRow): IcloudCredentials {
  return { appleId: a.appleId, password: a.password, homeUrl: a.homeUrl };
}

export function sourceLabel(source: CalendarSource): string {
  return source === "google" ? "Google" : source === "microsoft" ? "Outlook" : "iCloud";
}

function accountLabelFor(source: CalendarSource, email: string): string {
  return `${sourceLabel(source)} (${email})`;
}

// A short name for where a copy lives, for confirmations: "Google" or, when the user has two
// Google accounts, "Google (jake@gmail.com)".
export function shortCalendarLabel(t: Pick<CalendarTarget, "source" | "accountLabel" | "calendarName" | "isMain">, all: CalendarTarget[]): string {
  const sameSource = new Set(all.filter((x) => x.source === t.source).map((x) => x.accountLabel)).size > 1;
  const base = sameSource ? t.accountLabel : sourceLabel(t.source);
  return t.isMain ? base : `${base}: ${t.calendarName}`;
}

function resolveRole(
  roles: ReturnType<typeof listCalendarRoles>,
  source: CalendarSource,
  accountId: number,
  calendarId: string,
  isMain: boolean
): CalendarRole {
  const row = roles.find((r) => r.source === source && r.accountId === accountId && r.calendarId === calendarId);
  return row ? row.role : isMain ? "personal" : "none";
}

async function googleTargets(a: AccountRow, roles: ReturnType<typeof listCalendarRoles>): Promise<CalendarTarget[]> {
  const calendars = await g.googleListCalendars(a);
  return calendars.map((c) => ({
    source: "google" as const,
    accountId: a.id,
    calendarId: c.id,
    calendarName: c.primary ? "main calendar" : c.name,
    accountLabel: accountLabelFor("google", a.email),
    isMain: c.primary,
    writable: c.writable,
    role: resolveRole(roles, "google", a.id, c.id, c.primary),
  }));
}

function microsoftTargets(a: AccountRow, roles: ReturnType<typeof listCalendarRoles>): CalendarTarget[] {
  return [
    {
      source: "microsoft",
      accountId: a.id,
      calendarId: "primary",
      calendarName: "main calendar",
      accountLabel: `${mailboxLabel(a.provider)} (${a.email})`,
      isMain: true,
      writable: true,
      role: resolveRole(roles, "microsoft", a.id, "primary", true),
    },
  ];
}

async function icloudTargets(ownerId: number, a: IcloudAccountRow, roles: ReturnType<typeof listCalendarRoles>): Promise<CalendarTarget[]> {
  const creds = icloudCreds(a);
  try {
    const calendars = await icloudListCalendars(creds);
    const main = await icloudDefaultCalendarUrl(creds, calendars);
    if (a.authBroken) markIcloudAuthBroken(ownerId, a.id, false);
    return calendars.map((c) => ({
      source: "icloud" as const,
      accountId: a.id,
      calendarId: c.url,
      calendarName: c.name,
      accountLabel: accountLabelFor("icloud", a.appleId),
      isMain: c.url === main,
      writable: c.writable,
      role: resolveRole(roles, "icloud", a.id, c.url, c.url === main),
    }));
  } catch (err) {
    if (err instanceof IcloudAuthError) markIcloudAuthBroken(ownerId, a.id, true);
    throw err;
  }
}

// Every calendar the user has. `complete` is false when an account couldn't be read — its
// calendars are then missing, and a caller must not treat them as gone.
export async function listCalendarTargets(ownerId: number): Promise<{ targets: CalendarTarget[]; complete: boolean }> {
  const cached = cache.get(ownerId);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return { targets: cached.targets, complete: true };

  const roles = listCalendarRoles(ownerId);
  const accounts = listAccounts(ownerId).filter((a) => !a.authBroken);
  const icloud = listIcloudAccounts(ownerId);
  const results = await Promise.allSettled<CalendarTarget[]>([
    ...accounts.map((a) => (a.provider === "google" ? googleTargets(a, roles) : Promise.resolve(microsoftTargets(a, roles)))),
    ...icloud.map((a) => icloudTargets(ownerId, a, roles)),
  ]);
  const targets = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  const complete = results.every((r) => r.status === "fulfilled");
  for (const r of results) if (r.status === "rejected") console.error("calendarTargets: couldn't list calendars", r.reason);
  if (complete) cache.set(ownerId, { at: Date.now(), targets });
  return { targets, complete };
}

// The calendars to read for the schedule and reminders: every main calendar, plus any other
// calendar the user has given a role.
export function isReadCalendar(t: CalendarTarget): boolean {
  return t.isMain || t.role !== "none";
}

// Where a new plan goes: every writable calendar with that role, optionally narrowed to one
// service ("just put it in my Apple calendar").
export function targetsForRole(targets: CalendarTarget[], role: "personal" | "work", only?: CalendarSource): CalendarTarget[] {
  return targets.filter((t) => t.writable && t.role === role && (!only || t.source === only));
}

// A plain description of the user's calendars for the model.
export function describeTargetsForModel(targets: CalendarTarget[]): Array<Record<string, unknown>> {
  return targets.map((t) => ({
    calendar_ref: calendarRef(t),
    account: t.accountLabel,
    calendar: t.calendarName,
    main: t.isMain,
    role: t.role,
    ...(t.writable ? {} : { read_only: true }),
  }));
}

export function calendarRef(t: Pick<CalendarTarget, "source" | "accountId" | "calendarId">): string {
  return `${t.source}:${t.accountId}:${t.calendarId}`;
}

export function parseCalendarRef(ref: string): { source: CalendarSource; accountId: number; calendarId: string } | null {
  const m = ref.trim().match(/^(google|microsoft|icloud):(\d+):(.+)$/);
  return m ? { source: m[1] as CalendarSource, accountId: Number(m[2]), calendarId: m[3] } : null;
}
