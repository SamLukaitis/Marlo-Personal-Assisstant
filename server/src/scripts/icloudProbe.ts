// Checks Marlo's iCloud Calendar code against a real account, end to end:
//   npm run icloud:probe -- you@icloud.com
// It asks for an app-specific password (typed, not shown), then: finds the calendars, reads the
// next 14 days, creates a "Marlo probe" event an hour from now with alerts, reads it back, moves it,
// and deletes it. Nothing is stored. Run it once after changing providers/icloudCalendar.ts.
import readline from "node:readline";
import { Writable } from "node:stream";
import {
  icloudFindHome,
  icloudListCalendars,
  icloudDefaultCalendarUrl,
  icloudListEventsBetween,
  icloudPutEvent,
  icloudGetEvent,
  icloudDeleteEvent,
  newEventHref,
} from "../providers/icloudCalendar.js";
import { buildIcs, updateVEvent } from "../services/ics.js";
import { DEFAULT_ALERTS, icalTriggers } from "../services/eventAlerts.js";

async function askHidden(prompt: string): Promise<string> {
  let muted = false;
  const output = new Writable({
    write(chunk, _enc, cb) {
      if (!muted) process.stdout.write(chunk);
      cb();
    },
  });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer.replace(/\s+/g, ""));
    });
    muted = true;
  });
}

function ok(label: string, detail = ""): void {
  console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
}

async function main(): Promise<void> {
  const appleId = process.argv[2];
  if (!appleId) {
    console.error("Usage: npm run icloud:probe -- you@icloud.com");
    process.exit(1);
  }
  const password = await askHidden("App-specific password (xxxx-xxxx-xxxx-xxxx): ");
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const homeUrl = await icloudFindHome({ appleId, password });
  const creds = { appleId, password, homeUrl };
  ok("Signed in", homeUrl);

  const calendars = await icloudListCalendars(creds);
  const main = await icloudDefaultCalendarUrl(creds, calendars);
  ok("Calendars", calendars.map((c) => `${c.name}${c.url === main ? " (main)" : ""}${c.writable ? "" : " (read-only)"}`).join(", "));
  if (!main) throw new Error("No writable calendar found");

  const now = new Date();
  const in14 = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
  let total = 0;
  let repeating = 0;
  let withAlerts = 0;
  for (const c of calendars) {
    const events = await icloudListEventsBetween(creds, c.url, now, in14, zone);
    total += events.length;
    repeating += events.filter((e) => e.recurring).length;
    withAlerts += events.filter((e) => e.alertMinutes.length).length;
  }
  ok("Next 14 days", `${total} events, ${repeating} from repeating series, ${withAlerts} with alerts`);

  const { uid, href } = newEventHref(main);
  const start = new Date(Math.ceil((now.getTime() + 60 * 60 * 1000) / 60000) * 60000);
  const end = new Date(start.getTime() + 30 * 60 * 1000);
  const triggers = icalTriggers(DEFAULT_ALERTS, { allDay: false, startMs: start.getTime() }, zone);
  await icloudPutEvent(creds, href, buildIcs({ uid, title: "Marlo probe (safe to delete)", start: start.toISOString(), end: end.toISOString(), triggers }), { create: true });
  ok("Created a test event", start.toISOString());

  try {
    const readBack = (await icloudListEventsBetween(creds, main, now, new Date(end.getTime() + 60000), zone)).find((e) => e.href === href);
    if (!readBack) throw new Error("The test event didn't come back from the calendar query");
    ok("Read it back", `alerts ${readBack.alertMinutes.join(", ") || "none"} min before (wrote ${triggers.length})`);

    const { ics, etag } = await icloudGetEvent(creds, href);
    const later = new Date(start.getTime() + 60 * 60 * 1000);
    const moved = updateVEvent(ics, { start: later.toISOString(), end: new Date(later.getTime() + 30 * 60 * 1000).toISOString() });
    if ("error" in moved) throw new Error(moved.error);
    await icloudPutEvent(creds, href, moved.ics, { etag });
    ok("Moved it an hour later", etag ? "with If-Match" : "no etag returned");
  } finally {
    await icloudDeleteEvent(creds, href);
    ok("Deleted it");
  }
  console.log("\niCloud Calendar works with Marlo.");
}

main().catch((err) => {
  console.error(`\n✗ ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
