// WhatsApp voice notes. Two cases, told apart by WhatsApp's "forwarded" flag:
//
// - The user's own voice note is an instruction. It's transcribed and handed back to
//   handleIncoming as if they had typed it, so everything a typed message can do (setup answers,
//   a "yes" to a pending question, help, ordinary chat) works by voice too. History marks it with
//   VOICE_NOTE_PREFIX (chatDispatch.handleText) so Marlo knows the words may be misheard.
// - A forwarded voice note is someone else's words, not an instruction. Marlo just sends back the
//   transcript and takes no action; the user can then ask about it ("summarise that", "draft a
//   reply") since the transcript is in history.
import { appendWhatsAppMessage, recordFeatureMessage } from "../db/store.js";
import {
  downloadWhatsAppMedia,
  type IncomingAudioMessage,
  type IncomingTextMessage,
} from "../providers/whatsapp.js";
import { isTranscriptionConfigured, transcribeAudio, MAX_AUDIO_BYTES } from "../providers/transcription.js";
import { sendTextAndRecord, sendLongTextAndRecord } from "./whatsappReply.js";
import { UNSUPPORTED_TOOL_PREFIX, VOICE_TRANSCRIPT_TOOL } from "./featureUsage.js";

// Longer notes are refused rather than cut short: a half transcript of a forwarded message reads
// as the whole thing. About 3 cents of transcription at this length.
export const MAX_VOICE_NOTE_SECONDS = 10 * 60;

export const NOT_CONFIGURED_REPLY = "I can't listen to voice notes yet — text me instead.";
export const TOO_LONG_REPLY =
  "That voice note is over 10 minutes, which is longer than I can transcribe. Send a shorter one, or type it instead.";
export const FAILED_REPLY = "I couldn't transcribe that voice note. Try sending it again, or type it instead.";
export const EMPTY_REPLY = "I couldn't hear any words in that voice note.";
export const TRANSCRIPT_HEADER = "Voice note transcript:";

// How long an Ogg Opus file is (WhatsApp voice notes are always this), read from the last page's
// granule position, which Opus counts in 48kHz samples. null for anything else, such as a
// forwarded MP3, which is then only held to the upload size limit.
export function oggOpusDurationSeconds(buf: Buffer): number | null {
  if (buf.length < 27 || buf.toString("latin1", 0, 4) !== "OggS") return null;
  if (buf.indexOf("OpusHead") < 0) return null;
  const lastPage = buf.lastIndexOf("OggS");
  if (lastPage < 0 || lastPage + 14 > buf.length) return null;
  const granule = buf.readBigInt64LE(lastPage + 6);
  if (granule <= 0n) return null;
  return Number(granule) / 48_000;
}

/**
 * Returns the transcript as a text message for handleIncoming to carry on with (the user's own
 * voice note), or null when this has already replied and there's nothing more to do (a forwarded
 * note's transcript, or an error).
 */
export async function handleVoiceNote(
  ownerId: number,
  message: IncomingAudioMessage
): Promise<IncomingTextMessage | null> {
  const { from, messageId } = message;

  if (!isTranscriptionConfigured()) {
    // Same as before voice notes were built, and still counted so the Portal shows the demand.
    console.log("whatsapp: voice note received but OPENAI_API_KEY is not set", { ownerId });
    appendWhatsAppMessage(ownerId, from, "user", "[Sent a voice note]", [messageId]);
    try {
      recordFeatureMessage(ownerId, "whatsapp", new Map([[`${UNSUPPORTED_TOOL_PREFIX}audio`, 1]]));
    } catch (err) {
      console.error("whatsapp: recording feature use failed", err);
    }
    await sendTextAndRecord(ownerId, from, NOT_CONFIGURED_REPLY);
    return null;
  }

  let transcript: string;
  try {
    const { buffer, mimeType } = await downloadWhatsAppMedia(message.mediaId);
    const seconds = oggOpusDurationSeconds(buffer);
    if (buffer.length > MAX_AUDIO_BYTES || (seconds !== null && seconds > MAX_VOICE_NOTE_SECONDS)) {
      appendWhatsAppMessage(ownerId, from, "user", "[Sent a voice note too long to transcribe]", [messageId]);
      await sendTextAndRecord(ownerId, from, TOO_LONG_REPLY);
      return null;
    }
    transcript = await transcribeAudio(buffer, message.mimeType || mimeType);
  } catch (err) {
    console.error("whatsapp: voice note transcription failed", err);
    appendWhatsAppMessage(ownerId, from, "user", "[Sent a voice note that couldn't be transcribed]", [messageId]);
    await sendTextAndRecord(ownerId, from, FAILED_REPLY);
    return null;
  }

  if (!transcript) {
    appendWhatsAppMessage(ownerId, from, "user", "[Sent a voice note with no words in it]", [messageId]);
    await sendTextAndRecord(ownerId, from, EMPTY_REPLY);
    return null;
  }

  if (message.forwarded) {
    appendWhatsAppMessage(ownerId, from, "user", "[Forwarded a voice note from another chat]", [messageId]);
    try {
      recordFeatureMessage(ownerId, "whatsapp", new Map([[VOICE_TRANSCRIPT_TOOL, 1]]));
    } catch (err) {
      console.error("whatsapp: recording feature use failed", err);
    }
    await sendLongTextAndRecord(ownerId, from, `${TRANSCRIPT_HEADER}\n\n${transcript}`);
    return null;
  }

  return {
    kind: "text",
    from,
    text: transcript,
    messageId,
    voice: true,
    ...(message.quotedMessageId ? { quotedMessageId: message.quotedMessageId } : {}),
  };
}
