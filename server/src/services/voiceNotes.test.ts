import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../db/store.js", () => ({
  appendWhatsAppMessage: vi.fn(),
  recordFeatureMessage: vi.fn(),
}));
vi.mock("../providers/whatsapp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/whatsapp.js")>()),
  downloadWhatsAppMedia: vi.fn(),
}));
vi.mock("../providers/transcription.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/transcription.js")>()),
  isTranscriptionConfigured: vi.fn(),
  transcribeAudio: vi.fn(),
}));
vi.mock("./whatsappReply.js", () => ({
  sendTextAndRecord: vi.fn().mockResolvedValue(undefined),
  sendLongTextAndRecord: vi.fn().mockResolvedValue(undefined),
}));

const { appendWhatsAppMessage, recordFeatureMessage } = await import("../db/store.js");
const { downloadWhatsAppMedia } = await import("../providers/whatsapp.js");
const { isTranscriptionConfigured, transcribeAudio } = await import("../providers/transcription.js");
const { sendTextAndRecord, sendLongTextAndRecord } = await import("./whatsappReply.js");
const {
  handleVoiceNote,
  oggOpusDurationSeconds,
  NOT_CONFIGURED_REPLY,
  TOO_LONG_REPLY,
  FAILED_REPLY,
  EMPTY_REPLY,
} = await import("./voiceNotes.js");

// A minimal Ogg Opus file: a first page carrying OpusHead, then a last page whose granule position
// (48kHz samples) says how long the audio is.
function oggOpus(seconds: number): Buffer {
  const page = (granule: bigint, body: string) => {
    const header = Buffer.alloc(27);
    header.write("OggS", 0, "latin1");
    header.writeBigInt64LE(granule, 6);
    return Buffer.concat([header, Buffer.from(body, "latin1")]);
  };
  return Buffer.concat([page(0n, "OpusHead"), page(BigInt(Math.round(seconds * 48_000)), "audio")]);
}

const voiceNote = (extra: Record<string, unknown> = {}) => ({
  kind: "audio" as const,
  from: "447900000001",
  messageId: "wamid.v1",
  mediaId: "media-1",
  mimeType: "audio/ogg; codecs=opus",
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isTranscriptionConfigured).mockReturnValue(true);
  vi.mocked(downloadWhatsAppMedia).mockResolvedValue({ buffer: oggOpus(12), mimeType: "audio/ogg" });
  vi.mocked(transcribeAudio).mockResolvedValue("Remind me to call the dentist at 3pm tomorrow");
});

describe("oggOpusDurationSeconds", () => {
  it("reads the length from the last page", () => {
    expect(oggOpusDurationSeconds(oggOpus(95.5))).toBeCloseTo(95.5);
  });

  it("returns null for anything that isn't Ogg Opus", () => {
    expect(oggOpusDurationSeconds(Buffer.from("ID3 an mp3 file"))).toBeNull();
    expect(oggOpusDurationSeconds(Buffer.alloc(0))).toBeNull();
  });
});

describe("handleVoiceNote", () => {
  it("turns the user's own voice note into a text message marked as voice, without replying", async () => {
    const result = await handleVoiceNote(42, voiceNote({ quotedMessageId: "wamid.q" }));

    expect(result).toEqual({
      kind: "text",
      from: "447900000001",
      text: "Remind me to call the dentist at 3pm tomorrow",
      messageId: "wamid.v1",
      voice: true,
      quotedMessageId: "wamid.q",
    });
    expect(sendTextAndRecord).not.toHaveBeenCalled();
    expect(appendWhatsAppMessage).not.toHaveBeenCalled();
  });

  it("sends a forwarded voice note's transcript back and acts on nothing", async () => {
    vi.mocked(transcribeAudio).mockResolvedValue("Hi, it's Sarah, can you send me the invoice?");

    const result = await handleVoiceNote(42, voiceNote({ forwarded: true }));

    expect(result).toBeNull();
    expect(appendWhatsAppMessage).toHaveBeenCalledWith(
      42, "447900000001", "user", "[Forwarded a voice note from another chat]", ["wamid.v1"]
    );
    expect(sendLongTextAndRecord).toHaveBeenCalledWith(
      42, "447900000001", "Voice note transcript:\n\nHi, it's Sarah, can you send me the invoice?"
    );
    expect(recordFeatureMessage).toHaveBeenCalledWith(42, "whatsapp", new Map([["voice_transcript", 1]]));
  });

  it("refuses a note over the length cap without paying to transcribe it", async () => {
    vi.mocked(downloadWhatsAppMedia).mockResolvedValue({ buffer: oggOpus(11 * 60), mimeType: "audio/ogg" });

    expect(await handleVoiceNote(42, voiceNote())).toBeNull();
    expect(transcribeAudio).not.toHaveBeenCalled();
    expect(sendTextAndRecord).toHaveBeenCalledWith(42, "447900000001", TOO_LONG_REPLY);
  });

  it("says so plainly when transcription fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(transcribeAudio).mockRejectedValue(new Error("Transcription failed (500)"));

    expect(await handleVoiceNote(42, voiceNote())).toBeNull();
    expect(sendTextAndRecord).toHaveBeenCalledWith(42, "447900000001", FAILED_REPLY);
  });

  it("says so when the note has no words in it", async () => {
    vi.mocked(transcribeAudio).mockResolvedValue("");

    expect(await handleVoiceNote(42, voiceNote())).toBeNull();
    expect(sendTextAndRecord).toHaveBeenCalledWith(42, "447900000001", EMPTY_REPLY);
  });

  it("falls back to the old reply, still counted as demand, when no transcription key is set", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(isTranscriptionConfigured).mockReturnValue(false);

    expect(await handleVoiceNote(42, voiceNote())).toBeNull();
    expect(downloadWhatsAppMedia).not.toHaveBeenCalled();
    expect(sendTextAndRecord).toHaveBeenCalledWith(42, "447900000001", NOT_CONFIGURED_REPLY);
    expect(recordFeatureMessage).toHaveBeenCalledWith(42, "whatsapp", new Map([["unsupported:audio", 1]]));
  });
});
