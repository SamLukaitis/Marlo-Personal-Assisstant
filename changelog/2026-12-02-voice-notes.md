Marlo now understands WhatsApp voice notes: speak a request instead of typing it, or forward someone's voice note to get it as text.

## Why

People were sending Marlo voice notes and getting "I can't read that message type yet" back. The
Portal's Feature use tab was counting them, and users asked for it directly (11 Nov 2026). There
were two separate wants: giving Marlo instructions by voice, and reading a long voice note from
someone else instead of listening to it.

## What changed

- **Your own voice note** is transcribed and handled exactly as if you had typed it. Everything a
  typed message can do works by voice: requests, answers to setup questions, "yes" to a question
  Marlo asked, "help". Chat history marks it `[Voice note] …`, so Marlo knows the words came from a
  transcription. Marlo is told that names, numbers and times can be misheard, so it says back the
  exact details it acted on (for example the reminder time) and asks when something is unclear.
  Emails still need a tap on Send, as before.
- **A forwarded voice note** (WhatsApp marks forwarded messages) is someone else's words, so Marlo
  replies "Voice note transcript:" with the text and does nothing else. Because the transcript is in
  the chat, you can follow up with "summarise that" or "draft a reply".
- Notes over **10 minutes** are refused with a plain message, not half-transcribed. If
  transcription fails or the note has no words, Marlo says so.
- The Portal's Feature use tab has a new **Voice notes** area: "Spoke a voice note to Marlo" and
  "Forwarded a voice note to transcribe".

## Setup

Transcription uses OpenAI (Claude can't take audio). Set `OPENAI_API_KEY` in `server/.env` locally
and in Railway's variables for production. Without it, voice notes get the old "can't listen yet"
reply and are still counted, so nothing breaks. Cost is about $0.003 per minute of audio. Only the
audio is sent to OpenAI, never the person's name, number or chat history.

## Where it lives

- `server/src/providers/transcription.ts`: the call to OpenAI.
- `server/src/services/voiceNotes.ts`: own note vs forwarded note, the length cap, error replies.
- `server/src/providers/whatsapp.ts`: voice notes are now parsed as their own `audio` message kind.
- `server/src/routes/whatsappRoutes.ts`: transcribes before the setup steps, so a spoken answer
  goes everywhere a typed one does.

Joyce still ignores voice notes; see `feature-to-do/done-voice-note-transcription.md`.
