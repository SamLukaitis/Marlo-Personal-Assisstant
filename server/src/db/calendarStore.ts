// SQL for calendar planning (tables: db/migrations/calendarSync.ts). Owner-scoped throughout.
import { getDb } from "./store.js";
import { encryptField, decryptField } from "../services/crypto.js";
import type { EventAlert } from "../services/eventAlerts.js";

export type CalendarSource = "google" | "microsoft" | "icloud";
export type CalendarRole = "personal" | "work" | "none";

// ---- iCloud accounts -------------------------------------------------------------------------

export interface IcloudAccountRow {
  id: number;
  ownerId: number;
  appleId: string;
  password: string; // decrypted
  homeUrl: string | null;
  authBroken: boolean;
}

interface IcloudDbRow {
  id: number;
  owner_id: number;
  apple_id: string;
  password_enc: string;
  home_url: string | null;
  auth_broken: number;
}

function icloudFromDb(r: IcloudDbRow): IcloudAccountRow {
  return {
    id: r.id,
    ownerId: r.owner_id,
    appleId: r.apple_id,
    password: decryptField(r.password_enc),
    homeUrl: r.home_url,
    authBroken: r.auth_broken === 1,
  };
}

export function upsertIcloudAccount(ownerId: number, appleId: string, password: string, homeUrl: string): IcloudAccountRow {
  const db = getDb();
  db.prepare(
    `INSERT INTO icloud_accounts (owner_id, apple_id, password_enc, home_url, auth_broken, connected_at)
     VALUES (?, ?, ?, ?, 0, ?)
     ON CONFLICT(owner_id, apple_id) DO UPDATE SET
       password_enc = excluded.password_enc, home_url = excluded.home_url, auth_broken = 0`
  ).run(ownerId, appleId.trim().toLowerCase(), encryptField(password), homeUrl, Date.now());
  return listIcloudAccounts(ownerId).find((a) => a.appleId === appleId.trim().toLowerCase())!;
}

export function listIcloudAccounts(ownerId: number): IcloudAccountRow[] {
  return (getDb().prepare(`SELECT * FROM icloud_accounts WHERE owner_id = ? ORDER BY id`).all(ownerId) as IcloudDbRow[]).map(
    icloudFromDb
  );
}

export function getIcloudAccount(ownerId: number, id: number): IcloudAccountRow | null {
  const row = getDb().prepare(`SELECT * FROM icloud_accounts WHERE owner_id = ? AND id = ?`).get(ownerId, id) as
    | IcloudDbRow
    | undefined;
  return row ? icloudFromDb(row) : null;
}

export function markIcloudAuthBroken(ownerId: number, id: number, broken: boolean): void {
  getDb().prepare(`UPDATE icloud_accounts SET auth_broken = ? WHERE owner_id = ? AND id = ?`).run(broken ? 1 : 0, ownerId, id);
}

export function deleteIcloudAccount(ownerId: number, id: number): void {
  const db = getDb();
  db.prepare(`DELETE FROM calendar_roles WHERE owner_id = ? AND source = 'icloud' AND account_id = ?`).run(ownerId, id);
  db.prepare(`DELETE FROM calendar_plan_copies WHERE owner_id = ? AND source = 'icloud' AND account_id = ?`).run(ownerId, id);
  db.prepare(`DELETE FROM icloud_accounts WHERE owner_id = ? AND id = ?`).run(ownerId, id);
}

// ---- calendar roles --------------------------------------------------------------------------

export interface CalendarRoleRow {
  source: CalendarSource;
  accountId: number;
  calendarId: string;
  calendarName: string | null;
  role: CalendarRole;
}

export function listCalendarRoles(ownerId: number): CalendarRoleRow[] {
  return getDb()
    .prepare(
      `SELECT source, account_id AS accountId, calendar_id AS calendarId, calendar_name AS calendarName, role
       FROM calendar_roles WHERE owner_id = ?`
    )
    .all(ownerId) as CalendarRoleRow[];
}

export function setCalendarRole(ownerId: number, row: CalendarRoleRow): void {
  getDb()
    .prepare(
      `INSERT INTO calendar_roles (owner_id, source, account_id, calendar_id, calendar_name, role, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, source, account_id, calendar_id) DO UPDATE SET
         role = excluded.role, calendar_name = excluded.calendar_name, updated_at = excluded.updated_at`
    )
    .run(ownerId, row.source, row.accountId, row.calendarId, row.calendarName, row.role, Date.now());
}

// ---- plans -----------------------------------------------------------------------------------

export interface PlanRow {
  id: number;
  ownerId: number;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  startTz: string | null;
  endTz: string | null;
  location: string | null;
  description: string | null;
  alerts: EventAlert[];
  role: CalendarRole;
  origin: string;
}

