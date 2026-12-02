// Speech-to-text for WhatsApp voice notes (services/voiceNotes.ts). Claude can't take audio, so
// this goes to OpenAI's transcription endpoint. Only the audio goes out, never the person's name,
// number or chat history.

const TRANSCRIBE_URL = "https://api.openai.com/v1/audio/transcriptions";
const DEFAULT_MODEL = "gpt-4o-mini-transcribe";
// OpenAI's upload limit. A WhatsApp voice note is roughly 1MB for 4 minutes, so only a very long
// forwarded one gets near it.
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export function isTranscriptionConfigured(): boolean {
  return !!process.env.OPENAI_API_KEY;
}

// The endpoint works out the format from the file name, so it needs a real extension. WhatsApp
// voice notes are "audio/ogg; codecs=opus"; forwarded audio files can be any of these.
function filenameFor(mimeType: string): string {
  const base = mimeType.split(";")[0].trim().toLowerCase();
  const ext: Record<string, string> = {
    "audio/ogg": "ogg",
    "audio/opus": "ogg",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/mp4": "m4a",
    "audio/m4a": "m4a",
    "audio/x-m4a": "m4a",
    "audio/aac": "m4a",
    "audio/amr": "amr",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/webm": "webm",
  };
  return `voice.${ext[base] ?? "ogg"}`;
}

export async function transcribeAudio(buffer: Buffer, mimeType: string): Promise<string> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is not set");
  if (buffer.length > MAX_AUDIO_BYTES) throw new Error(`audio too large (${buffer.length} bytes)`);

  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(buffer)], { type: mimeType }), filenameFor(mimeType));
  form.append("model", process.env.TRANSCRIPTION_MODEL || DEFAULT_MODEL);
  form.append("response_format", "json");

  const res = await fetch(TRANSCRIBE_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    throw new Error(`Transcription failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { text?: string };
  return (data.text ?? "").trim();
}
