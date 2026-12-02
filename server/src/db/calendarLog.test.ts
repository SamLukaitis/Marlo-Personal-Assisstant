import { describe, it, expect } from "vitest";
import { getDb, findOrCreateUserByEmail, deleteUserCompletely } from "./store.js";
import { appendCalendarLog, listCalendarLog, verifyCalendarLog } from "./calendarLog.js";
import { migrateCalendarChangeLog } from "./migrations/calendarChangeLog.js";

function user() {
  return findOrCreateUserByEmail(`callog-${Math.random().toString(36).slice(2)}@example.com`);
}

describe("calendar change log", () => {
  it("can't be edited or deleted, by any code", () => {
    const u = user();
    const id = appendCalendarLog(u.id, { action: "create", origin: "chat", summary: 'Added "Dinner"' });
    const db = getDb();
    expect(() => db.prepare(`UPDATE calendar_change_log SET summary = 'nothing happened' WHERE id = ?`).run(id)).toThrow(/append-only/);
    expect(() => db.prepare(`DELETE FROM calendar_change_log WHERE id = ?`).run(id)).toThrow(/append-only/);
    expect(listCalendarLog(u.id)[0].summary).toBe('Added "Dinner"');
  });

  it("chains each entry to the one before, so tampering outside the app shows up", () => {
    const u = user();
    appendCalendarLog(u.id, { action: "create", origin: "chat", summary: "one" });
    const second = appendCalendarLog(u.id, { action: "update", origin: "chat", summary: "two", before: { a: 1 }, after: { a: 2 } });
    appendCalendarLog(u.id, { action: "delete", origin: "chat", summary: "three" });
    expect(verifyCalendarLog(u.id)).toEqual({ ok: true, entries: 3 });

    // Someone with the database file drops the guard and rewrites an entry.
    const db = getDb();
    db.exec(`DROP TRIGGER calendar_change_log_no_update`);
    db.prepare(`UPDATE calendar_change_log SET summary = 'nothing to see' WHERE id = ?`).run(second);
    migrateCalendarChangeLog(db); // puts the guard back for the other tests

    expect(verifyCalendarLog(u.id)).toEqual({ ok: false, brokenAt: second });
  });

  it("keeps each user's chain separate", () => {
    const a = user();
    const b = user();
    appendCalendarLog(a.id, { action: "create", origin: "chat", summary: "a1" });
    appendCalendarLog(b.id, { action: "create", origin: "chat", summary: "b1" });
    appendCalendarLog(a.id, { action: "create", origin: "chat", summary: "a2" });
    expect(verifyCalendarLog(a.id)).toEqual({ ok: true, entries: 2 });
    expect(listCalendarLog(b.id).map((e) => e.summary)).toEqual(["b1"]);
  });

  it("goes with the account when a whole user is deleted, and only then", () => {
    const u = user();
    const other = user();
    appendCalendarLog(u.id, { action: "create", origin: "chat", summary: "mine" });
    appendCalendarLog(other.id, { action: "create", origin: "chat", summary: "theirs" });

    deleteUserCompletely(u.id);

    expect(listCalendarLog(u.id)).toEqual([]);
    expect(listCalendarLog(other.id).map((e) => e.summary)).toEqual(["theirs"]);
    expect(() => getDb().prepare(`DELETE FROM calendar_change_log WHERE owner_id = ?`).run(other.id)).toThrow(/append-only/);
  });
});