export interface PlanCopyRow {
  id: number;
  planId: number;
  source: CalendarSource;
  accountId: number;
  calendarId: string;
  eventId: string;
}

interface PlanDbRow {
  id: number;
  owner_id: number;
  title: string;
  start: string;
  end: string;
  all_day: number;
  start_tz: string | null;
  end_tz: string | null;
  location: string | null;
  description: string | null;
  alerts_json: string;
  role: CalendarRole;
  origin: string;
}

function planFromDb(r: PlanDbRow): PlanRow {
  let alerts: EventAlert[] = [];
  try {
    alerts = JSON.parse(r.alerts_json) as EventAlert[];
  } catch {
    alerts = [];
  }
  return {
    id: r.id,
    ownerId: r.owner_id,
    title: r.title,
    start: r.start,
    end: r.end,
    allDay: r.all_day === 1,
    startTz: r.start_tz,
    endTz: r.end_tz,
    location: r.location,
    description: r.description,
    alerts,
    role: r.role,
    origin: r.origin,
  };
}

export type NewPlan = Omit<PlanRow, "id" | "ownerId">;

export function createPlan(ownerId: number, plan: NewPlan): PlanRow {
  const now = Date.now();
  const result = getDb()
    .prepare(
      `INSERT INTO calendar_plans (owner_id, title, start, end, all_day, start_tz, end_tz, location, description,
         alerts_json, role, origin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      ownerId,
      plan.title,
      plan.start,
      plan.end,
      plan.allDay ? 1 : 0,
      plan.startTz,
      plan.endTz,
      plan.location,
      plan.description,
      JSON.stringify(plan.alerts),
      plan.role,
      plan.origin,
      now,
      now
    );
  return getPlan(ownerId, Number(result.lastInsertRowid))!;
}

export function getPlan(ownerId: number, id: number): PlanRow | null {
  const row = getDb()
    .prepare(`SELECT * FROM calendar_plans WHERE owner_id = ? AND id = ? AND deleted_at IS NULL`)
    .get(ownerId, id) as PlanDbRow | undefined;
  return row ? planFromDb(row) : null;
}

export function updatePlan(ownerId: number, plan: PlanRow): void {
  getDb()
    .prepare(
      `UPDATE calendar_plans SET title = ?, start = ?, end = ?, all_day = ?, start_tz = ?, end_tz = ?, location = ?,
         description = ?, alerts_json = ?, updated_at = ? WHERE owner_id = ? AND id = ?`
    )
    .run(
      plan.title,
      plan.start,
      plan.end,
      plan.allDay ? 1 : 0,
      plan.startTz,
      plan.endTz,
      plan.location,
      plan.description,
      JSON.stringify(plan.alerts),
      Date.now(),
      ownerId,
      plan.id
    );
}

export function markPlanDeleted(ownerId: number, id: number): void {
  const db = getDb();
  db.prepare(`DELETE FROM calendar_plan_copies WHERE owner_id = ? AND plan_id = ?`).run(ownerId, id);
  db.prepare(`UPDATE calendar_plans SET deleted_at = ? WHERE owner_id = ? AND id = ?`).run(Date.now(), ownerId, id);
}

export function addPlanCopy(ownerId: number, copy: Omit<PlanCopyRow, "id">): void {
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO calendar_plan_copies (plan_id, owner_id, source, account_id, calendar_id, event_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(copy.planId, ownerId, copy.source, copy.accountId, copy.calendarId, copy.eventId, Date.now());
}

export function removePlanCopy(ownerId: number, copyId: number): void {
  getDb().prepare(`DELETE FROM calendar_plan_copies WHERE owner_id = ? AND id = ?`).run(ownerId, copyId);
}

export function listPlanCopies(ownerId: number, planId: number): PlanCopyRow[] {
  return getDb()
    .prepare(
      `SELECT id, plan_id AS planId, source, account_id AS accountId, calendar_id AS calendarId, event_id AS eventId
       FROM calendar_plan_copies WHERE owner_id = ? AND plan_id = ?`
    )
    .all(ownerId, planId) as PlanCopyRow[];
}

export function listAllPlanCopies(ownerId: number): PlanCopyRow[] {
  return getDb()
    .prepare(
      `SELECT id, plan_id AS planId, source, account_id AS accountId, calendar_id AS calendarId, event_id AS eventId
       FROM calendar_plan_copies WHERE owner_id = ?`
    )
    .all(ownerId) as PlanCopyRow[];
}

export function findPlanCopyByEvent(ownerId: number, source: CalendarSource, accountId: number, eventId: string): PlanCopyRow | null {
  const row = getDb()
    .prepare(
      `SELECT id, plan_id AS planId, source, account_id AS accountId, calendar_id AS calendarId, event_id AS eventId
       FROM calendar_plan_copies WHERE owner_id = ? AND source = ? AND account_id = ? AND event_id = ?`
    )
    .get(ownerId, source, accountId, eventId) as PlanCopyRow | undefined;
  return row ?? null;
}

// ---- WhatsApp reminder queue -----------------------------------------------------------------

export interface QueuedReminder {
  key: string;
  fireAt: number;
  eventStart: number;
  text: string;
}

// Replaces this owner's whole queue with a freshly computed one — moving or deleting an event on
// the phone then simply drops its old reminders. Already-sent keys are skipped by the sender.
export function replaceReminderQueue(ownerId: number, reminders: QueuedReminder[]): void {
  const db = getDb();
  const insert = db.prepare(
    `INSERT OR REPLACE INTO calendar_reminder_queue (owner_id, reminder_key, fire_at, event_start, text) VALUES (?, ?, ?, ?, ?)`
  );
  db.transaction(() => {
    db.prepare(`DELETE FROM calendar_reminder_queue WHERE owner_id = ?`).run(ownerId);
    for (const r of reminders) insert.run(ownerId, r.key, r.fireAt, r.eventStart, r.text);
  })();
}

export function listDueCalendarReminders(ownerId: number, now: number): QueuedReminder[] {
  return getDb()
    .prepare(
      `SELECT q.reminder_key AS key, q.fire_at AS fireAt, q.event_start AS eventStart, q.text
       FROM calendar_reminder_queue q
       WHERE q.owner_id = ? AND q.fire_at <= ?
         AND NOT EXISTS (SELECT 1 FROM calendar_reminder_sent s WHERE s.owner_id = q.owner_id AND s.reminder_key = q.reminder_key)
       ORDER BY q.fire_at`
    )
    .all(ownerId, now) as QueuedReminder[];
}

export function listOwnersWithQueuedReminders(now: number): number[] {
  return (
    getDb().prepare(`SELECT DISTINCT owner_id AS ownerId FROM calendar_reminder_queue WHERE fire_at <= ?`).all(now) as {
      ownerId: number;
    }[]
  ).map((r) => r.ownerId);
}

export function markCalendarRemindersSent(ownerId: number, keys: string[]): void {
  const db = getDb();
  const insert = db.prepare(`INSERT OR IGNORE INTO calendar_reminder_sent (owner_id, reminder_key, sent_at) VALUES (?, ?, ?)`);
  const now = Date.now();
  db.transaction(() => {
    for (const key of keys) insert.run(ownerId, key, now);
  })();
}

export function wasCalendarReminderSent(ownerId: number, key: string): boolean {
  return !!getDb().prepare(`SELECT 1 FROM calendar_reminder_sent WHERE owner_id = ? AND reminder_key = ?`).get(ownerId, key);
}

const SENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export function pruneCalendarReminderLedger(): void {
  getDb().prepare(`DELETE FROM calendar_reminder_sent WHERE sent_at < ?`).run(Date.now() - SENT_RETENTION_MS);
}

// ---- email offers ----------------------------------------------------------------------------

// Queues one "add this to your calendar?" question. False when this booking was already offered
// (a confirmation and its reminder email share an event key).
export function queueCalendarOffer(ownerId: number, eventKey: string, payload: unknown, sendAfter: number): boolean {
  return (
    getDb()
      .prepare(
        `INSERT OR IGNORE INTO calendar_email_offers (owner_id, event_key, offered_at, payload_json, send_after)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(ownerId, eventKey, Date.now(), JSON.stringify(payload), sendAfter).changes > 0
  );
}

export function listDueCalendarOffers(ownerId: number, now: number): { eventKey: string; payload: unknown }[] {
  return (
    getDb()
      .prepare(
        `SELECT event_key AS eventKey, payload_json AS payloadJson FROM calendar_email_offers
         WHERE owner_id = ? AND sent_at IS NULL AND send_after <= ? ORDER BY send_after LIMIT 5`
      )
      .all(ownerId, now) as { eventKey: string; payloadJson: string }[]
  ).map((r) => ({ eventKey: r.eventKey, payload: JSON.parse(r.payloadJson) as unknown }));
}

export function markCalendarOfferSent(ownerId: number, eventKey: string): void {
  getDb().prepare(`UPDATE calendar_email_offers SET sent_at = ? WHERE owner_id = ? AND event_key = ?`).run(Date.now(), ownerId, eventKey);
}
