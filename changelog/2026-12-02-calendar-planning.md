Marlo now plans with you across Google and Apple (iCloud) calendars: tell it a plan and it goes on both and stays in sync, it asks about bookings it finds in your email, and it reminds you on WhatsApp before each event.

## Why

Jake uses Apple Calendar and Google Calendar and wanted Marlo to be useful for planning (2 Dec
2026): add and move things on both calendars, put plans from chat straight onto them, offer to add
important things from the inbox, set each event's notifications, and remind him about events, with
all of it staying consistent.

Before this, Marlo could only edit the main Google or Outlook calendar of one account at a time,
had no iCloud connection, never set alerts, and only mentioned events in the morning briefing.

## What changed

- **iCloud Calendar connection.** "Connect my iCloud calendar" sends a one-time link (valid for an
  hour) to a page where you enter your Apple ID and an **app-specific password** (Apple has no
  other way in for calendars). Marlo checks it with Apple, stores it encrypted, and confirms on
  WhatsApp with the calendars it found. It never asks for the password in chat. Code:
  `server/src/providers/icloudCalendar.ts` (CalDAV), `server/src/services/icloudConnect.ts`,
  `server/src/routes/icloudConnectRoutes.ts` (`/connect/icloud`).
- **One plan, every calendar.** "Dinner with Sam Friday 8pm" is added without asking, to every
  calendar set as *personal* (by default each account's main calendar, so Google **and** iCloud).
  Marlo records the copies together as a "plan", so moving, renaming, changing alerts or deleting
  it changes all of them in one go. Say it's work and it goes to the *work* calendar instead. The
  first time, Marlo asks which calendar that is and remembers. "Just put it in my Apple calendar"
  limits it to one service. Events Marlo didn't create are edited where they are and are never
  copied. Marlo never decides two events are "the same" from their titles. Code:
  `server/src/services/calendarSync.ts`, `calendarTargets.ts`.
- **Notifications on every event.** New events get alerts **1 hour, 30 minutes and 15 minutes
  before, and 9am that morning**. You can ask for others ("remind me the day before at 6pm"), or
  change or remove an event's alerts later. Google takes up to 5 alerts. Outlook only takes one, so
  it gets the earliest. Google can't set "9am on the day" for an all-day event, but iCloud can. If
  an event moves, its 9am alert moves with it. Code: `server/src/services/eventAlerts.ts`.
- **WhatsApp reminders that match the calendar.** Before each event Marlo messages you at the
  event's own alert times, and always 30 minutes before. At 9am it sends one "Today" list (which
  stands in for every 9am alert, so they don't arrive twice). The reminders are rebuilt from the
  calendars every 5 minutes, so moving an event on your phone moves its reminders. An event that's
  on both Google and iCloud reminds once. Reminders due at the same moment come as one message.
  These are reminders you asked for, so they ignore the 4-a-day alert limit and quiet hours. Code:
  `server/src/services/calendarReminders.ts`, sent from the 15-second loop in `reminderScheduler.ts`.
- **"Add this to your calendar?" from email.** When the inbox scan finds a confirmed booking with a
  date (restaurant, hotel, flight, appointment), or a bill or official letter with a due date,
  Marlo asks with **Add to calendar / Change / Skip** buttons. Add puts it on your personal
  calendars with your usual alerts. Each booking is asked about once, even if several emails
  mention it. Questions found overnight wait until 7am, and they don't count toward the daily alert
  limit. If something is already in the calendar at exactly that time (Gmail often adds flights
  itself), the question says so. The email reader now also picks out the end time, place, timezone
  and a short event title. Code: `server/src/services/calendarOffers.ts`,
  `importantEmailEnrichment.ts`.
- **Who gets it.** Everything new, including adding plans without being asked and writing one plan
  to several calendars, is **on for admins** and **off for everyone else** until they ask (a
  *planning* switch, plus reminders, the 9am list, email questions and default alerts, all in
  `getCalendarPrefs`). With planning off, Marlo adds events only when asked and to one calendar,
  asking which if there's more than one, as before. Anyone can switch parts on or off in chat
  (`set_calendar_preferences`). "Admin" means the app owner (`APP_OWNER_EMAIL`) or someone marked
  admin in the Portal.
- **A change log Marlo can't edit, and undo.** Every change Marlo makes to a calendar is recorded:
  what, when, why (chat, an email's Add button, an undo), and the event before and after. The
  database itself refuses to edit or delete these entries. The only exception is deleting a whole
  user account, which removes its log on purpose. Each entry is also chained to the one before, so
  an edit made directly to the database file shows up as "log altered" (`verifyCalendarLog`).
  "What did you change?" lists recent changes. "Undo that" reverses any one of them: an added
  event is removed, a moved or edited one goes back exactly as it was (iCloud gets its original
  file back), and a deleted one is put back on the same calendars. Undos are logged too and can be
  undone. Code: `server/src/db/calendarLog.ts`, `server/src/db/migrations/calendarChangeLog.ts`,
  `undoCalendarChange` in `calendarSync.ts`.
- **Guard rails.**
  - Marlo stops after **30 calendar changes in an hour**, so a loop or an email trying to steer it
    can't run away. Undo is never blocked.
  - Deleting an event still needs a tap on a confirm button.
  - Marlo never invites anyone.
  - The model can't mark its own change as "you tapped Add on an email".
  - A Google or Outlook event Marlo didn't create, once deleted and restored, comes back as a new
    event with the same details. Attendees and attachments aren't restored.
- **New chat tools:** `list_calendars`, `set_calendar_role`, `set_calendar_preferences`,
  `connect_icloud_calendar`, `list_calendar_changes`, `undo_calendar_change`. `create_calendar_event`, `update_calendar_event` and
  `delete_calendar_event` now work on plans across calendars and take alerts. Events are referred
  to by an `event_ref` from `list_upcoming_events`.
- The schedule (briefing, "am I free", find free time, the web Calendar page) now includes iCloud
  events and any other Google calendar given a role, and shows a synced plan once, not twice.

## Setup

- **Google:** Marlo now also asks Google for `calendar.calendarlist.readonly` so it can see your
  other Google calendars (e.g. "Work") by name. Accounts connected before this see only their main
  calendar until they reconnect, and nothing breaks for them. Add the scope to the OAuth consent
  screen in Google Cloud if the app is ever submitted for verification.
- **iCloud:** nothing to configure on the server. Run `npm run icloud:probe -- you@icloud.com` in
  `server/` once with a real account: it signs in, lists calendars, creates, reads back, moves and
  deletes a test event, and says if anything fails. Live iCloud wasn't available when this was
  built, so the code was tested against recorded iCloud-shaped responses.

## Known limits

- Repeating iCloud events can't be edited by Marlo. It says to change them in the Calendar app,
  because changing one week over CalDAV risks moving the whole series.
- iCloud is asked to expand repeating events. If it ever stops, only a series' first occurrence
  would show, and a warning is logged.
- Follow-ups are in `feature-to-do/calendar-planning-followups.md`.
