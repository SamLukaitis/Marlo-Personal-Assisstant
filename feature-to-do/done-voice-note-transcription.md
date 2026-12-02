# Understand WhatsApp voice notes

Users send voice notes and ask Marlo to transcribe or act on them (unmet request, 11 Nov 2026).
Today anything that isn't text, a photo, a document or a location gets a fixed "I can't read that
yet" reply (`routes/whatsappRoutes.ts`). The Portal's Feature use tab counts how often this
happens, which says how much demand there is.

## What's needed

- Download the audio from Meta (the media download code for photos already does this).
- Transcribe it. Claude doesn't take audio, so this needs a speech-to-text service, which is a new
  provider, a new key and a new cost per minute. Pick one and check where it processes audio before
  sending users' voice to it.
- Treat the transcript as if the user had typed it, and keep a line in chat history saying it was
  a voice note, so Marlo can say "in your voice note you said…".

## Things to watch

- Length: cap what gets transcribed (a few minutes) and say so when a note is longer.
- A transcript can be wrong. For anything with a consequence (sending an email, a reminder time),
  Marlo should repeat back what it understood before acting.
- Forwarded voice notes from other people are someone else's words, not the user's instructions.

## Done (2 Dec 2026)

Built as described above; see `changelog/2026-12-02-voice-notes.md`. Choices made:

- **Provider:** OpenAI `gpt-4o-mini-transcribe` (`providers/transcription.ts`), about $0.003 a
  minute. Audio is processed in the US. OpenAI says API data isn't used for training and may be
  kept up to 30 days for abuse monitoring. Swapping provider means changing that one file.
- **Length cap:** 10 minutes, read from the voice note's own Ogg header before anything is sent
  for transcription. Longer notes get a plain "too long" reply, never a partial transcript.
- **Repeat-back:** emails already need a tap on Send. For reminders and calendar events Marlo acts
  and says the exact time/date it understood, and asks when something is garbled, rather than
  always asking first (one extra round trip per voice command).
- **Forwarded notes:** transcript only, never acted on.

Still open: Joyce ignores voice notes. Her WhatsApp code is separate (`joyce/whatsapp.ts`) but could
reuse `providers/transcription.ts`.
