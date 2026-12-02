import type Database from "better-sqlite3";

// An append-only record of every change Marlo makes to anyone's calendar (db/calendarLog.ts).
//
// Append-only is enforced by the database itself, not by remembering not to: triggers reject any
// UPDATE, and any DELETE unless a purge permit exists for that owner. The only code that creates a
// permit is deleteUserCompletely (removing a whole account, e.g. on request), which adds it, deletes
// that owner's rows, and removes it again in the same transaction. The assistant has no tool that
// reaches this table at all.
//
// Each row also carries a hash of the previous row for that owner (a hash chain), so a row edited
// or removed outside the app — directly in the database file — shows up as a broken chain when the
// log is read (verifyCalendarLog). This can't stop someone with access to the server; it makes it
// detectable.
export function migrateCalendarChangeLog(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS calendar_change_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER NOT NULL REFERENCES users(id),
      created_at INTEGER NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('create','update','delete')),
      origin TEXT NOT NULL,
      summary TEXT NOT NULL,
      event_ref TEXT,
      before_json TEXT,
      after_json TEXT,
      undoes_id INTEGER,
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_calendar_change_log_owner ON calendar_change_log(owner_id, id);
    CREATE INDEX IF NOT EXISTS idx_calendar_change_log_undoes ON calendar_change_log(owner_id, undoes_id);

    CREATE TABLE IF NOT EXISTS calendar_log_purge_permits (
      owner_id INTEGER PRIMARY KEY
    );

    CREATE TRIGGER IF NOT EXISTS calendar_change_log_no_update
    BEFORE UPDATE ON calendar_change_log
    BEGIN
      SELECT RAISE(ABORT, 'calendar_change_log is append-only');
    END;

    CREATE TRIGGER IF NOT EXISTS calendar_change_log_no_delete
    BEFORE DELETE ON calendar_change_log
    WHEN NOT EXISTS (SELECT 1 FROM calendar_log_purge_permits WHERE owner_id = OLD.owner_id)
    BEGIN
      SELECT RAISE(ABORT, 'calendar_change_log is append-only');
    END;
  `);
}
