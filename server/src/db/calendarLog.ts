// The calendar change log: what Marlo changed, when, why (chat, an email question, an undo), and the
// event as it was before and after — enough to put it back. Append-only and hash-chained; see
// db/migrations/calendarChangeLog.ts for how that's enforced. Only addition and reading live here:
// there is deliberately no function to edit or remove an entry.
import crypto from "node:crypto";
import { getDb } from "./store.js";

export type LogAction = "create" | "update" | "delete";

export interface LogEntryInput {
  action: LogAction;
  origin: string; // "chat", "email_offer", "undo", "web"
  summary: string; // one plain sentence: 'Moved "Dinner with Sam" to Sat 5 Dec, 19:00 on Google and iCloud'
  eventRef?: string | null;
  before?: unknown;
  after?: unknown;
  undoesId?: number | null;
}

export interface LogEntry {
  id: number;
  ownerId: number;
  createdAt: number;
  action: LogAction;
  origin: string;
  summary: string;
  eventRef: string | null;
  before: unknown;
  after: unknown;
  undoesId: number | null;
  prevHash: string;
  hash: string;
}

interface Row {
  id: number;
  owner_id: number;
  created_at: number;
  action: LogAction;
  origin: string;
  summary: string;
  event_ref: string | null;
  before_json: string | null;
  after_json: string | null;
  undoes_id: number | null;
  prev_hash: string;
  hash: string;
}

const GENESIS = "genesis";

function hashOf(r: Omit<Row, "id" | "hash">): string {
  const canonical = JSON.stringify([
    r.owner_id,
    r.created_at,
    r.action,
    r.origin,
    r.summary,
    r.event_ref,
    r.before_json,
    r.after_json,
    r.undoes_id,
    r.prev_hash,
  ]);
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function fromRow(r: Row): LogEntry {
  return {
    id: r.id,
    ownerId: r.owner_id,
    createdAt: r.created_at,
    action: r.action,
    origin: r.origin,
    summary: r.summary,
    eventRef: r.event_ref,
    before: r.before_json ? (JSON.parse(r.before_json) as unknown) : null,
    after: r.after_json ? (JSON.parse(r.after_json) as unknown) : null,
    undoesId: r.undoes_id,
    prevHash: r.prev_hash,
    hash: r.hash,
  };
}

export function appendCalendarLog(ownerId: number, entry: LogEntryInput): number {
  const db = getDb();
  return db.transaction(() => {
    const last = db
      .prepare(`SELECT hash FROM calendar_change_log WHERE owner_id = ? ORDER BY id DESC LIMIT 1`)
      .get(ownerId) as { hash: string } | undefined;
    const row: Omit<Row, "id" | "hash"> = {
      owner_id: ownerId,
      created_at: Date.now(),
      action: entry.action,
      origin: entry.origin,
      summary: entry.summary,
      event_ref: entry.eventRef ?? null,
      before_json: entry.before === undefined || entry.before === null ? null : JSON.stringify(entry.before),
      after_json: entry.after === undefined || entry.after === null ? null : JSON.stringify(entry.after),
      undoes_id: entry.undoesId ?? null,
      prev_hash: last?.hash ?? GENESIS,
    };
    const result = db
      .prepare(
        `INSERT INTO calendar_change_log (owner_id, created_at, action, origin, summary, event_ref, before_json, after_json, undoes_id, prev_hash, hash)
         VALUES (@owner_id, @created_at, @action, @origin, @summary, @event_ref, @before_json, @after_json, @undoes_id, @prev_hash, @hash)`
      )
      .run({ ...row, hash: hashOf(row) });
    return Number(result.lastInsertRowid);
  })();
}

export function listCalendarLog(ownerId: number, limit = 20): LogEntry[] {
  return (
    getDb()
      .prepare(`SELECT * FROM calendar_change_log WHERE owner_id = ? ORDER BY id DESC LIMIT ?`)
      .all(ownerId, Math.max(1, Math.min(limit, 200))) as Row[]
  ).map(fromRow);
}

export function getCalendarLogEntry(ownerId: number, id: number): LogEntry | null {
  const row = getDb().prepare(`SELECT * FROM calendar_change_log WHERE owner_id = ? AND id = ?`).get(ownerId, id) as Row | undefined;
  return row ? fromRow(row) : null;
}

// The entry that undid this one, if any.
export function findUndoOf(ownerId: number, id: number): LogEntry | null {
  const row = getDb()
    .prepare(`SELECT * FROM calendar_change_log WHERE owner_id = ? AND undoes_id = ? ORDER BY id LIMIT 1`)
    .get(ownerId, id) as Row | undefined;
  return row ? fromRow(row) : null;
}

// How many changes Marlo made for this owner since `sinceMs`, not counting undos (an undo must
// always be possible, however busy the hour was).
export function countCalendarChangesSince(ownerId: number, sinceMs: number): number {
  return (
    getDb()
      .prepare(`SELECT COUNT(*) AS c FROM calendar_change_log WHERE owner_id = ? AND created_at >= ? AND origin != 'undo'`)
      .get(ownerId, sinceMs) as { c: number }
  ).c;
}

// Walks this owner's chain from the start. ok=false names the first entry that doesn't match —
// edited, or with an entry before it missing.
export function verifyCalendarLog(ownerId: number): { ok: true; entries: number } | { ok: false; brokenAt: number } {
  const rows = getDb().prepare(`SELECT * FROM calendar_change_log WHERE owner_id = ? ORDER BY id`).all(ownerId) as Row[];
  let prev = GENESIS;
  for (const r of rows) {
    const { id: _id, hash, ...rest } = r;
    if (r.prev_hash !== prev || hashOf(rest) !== hash) return { ok: false, brokenAt: r.id };
    prev = hash;
  }
  return { ok: true, entries: rows.length };
}
