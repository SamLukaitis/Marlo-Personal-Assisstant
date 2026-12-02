# Marlo — Personal Assistant Hub

Marlo is a private, invite-only personal assistant that brings email, calendars, files, chats, travel information, and personal notes into one web application. It combines a React/Vite client with an Express/TypeScript API and Anthropic Claude tool-calling.

Marlo can be used from the web app and, optionally, through WhatsApp. It is designed for a small, trusted group of users rather than public self-service signup.

## What Marlo does

- **AI assistant:** Ask Claude questions about connected accounts and personal data. The assistant can search sources, summarize information, manage personal calendar events, create email drafts, and use other application tools.
- **Memory:** Marlo builds a personal profile from conversations in the background, brings up the facts relevant to each message, and lets you correct or forget things from chat.
- **Google integration:** Gmail, Google Calendar (all your calendars, not just the main one), Google Drive, and Google Contacts through OAuth.
- **Apple iCloud Calendar:** "Connect my iCloud calendar" sends a one-time link to a page where the user enters their Apple ID and an app-specific password. Marlo checks it with Apple and stores it encrypted, then reads and changes their iCloud calendars over CalDAV. It never asks for the password in chat. Check it against a real account with `npm run icloud:probe -- you@icloud.com` in `server/` (`server/src/providers/icloudCalendar.ts`).
- **Calendar planning:** Tell Marlo a plan ("dinner with Sam Friday 8pm") and it goes straight onto every calendar set as personal, which by default is each account's main calendar, so Google and iCloud together. Marlo keeps those copies in sync: moving, renaming, changing alerts or deleting one changes them all. Work plans go to the calendar the user names as work. New events get alerts 1 hour, 30 min and 15 min before and 9am that morning (or whatever the user asks for). Marlo sends WhatsApp reminders at each event's alert times and always 30 min before, plus a 9am "Today" list, and these follow the event if it moves. When the inbox scan finds a booking or a bill with a date, Marlo asks "Add to calendar?" with buttons. On for admins, off for others until they ask (with it off, Marlo adds events only when asked, to one calendar); each part can be switched in chat (`server/src/services/calendarSync.ts`, `calendarReminders.ts`, `calendarOffers.ts`).
- **Calendar change log and undo:** Every change Marlo makes to a calendar is recorded with the event before and after, in a log the database refuses to edit or delete (`server/src/db/calendarLog.ts`). Only deleting a whole account removes it. Entries are hash-chained, so tampering with the database file is detected. "What did you change?" lists recent changes and "undo that" reverses any one of them, including restoring deleted events. Marlo pauses after 30 calendar changes in an hour; undo still works.
- **Microsoft integration:** Outlook mail (including sending, at parity with Gmail), Microsoft Calendar, OneDrive, Teams chats, and Microsoft contacts through OAuth.
- **Multiple accounts:** Connect multiple Google and Microsoft accounts and search across them from one hub.
- **Broken connections:** When a Google or Microsoft token stops working (revoked, expired, or Google's 7-day limit while the OAuth app is in Testing mode), Marlo sends one WhatsApp message saying which mailbox it lost, says so instead of "nothing found" when a search comes back empty, and the morning briefing says it couldn't read that mailbox. Replying "reconnect" gets a one-tap link that restores the connection without rerunning setup (`server/src/services/connectionAlert.ts`).
- **Unified search:** Search email, cloud files, local files, chats, and saved documents in one place.
- **Local files:** Configure folders such as Documents or Desktop for local filename search; no OAuth connection is required.
- **WhatsApp channel:** Message Marlo through Meta's official WhatsApp Cloud API. Incoming messages are routed to the correct user by their registered phone number. New users can sign up with just a phone number and connect a mailbox later (or never). Marlo sends a holding message when a reply is slow, and can unsubscribe you from promotional senders.
- **Document capture:** Send supported images, PDFs, or Word documents through WhatsApp for extraction and later search.
- **Voice notes (optional):** With `OPENAI_API_KEY` set, a voice note sent to Marlo on WhatsApp is transcribed and handled as if typed, so commands, setup answers and "yes"/"no" work by voice. A voice note *forwarded* from another chat is treated as someone else's words: Marlo replies with the transcript and acts on nothing, and the user can then ask about it ("summarise that", "draft a reply"). Notes over 10 minutes are refused (`server/src/services/voiceNotes.ts`).
- **Briefings, alerts and reminders:** A morning briefing that talks about people rather than email subject lines, and an evening recap written the same way. Unprompted messages go through one gate (`server/src/services/attention.ts`): only urgent things interrupt (max 4 a day, quiet hours 22:00–07:00), bookings, renewals and bills become reminders at the right moment, and the rest is acknowledged in the briefing or evening recap. Emails from real people are grouped into one daily digest by default (switchable from WhatsApp). Users can mute one sender or one kind of email in chat ("stop telling me about Railway crash emails") without turning alerts off. They can also ask Marlo to keep an eye out for a topic ("tell me when Jazz Fest tickets go on sale"). Marlo flags matching new mail straight away, even if alerts are switched off. It asks every third alert whether to keep watching, and stops when told or when the user says the reason is done (`server/src/services/emailWatches.ts`). The digest leaves out anything already dealt with in chat that day. These run on the user's own timezone (see *Current limitations*).
- **Travel tools:** Record location check-ins, inspect travel history, and calculate country/Schengen/EU day counts from the check-in timeline.
- **News, weather, and markets:** Optional external information providers are available through the assistant and briefing features.
- **Places and travel times (optional):** With `GOOGLE_MAPS_API_KEY` set, the assistant finds real nearby places and driving/walking times through Google's Maps Grounding Lite MCP server. On WhatsApp it can ask for your location with a one-tap "Send location" button.
- **Flight search (optional):** With `SERPAPI_API_KEY` set, the assistant searches live Google Flights prices and availability through SerpApi (`server/src/providers/flights.ts`): it compares airlines, dates and routes, shows return options for a round trip and links to Google Flights to book. Search only, nothing is booked. At most 4 searches per message; check a live key with `npm run flights:probe` in `server/`. Kiwi.com's public flight search (`server/src/providers/kiwiFlights.ts`, no key needed) is the backup when `SERPAPI_API_KEY` is blank or a search fails, so flight search works even with no key; its results link to kiwi.com for booking. Set `KIWI_FLIGHTS=off` to turn the backup off.
- **Hotel search:** The assistant searches live hotel prices for a city or area and dates (`server/src/providers/hotels.ts`): price per night and for the whole stay, stars, guest rating, free cancellation, what each booking site charges, and links. It filters by budget, stars and free cancellation. Search only, nothing is booked. With `SERPAPI_API_KEY` set it uses Google Hotels through SerpApi, sharing the monthly search quota with flights. lastminute.com's public hotel search (`server/src/providers/lastminuteHotels.ts`, no key needed) is the backup when the key is blank or a search fails; its results link to a Booking.com search for each hotel. At most 2 searches per message; check both with `npm run hotels:probe` in `server/`. Set `LASTMINUTE_HOTELS=off` to turn the backup off.
- **Short links:** Long flight and hotel booking links (Google Flights, Google Hotels, Kiwi.com, Booking.com) are sent as short `<SERVER_URL>/go/<code>` links that redirect to the real page and last 30 days (`server/src/services/shortLinks.ts`). Google Maps place links are sent in Google's short `maps.google.com/?cid=` form, one under each place (`compactMapsUrl` in `server/src/providers/maps.ts`). On WhatsApp, a flight or hotel reply's main search link becomes a "View Google Flights" or "View Google Hotels" button under the reply (`server/src/services/linkButton.ts`).
- **How Marlo writes:** Chat replies follow a short style guide in `server/src/ai/chatVoice.ts`, sent with every message: professional, brief, answer first, no filler or emoji, and formatted for WhatsApp. Edit that file to change Marlo's tone. A user's own description of how they want Marlo to behave takes priority. Briefings and the evening recap use their own voice (`server/src/services/proactiveVoice.ts`).
- **App hand-off links:** Marlo sends links that open Uber, Lyft, Google Maps, OpenTable, Resy, Spotify, Airbnb or Booking.com already filled in, and WhatsApp chats with a message already typed (`server/src/services/appLinks.ts`); you confirm in the app. There's no setup and no API keys.
- **Phone actions (optional):** With the one-time "Marlo" Apple Shortcut installed, Marlo sends one-tap links that set alarms, timers and reminders, change Focus and phone settings, text or call from your number, run your own Shortcuts, and send your location, battery, sleep or a typed answer back (`server/src/services/phoneActions.ts`). It offers them in chat, the briefing, the evening digest and on booking reminders. Off until `MARLOWE_SHORTCUT_ICLOUD_URL` is set; see `docs/marlowe-shortcut-build-guide.md`.
- **Features page:** `/features` explains to users what Marlo can do, with example things to say. It is public (no sign-in needed), because the WhatsApp "help" reply links to it; signed-in users also see which optional tools are switched on.
- **Model routing (cost):** Most chat messages are answered by the fast, cheap model (Claude Haiku 5.5). Drafting, planning, judgement calls and "what have I missed" sweeps go to the stronger model (Claude Sonnet 5.5), and so does anything the fast model hands over, refuses, or the user pushes back on; the conversation then stays on the stronger model for a few messages. On for admin accounts only for now (`ASSISTANT_FAST_FIRST` in `server/.env.example`). Each message's cost, per model, is in the Portal's Usage tab. Code: `server/src/ai/modelRouting.ts`.
- **Business edition (UK sole traders):** Users invited as a "Business tester" (Settings → Admin → Invited testers) or switched in the Portal (Admins → Make business) get a work-focused Marlo with a simple set of books. Receipts and bills they send, invoice emails they say yes to, payment emails (Stripe, SumUp, PayPal, "invoice paid") and money mentioned in chat go into a ledger sorted into HMRC's SA103 expense categories. Model guesses always wait for the user's check, a supplier's category is remembered once confirmed, nothing is hard-deleted, and the Monday briefing gives last week's money in and out. Their WhatsApp setup asks what the business does and invites a first receipt. GBP only; tax estimates and MTD come next (`feature-to-do/business-edition-phase-c.md`). Code: `server/src/business/`, reached only through `server/src/editions/index.ts`.
- **Update announcements:** Admins can tell every Marlo user what's new from the Portal's Send Update tab: write it, send yourself a test, then send to everyone, with a count of how many went out and a retry for any that failed. People who messaged Marlo in the last 24 hours get it as a normal message; everyone else gets it through the `marlowe_whats_new` template, which is approved as a marketing message (create it once with `npm run whatsapp:templates -- 1574262347469069 --create`). Anyone can reply "stop updates" to stop them ("start updates" to turn them back on) without affecting briefings or alerts. Joyce families aren't included. Code: `server/src/services/announcements.ts`.
- **Administration:** Admin users have access to a separate portal for operational tools, logs, user administration, the waitlist of uninvited numbers (each is asked their name on WhatsApp, shown beside the number, and carried into onboarding on approval so Marlo doesn't ask again), and application health information. The Portal's Feature use tab shows what people use Marlo for: messages by area (Email, Calendar, Travel…), each tool's use, each person's main areas, and the tools and areas nobody has used. It is built from which tools each message used (names only, never message text), and admins can be left out (`server/src/services/featureUsage.ts`). Admin-only test tools include the WhatsApp Simulator (try conversations without the live number) and the Briefing Lab (`/briefing-lab`, for judging briefing drafts).

## Public website

`website/` is a small static site (Vite, GSAP, Lenis) showing what Marlo does as a conversation that plays out as you scroll, with the WhatsApp number and a QR code. The server serves it at `/` to signed-out visitors with no query string; everyone else gets the React app (the old sign-in page is at `/?app=1`). The number is set in `website/src/config.ts`; the conversation text is in `website/src/script.ts`. The root `npm run build` builds it; run it alone with `npm run dev --prefix website`.

## Joyce — family WhatsApp assistant (optional)

Joyce is a separate assistant on her own WhatsApp number that a family shares. Members can save notes, photos and documents (PDF, Word, text), pass messages to each other (sent straight away, using an approved WhatsApp template if the person hasn't messaged Joyce in the last 24 hours), set reminders (Joyce sends them when they come due) and keep a family calendar that she checks for clashes. Each family has one calendar. Once any member connects their Google Calendar, it's Google: Joyce reads and changes members' real calendars and can make a shared "Family" calendar in Google that everyone sees. Until then, Joyce keeps the calendar herself, and anyone can subscribe to it from their phone or Google Calendar with a private link. An admin can turn Joyce's own calendar off in the Joyce portal (Settings) to test Google on its own. Connecting Google needs `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` (the same Google app as Marlo), with `<SERVER_URL>/joyce/google/callback` added to that app's authorised redirect URIs. Any member of the family can search what's been saved or ask for a file back. Each family has a timezone, guessed from the phone number of whoever started it until someone tells Joyce otherwise. Someone who sends something wrong or personal can swipe-reply "delete this" within 24 hours, and Joyce removes it and everything she made from it (the family admin, whoever started the family, can do this for anyone's message; older messages need a developer, `npm run joyce:delete`). A person who uses both can link their Marlo to their family on Joyce: when they join a family, Marlo offers to connect (only to a number that has messaged Marlo itself), and nothing is shared until they say yes. Once linked, "send this to Joyce" saves a note every family member can ask Joyce for; they can see what they've shared, change the settings, or unlink (optionally removing what they shared) by telling Marlo. Marlo also spots trips in their bookings and, with their say-so, lets the family see the dates they're away (and the country, only if they choose it; never where exactly, an itinerary or anything about a booking): by default it messages them to ask about each trip, or they can share automatically or never. And Joyce can answer "do these dates work for everyone?" by asking each person's Marlo, which replies only free, busy or free except certain days, never why and without telling the person. Shared expenses are planned next. Apart from what a person deliberately hands over through that link, Joyce shares no data with Marlo: each family's data sits in its own database file, encrypted with its own key derived from `JOYCE_MASTER_KEY`. Joyce stays switched off until the `JOYCE_*` settings are filled in (see `server/.env.example`), and her number needs a WhatsApp webhook override pointing at `/webhooks/joyce` (see "Going live" in `feature-to-do/joyce-family-assistant.md`). Anyone who messages her number can start a family, so share the number only with people you trust for now. Admins have a separate Joyce portal (`/joyce-portal`, in terracotta) with requests Joyce flagged as things she couldn't do, her own to-do list, her server log lines, her API spend and her settings. Design notes: `feature-to-do/joyce-family-assistant.md`.

## Safety and privacy boundaries

- Access is **invite-only**. An administrator must invite a person's phone number before they can use the application.
- Each user's connected accounts, documents, settings, memories, phone numbers, and conversations are isolated by tenant-aware API routes.
- Marlo never sends email on its own: every email it writes is shown to the user first and only sent after they explicitly tap Send (otherwise it's saved to their Drafts).
- Phone actions never run without a tap on the user's iPhone. Texts and calls show iOS's own send/call screen. Links work once; chat links expire after 24 hours, and briefing, digest and reminder links after up to 36 hours.
- Calendar actions are limited to the user's own calendars; it does not invite other people to events.
- An iCloud app-specific password is entered only on Marlo's own connect page (never in chat), checked with Apple, and stored encrypted like OAuth tokens. The user can revoke it at any time at account.apple.com.
- Archiving email is non-destructive; messages are not deleted by the assistant.
- WhatsApp webhooks use Meta verification/signature checks, and only registered phone numbers are routed to a user's assistant.
- OAuth tokens and uploaded documents are encrypted at rest with AES-256-GCM. Keep `ENCRYPTION_KEY` (and `JOYCE_MASTER_KEY`, if Joyce is used) backed up separately: losing either makes the data it protects unrecoverable.
- Voice notes are sent to OpenAI for transcription (audio only, no name, number or chat history) when `OPENAI_API_KEY` is set. The audio isn't stored by Marlo; the transcript is kept in chat history like a typed message.
- **Not yet encrypted at rest:** WhatsApp chat history, memory facts, location check-ins, conversation summaries, text extracted from documents, and error logs. See `feature-to-do/data-safety-review.md` for the full review and next steps.

## Architecture

```text
client/   React 19 + TypeScript + Vite frontend
server/   Express + TypeScript API, OAuth providers, Claude tools, SQLite persistence
```

The server exposes the API and, after a production build, serves the compiled client from `client/dist`. The application uses SQLite for local persistence and an in-process scheduler for proactive features.

Important server areas include:

- `server/src/ai/` — Claude assistant and tool definitions
- `server/src/providers/` — Google, Microsoft, WhatsApp, local files, news, weather, and markets
- `server/src/routes/` — authentication, account, assistant, search, documents, travel, admin, portal, and webhook APIs
- `server/src/services/` — hub aggregation, briefings, alerts, reminders, documents, travel calculations, scheduling, and encryption
- `server/src/db/` — SQLite access and migrations
- `server/src/joyce/` — Joyce, the family assistant (kept separate from Marlo's data)
- `server/src/bridge/` — the only code that imports both Marlo and Joyce: the opt-in link between a person's Marlo and their family
- `client/src/pages/` — assistant, calendar, chats, files, travel, settings, onboarding, and admin portal screens

## Requirements

- Node.js with npm
- A Google OAuth application for Google features
- A Microsoft Entra/Azure OAuth application for Microsoft features (optional)
- An Anthropic API key for the assistant
- A Meta WhatsApp Cloud API application for WhatsApp (optional)

## Local development

### 1. Configure environment files

```bash
cp server/.env.example server/.env
cp client/.env.example client/.env
```

At minimum, set `ANTHROPIC_API_KEY` in `server/.env`. For Google sign-in and account connections, configure:

- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REDIRECT_URI=http://localhost:4000/auth/google/callback`

The Microsoft, WhatsApp, travel check-in, encryption, and provider settings are optional. See the comments in `server/.env.example` for the complete list and setup notes.

Generate an encryption key with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Put the resulting 64-character hexadecimal value in `ENCRYPTION_KEY`.

### 2. Install dependencies and start the app

Run the API and client in separate terminals:

```bash
# Terminal 1
cd server
npm install
npm run dev
```

```bash
# Terminal 2
cd client
npm install
npm run dev
```

Open <http://localhost:5173>. The client expects the API at `http://localhost:4000` by default; change `VITE_API_BASE` in `client/.env` if needed.

Because access is invite-only, invite a user's WhatsApp number from the server directory before they sign in:

```bash
cd server
npm run invite -- 447911123456
```

Add `--edition business` to put them on the business edition (UK sole traders) from their first message, or move an existing user with `npm run set-edition -- 447911123456 business` (or `general`). These commands only reach the database on the machine they run on. For the live app, tick "Business tester" when inviting in Settings → Admin, or use Make business / Make general on the Portal's Admins tab.

## Production build and start

The root scripts install and build both workspaces, then start the compiled server:

```bash
npm run build
npm start
```

The server listens on `PORT` (4000 by default). Set `CLIENT_URL`, `SERVER_URL`, and `NODE_ENV=production` for a deployed environment. The production server serves the built frontend and includes a `/health` endpoint for health checks.

Proactive briefings, alerts, and reminders run in-process. The server must remain running for those features to fire, so an always-on deployment is recommended.

Railway has two environments: **production** (deploys `master`) and **staging** (deploys `staging`). Staging is for Jake and Sam to test features away from WhatsApp, using the admin-only WhatsApp Simulator. It deliberately has no `WHATSAPP_TOKEN`: with the live number's settings it sends real messages from the business number that production then can't recognise when people reply (seen 2026-10-16). Don't add WhatsApp settings to staging.

## Useful commands

### Server

```bash
npm run dev              # Start the API with TypeScript watch mode
npm run build            # Compile TypeScript to dist/
npm start                # Run the compiled API
npm test                 # Run the Vitest suite
npm run eval:grounding   # Run assistant grounding evaluations
npm run invite -- PHONE  # Invite a user by phone number
npm run change-phone -- OLD NEW [--apply]  # Move an account to a new WhatsApp number (dry run without --apply)
npm run memory:audit -- PHONE [--forget 12,15]  # List remembered facts that shouldn't be in memory; forget chosen ids
# On production: railway ssh, then: cd /app/server && node dist/scripts/memoryAudit.js PHONE
npm run whatsapp:check -- <WABA_ID> --subscribe
npm run joyce:templates -- 1574262347469069           # Joyce's template approval status (--create to submit)
npm run whatsapp:templates -- 1574262347469069        # marlowe_whats_new (update announcements) approval status (--create to submit)
# Windows PowerShell drops the `--`, so npm swallows --create there. Use instead:
# npx tsx src/scripts/createMarloweTemplates.ts 1574262347469069 --create
```

### Client

```bash
npm run dev      # Start Vite development server
npm run build    # Type-check and build the frontend
npm run lint     # Run Oxlint
npm run preview  # Preview the production build
```

## OAuth redirect URLs

For local development, register these callback URLs with the relevant providers:

```text
Google:    http://localhost:4000/auth/google/callback
Microsoft: http://localhost:4000/auth/microsoft/callback
```

WhatsApp requires a publicly reachable HTTPS webhook. Configure Meta to call:

```text
https://<your-server>/webhooks/whatsapp
```

The exact WhatsApp setup, phone allowlisting, location automation examples, encryption notes, and deployment limitations are documented in `server/.env.example` and the repository's `docs/` directory.

## Repository contents

- `client/` — React/Vite frontend
- `server/` — Express/TypeScript backend
- `website/` — the public Marlo site: a landing hero, then a pinned phone in which a WhatsApp-style conversation plays as you scroll, with the number to message.
  Static Vite + TypeScript (Lenis and GSAP for the scroll). The number lives in `website/src/config.ts`.
  Run `npm run dev --prefix website`, test with `npm test --prefix website`, build with
  `npm run build --prefix website` (output in `website/dist/`).
- `docs/` — operational and integration documentation
- `changelog/` — project change history
- `feature-to-do/` — feature backlog

## Current limitations

- The application is private and invite-only; it is not currently packaged as a public SaaS.
- Proactive jobs depend on the server process and its in-process schedulers. Each scheduler step has a 3-minute deadline per user, so one stuck provider call is abandoned (and logged by name) instead of holding up everyone's briefings and alerts.
- Calendar events are placed using the user's timezone (see the timezone limitation below); if that is wrong, events land an hour or more out. Marlo's confirmation names the timezone it used.
- Email alerts are polling-based rather than provider push notifications.
- **Timezones need more work.** A user's timezone comes from their Settings pick, otherwise from the most recent shared location or travel check-in, otherwise it's guessed from their phone number's country. It doesn't follow someone who travels unless they share a location, and the phone-number guess is wrong for people living outside their number's country. Briefings, digests and reminders can arrive at the wrong local time as a result.
- Travel day calculations depend on the accuracy and frequency of location check-ins and are not legal advice.
- WhatsApp is a new assistant channel; it does not read a user's existing personal WhatsApp conversations.
- Provider availability and search results depend on the permissions and connection health of each account.
