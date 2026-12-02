import type Database from "better-sqlite3";

// Calendar planning (services/calendarSync.ts, calendarReminders.ts, calendarOffers.ts).
//
// - icloud_accounts: Apple ID + app-specific password (encrypted) for iCloud Calendar over CalDAV.
//   Kept out of `accounts` on purpose: every mail/file/contacts path there assumes a row is
//   Google or Microsoft, and an iCloud row reaching one of them would fail or raise a false
//   "connection broken" alert.
// - calendar_roles: which of the user's calendars is "personal" or "work" (or left out). A
//   calendar with no row uses the default: each account's main calendar is personal.
// - calendar_plans / calendar_plan_copies: one event Marlo created, and its copy on each calendar,
//   so moving, editing, deleting or changing the alerts of one changes all of them.
// - calendar_reminder_queue / calendar_reminder_sent: Marlo's WhatsApp reminders for upcoming
//   events, rebuilt from the calendars every few minutes; the sent ledger stops repeats.
// - calendar_email_offers: bookings already offered for the calendar, so a confirmation and its
//   reminder email don't both ask.
export function migrateCalendarSync(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS icloud_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER NOT NULL REFERENCES users(id),
      apple_id TEXT NOT NULL,
      password_enc TEXT NOT NULL,
      home_url TEXT,
      auth_broken INTEGER NOT NULL DEFAULT 0,
      connected_at INTEGER NOT NULL,
      UNIQUE(owner_id, apple_id)
    );
    CREATE TABLE IF NOT EXISTS calendar_roles (
      owner_id INTEGER NOT NULL REFERENCES users(id),
      source TEXT NOT NULL,
      account_id INTEGER NOT NULL,
      calendar_id TEXT NOT NULL,
      calendar_name TEXT,
      role TEXT NOT NULL CHECK (role IN ('personal','work','none')),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner_id, source, account_id, calendar_id)
    );
    CREATE TABLE IF NOT EXISTS calendar_plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      start TEXT NOT NULL,
      end TEXT NOT NULL,
      all_day INTEGER NOT NULL DEFAULT 0,
      start_tz TEXT,
      end_tz TEXT,
      location TEXT,
      description TEXT,
      alerts_json TEXT NOT NULL,
      role TEXT NOT NULL,
      origin TEXT NOT NULL,
      deleted_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_calendar_plans_owner ON calendar_plans(owner_id, deleted_at);
    CREATE TABLE IF NOT EXISTS calendar_plan_copies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id INTEGER NOT NULL REFERENCES calendar_plans(id),
      owner_id INTEGER NOT NULL REFERENCES users(id),
      source TEXT NOT NULL,
      account_id INTEGER NOT NULL,
      calendar_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(owner_id, source, account_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_calendar_plan_copies_plan ON calendar_plan_copies(plan_id);
    CREATE TABLE IF NOT EXISTS calendar_reminder_queue (
      owner_id INTEGER NOT NULL REFERENCES users(id),
      reminder_key TEXT NOT NULL,
      fire_at INTEGER NOT NULL,
      event_start INTEGER NOT NULL,
      text TEXT NOT NULL,
      PRIMARY KEY (owner_id, reminder_key)
    );
    CREATE INDEX IF NOT EXISTS idx_calendar_reminder_queue_fire ON calendar_reminder_queue(fire_at);
    CREATE TABLE IF NOT EXISTS calendar_reminder_sent (
      owner_id INTEGER NOT NULL REFERENCES users(id),
      reminder_key TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      PRIMARY KEY (owner_id, reminder_key)
    );
    CREATE TABLE IF NOT EXISTS calendar_email_offers (
      owner_id INTEGER NOT NULL REFERENCES users(id),
      event_key TEXT NOT NULL,
      offered_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      send_after INTEGER NOT NULL,
      sent_at INTEGER,
      PRIMARY KEY (owner_id, event_key)
    );
  `);
}
