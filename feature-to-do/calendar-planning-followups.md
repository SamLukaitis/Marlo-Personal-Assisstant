# Calendar planning — follow-ups

What's left after the Google + iCloud planning work (changelog `2026-12-02-calendar-planning.md`).

- **Turn it on for everyone.** Reminders, the 9am list, email questions and default alerts are on
  for admins only. Once Jake has lived with the number of messages for a week or two, decide the
  default for testers. One switch is in `getCalendarPrefs` (`server/src/services/calendarSync.ts`).
  An announcement should go out at the same time.
- **Booking reminders twice.** A booking from email can now be on the calendar (with WhatsApp
  reminders) *and* get the attention gate's own booking reminder (for example the day before a
  flight). Once added to the calendar, the attention reminder could be dropped or merged.
- **Meeting requests from real people.** The "add to calendar?" question only covers automated
  booking and bill emails. "Can we meet Thursday at 3?" from a person could get the same question.
- **Editing repeating iCloud events.** Marlo refuses for now (it's easy to move the whole series by
  mistake). Doing it properly means writing an exception into the series.
- **Settings page.** iCloud can only be connected from the WhatsApp link today. A card on the web
  Settings page (connect, disconnect, calendar roles, the preference switches) would help web users.
- **Disconnect iCloud in chat.** `deleteIcloudAccount` exists in the store but no tool calls it yet.
  The user can revoke the app-specific password at account.apple.com in the meantime, which stops
  access.
- **iCloud login stops working.** Marlo marks it and mentions it when asked, but doesn't send a
  WhatsApp message the way it does for a dead Gmail connection (`connectionAlert.ts`).
- **The 9am time is fixed.** It could follow the briefing time, or be set in chat.
- **Change log in the Portal.** The calendar change log is readable from chat only. A Portal tab
  (per user, with the "log intact" check) would let admins see what Marlo did without asking it.
- **Same log for other actions.** Archiving email, unsubscribing and the business ledger could use
  the same append-only, hash-chained log (`db/calendarLog.ts`), so all of Marlo's actions are
  recorded the same way.
- **Check who's an admin.** Planning is on only for admins: the app owner (`APP_OWNER_EMAIL`,
  which defaults to Sam's address) and anyone marked admin in the Portal. Make sure Jake's account
  is one.
