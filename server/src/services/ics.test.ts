import { describe, it, expect } from "vitest";
import { buildIcs, parseIcs, updateVEvent, unfold, fold } from "./ics.js";

const zone = "Europe/London";

describe("buildIcs / parseIcs round trip", () => {
  it("writes a timed event in UTC with its alarms, and reads it back", () => {
    const ics = buildIcs(
      {
        uid: "ABC@marlo",
        title: "Dinner, with Sam; 8pm",
        start: "2026-12-04T20:00:00",
        end: "2026-12-04T22:00:00",
        startTimeZone: zone,
        endTimeZone: zone,
        location: "Dishoom\nCovent Garden",
        triggers: ["TRIGGER:-PT30M", "TRIGGER:-PT15M"],
      },
      Date.UTC(2026, 11, 1)
    );
    expect(ics).toContain("DTSTART:20261204T200000Z");
    expect(ics).toContain("SUMMARY:Dinner\\, with Sam\\; 8pm");
    const [e] = parseIcs(ics, zone);
    expect(e).toMatchObject({
      uid: "ABC@marlo",
      title: "Dinner, with Sam; 8pm",
      start: "2026-12-04T20:00:00Z",
      end: "2026-12-04T22:00:00Z",
      allDay: false,
      location: "Dishoom\nCovent Garden",
      alertMinutes: [30, 15],
      recurring: false,
    });
  });

  it("writes an all-day event as dates", () => {
    const ics = buildIcs({ uid: "x", title: "Ibiza", start: "2026-12-19", end: "2026-12-23", allDay: true, triggers: ["TRIGGER:PT9H"] });
    expect(ics).toContain("DTSTART;VALUE=DATE:20261219");
    const [e] = parseIcs(ics, zone);
    expect(e).toMatchObject({ start: "2026-12-19", end: "2026-12-23", allDay: true, alertMinutes: [-540] });
  });
});

describe("parseIcs on what Apple sends", () => {
  it("reads TZID times, folded lines, and an expanded repeating event's occurrences", () => {
    const text = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:weekly-1",
      "DTSTART;TZID=America/New_York:20261207T090000",
      "DTEND;TZID=America/New_York:20261207T093000",
      "RECURRENCE-ID:20261207T140000Z",
      "SUMMARY:Stand-up with a very long title that Apple will fold across more than one line ",
      " because it is long",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const [e] = parseIcs(text, zone);
    expect(e.start).toBe("2026-12-07T09:00:00-05:00");
    expect(e.title).toBe("Stand-up with a very long title that Apple will fold across more than one line because it is long");
    expect(e.recurring).toBe(true);
    expect(e.recurrenceId).toBe("20261207T140000Z");
  });

  it("works out the end from DURATION when there's no DTEND", () => {
    const text = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:d\r\nDTSTART:20261204T100000Z\r\nDURATION:PT45M\r\nSUMMARY:Call\r\nEND:VEVENT\r\nEND:VCALENDAR";
    expect(parseIcs(text, zone)[0].end).toBe("2026-12-04T10:45:00Z");
  });
});

describe("updateVEvent", () => {
  const original = [
    "BEGIN:VCALENDAR",
    "PRODID:-//Apple Inc.//iPhone//EN",
    "BEGIN:VEVENT",
    "UID:apple-1",
    "DTSTAMP:20261101T000000Z",
    "DTSTART;TZID=Europe/London:20261204T200000",
    "DTEND;TZID=Europe/London:20261204T210000",
    "SUMMARY:Dinner",
    "X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC",
    "SEQUENCE:2",
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    "TRIGGER:-PT10M",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  it("moves the event and keeps Apple's own properties and alarms", () => {
    const out = updateVEvent(original, { start: "2026-12-05T19:00:00Z", end: "2026-12-05T20:00:00Z" });
    if ("error" in out) throw new Error(out.error);
    expect(out.ics).toContain("X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC");
    expect(out.ics).toContain("SEQUENCE:3");
    const [e] = parseIcs(out.ics, zone);
    expect(e).toMatchObject({ title: "Dinner", start: "2026-12-05T19:00:00Z", alertMinutes: [10] });
  });

  it("replaces every alarm when new alerts are given", () => {
    const out = updateVEvent(original, { triggers: ["TRIGGER:-PT1H", "TRIGGER:-PT30M"] });
    if ("error" in out) throw new Error(out.error);
    expect(parseIcs(out.ics, zone)[0].alertMinutes).toEqual([60, 30]);
  });

  it("refuses a repeating event rather than risk moving the whole series", () => {
    const repeating = original.replace("SEQUENCE:2", "SEQUENCE:2\r\nRRULE:FREQ=WEEKLY");
    expect(updateVEvent(repeating, { title: "x" })).toHaveProperty("error");
  });
});

describe("line folding", () => {
  it("folds long lines and unfolds them back", () => {
    const line = `DESCRIPTION:${"é".repeat(100)}`;
    const folded = fold(line);
    expect(folded.split("\r\n").every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
    expect(unfold(folded)).toEqual([line]);
  });
});
