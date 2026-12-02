// Just enough iCalendar (RFC 5545) to read and write events on iCloud over CalDAV. Pure — no I/O.
//
// Writing: Marlo writes timed events in UTC (DTSTART:...Z) so no VTIMEZONE block is needed, and
// all-day events as plain dates. Alerts are VALARMs built by eventAlerts.ts.
//
// Editing someone else's event: updateVEvent changes only the properties it was asked to change
// and leaves everything else in the file (attendees, URLs, Apple's own X- properties) as it was.
import { DateTime, IANAZone } from "luxon";
import { parseIcalTrigger } from "./eventAlerts.js";

export interface IcsEvent {
  uid: string;
  title: string;
  // Zoned ISO for a timed event, "YYYY-MM-DD" for all-day (end exclusive) — same as CalendarEvent.
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  description?: string;
  // Minutes before the start each VALARM fires (negative = after the start, all-day only).
  alertMinutes: number[];
  recurring: boolean;
  // Set on one occurrence of a repeating event that the server expanded.
  recurrenceId?: string;
}

export interface IcsWriteInput {
  uid: string;
  title: string;
  start: string; // exact instant (Z/offset) or local clock time + startTimeZone, or YYYY-MM-DD
  end: string;
  startTimeZone?: string;
  endTimeZone?: string;
  allDay?: boolean;
  location?: string;
  description?: string;
  triggers?: string[]; // from eventAlerts.icalTriggers; undefined = leave alarms alone (update)
}

// ---- reading ---------------------------------------------------------------------------------

// RFC 5545 §3.1: a line starting with a space or tab continues the previous one.
export function unfold(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n").filter((l) => l.length > 0);
}

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
  raw: string;
}

function parseProp(line: string): Prop {
  // The value starts at the first colon that isn't inside a quoted parameter value.
  let inQuote = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuote = !inQuote;
    else if (ch === ":" && !inQuote) {
      colon = i;
      break;
    }
  }
  const head = colon >= 0 ? line.slice(0, colon) : line;
  const value = colon >= 0 ? line.slice(colon + 1) : "";
  const [name, ...paramParts] = head.split(";");
  const params: Record<string, string> = {};
  for (const p of paramParts) {
    const eq = p.indexOf("=");
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: name.toUpperCase(), params, value, raw: line };
}

export function unescapeText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_m, ch: string) => (ch === "n" || ch === "N" ? "\n" : ch));
}

export function escapeText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

// A DTSTART/DTEND value into the CalendarEvent form. Floating times (no Z, no TZID) and TZIDs
// that aren't IANA names (rare from Apple) are read in the user's own zone.
function readTime(prop: Prop, homeZone: string): { iso: string; allDay: boolean; ms: number } | null {
  const v = prop.value.trim();
  if (prop.params.VALUE === "DATE" || /^\d{8}$/.test(v)) {
    const d = DateTime.fromFormat(v.slice(0, 8), "yyyyLLdd", { zone: homeZone });
    return d.isValid ? { iso: d.toISODate()!, allDay: true, ms: d.toMillis() } : null;
  }
  const utc = v.endsWith("Z");
  const tzid = prop.params.TZID;
  const zone = utc ? "utc" : tzid && IANAZone.isValidZone(tzid) ? tzid : homeZone;
  const d = DateTime.fromFormat(v.replace(/Z$/, ""), "yyyyLLdd'T'HHmmss", { zone });
  if (!d.isValid) return null;
  return { iso: d.toISO({ suppressMilliseconds: true })!, allDay: false, ms: d.toMillis() };
}

function blocks(lines: string[], name: string): string[][] {
  const out: string[][] = [];
  let current: string[] | null = null;
  let depth = 0;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === `BEGIN:${name}`) {
      if (depth === 0) current = [];
      depth++;
    }
    if (current) current.push(line);
    if (upper === `END:${name}`) {
      depth--;
      if (depth === 0 && current) {
        out.push(current);
        current = null;
      }
    }
  }
  return out;
}

// Every VEVENT in a calendar object. A repeating event expanded by the server comes back as one
// VEVENT per occurrence, each with a RECURRENCE-ID.
export function parseIcs(text: string, homeZone: string): IcsEvent[] {
  const lines = unfold(text);
  const events: IcsEvent[] = [];
  for (const block of blocks(lines, "VEVENT")) {
    const alarmLines = new Set<number>();
    let inAlarm = false;
    block.forEach((l, i) => {
      const u = l.toUpperCase();
      if (u === "BEGIN:VALARM") inAlarm = true;
      if (inAlarm) alarmLines.add(i);
      if (u === "END:VALARM") inAlarm = false;
    });
    const props = block.filter((_l, i) => !alarmLines.has(i)).map(parseProp);
    const get = (n: string) => props.find((p) => p.name === n);
    const dtstart = get("DTSTART");
    if (!dtstart) continue;
    const start = readTime(dtstart, homeZone);
    if (!start) continue;
    const dtend = get("DTEND");
    let end = dtend ? readTime(dtend, homeZone) : null;
    if (!end) {
      const duration = get("DURATION")?.value;
      const minutes = duration ? -(parseIcalTrigger(`TRIGGER:${duration}`, 0) ?? 0) : 0;
      if (start.allDay) {
        const next = DateTime.fromISO(start.iso, { zone: homeZone }).plus({ days: Math.max(1, Math.round(minutes / 1440)) });
        end = { iso: next.toISODate()!, allDay: true, ms: next.toMillis() };
      } else {
        const at = DateTime.fromMillis(start.ms + minutes * 60_000, { zone: "utc" });
        end = { iso: at.toISO({ suppressMilliseconds: true })!, allDay: false, ms: at.toMillis() };
      }
    }
    const alertMinutes: number[] = [];
    for (const alarm of blocks(block, "VALARM")) {
      const trigger = alarm.find((l) => l.toUpperCase().startsWith("TRIGGER"));
      const m = trigger ? parseIcalTrigger(trigger, start.ms) : null;
      if (m !== null) alertMinutes.push(m);
    }
    const summary = get("SUMMARY");
    const location = get("LOCATION");
    const description = get("DESCRIPTION");
    const recurrenceId = get("RECURRENCE-ID");
    events.push({
      uid: get("UID")?.value.trim() ?? "",
      title: summary ? unescapeText(summary.value) || "(untitled)" : "(untitled)",
      start: start.iso,
      end: end.iso,
      allDay: start.allDay,
      ...(location?.value ? { location: unescapeText(location.value) } : {}),
      ...(description?.value ? { description: unescapeText(description.value) } : {}),
      alertMinutes,
      recurring: !!get("RRULE") || !!recurrenceId,
      ...(recurrenceId ? { recurrenceId: recurrenceId.value } : {}),
    });
  }
  return events;
}

// ---- writing ---------------------------------------------------------------------------------

function utcStamp(ms: number): string {
  return DateTime.fromMillis(ms, { zone: "utc" }).toFormat("yyyyLLdd'T'HHmmss'Z'");
}

function instantOf(value: string, zone: string | undefined): number | null {
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(value);
  const d = hasZone ? DateTime.fromISO(value, { setZone: true }) : DateTime.fromISO(value, { zone: zone ?? "utc" });
  return d.isValid ? d.toMillis() : null;
}

function timeLines(input: Pick<IcsWriteInput, "start" | "end" | "startTimeZone" | "endTimeZone" | "allDay">): string[] {
  if (input.allDay) {
    return [`DTSTART;VALUE=DATE:${input.start.replace(/-/g, "")}`, `DTEND;VALUE=DATE:${input.end.replace(/-/g, "")}`];
  }
  const s = instantOf(input.start, input.startTimeZone);
  const e = instantOf(input.end, input.endTimeZone ?? input.startTimeZone);
  if (s === null || e === null) throw new Error("ics: unreadable event time");
  return [`DTSTART:${utcStamp(s)}`, `DTEND:${utcStamp(e)}`];
}

function alarmBlock(trigger: string, title: string): string[] {
  return ["BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escapeText(title)}`, trigger, "END:VALARM"];
}

// RFC 5545 §3.1: lines longer than 75 octets are folded.
export function fold(line: string): string {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch, "utf8");
    const limit = parts.length === 0 ? 75 : 74;
    if (currentBytes + size > limit) {
      parts.push(current);
      current = "";
      currentBytes = 0;
    }
    current += ch;
    currentBytes += size;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

export function buildIcs(input: IcsWriteInput, now = Date.now()): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Marlo//Calendar//EN",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    `UID:${input.uid}`,
    `DTSTAMP:${utcStamp(now)}`,
    ...timeLines(input),
    `SUMMARY:${escapeText(input.title)}`,
    ...(input.location ? [`LOCATION:${escapeText(input.location)}`] : []),
    ...(input.description ? [`DESCRIPTION:${escapeText(input.description)}`] : []),
    ...(input.triggers ?? []).flatMap((t) => alarmBlock(t, input.title)),
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return lines.map(fold).join("\r\n") + "\r\n";
}

// Changes an existing calendar object in place. Only the fields present in `changes` are touched;
// `triggers` replaces every VALARM when given. Refuses repeating events: changing one occurrence
// over CalDAV means writing exceptions into the series, and a mistake there moves every week's
// meeting — the user is told to do it in the Calendar app instead.
export function updateVEvent(
  original: string,
  changes: Partial<IcsWriteInput>,
  now = Date.now()
): { ics: string } | { error: string } {
  const lines = unfold(original);
  const vevents = blocks(lines, "VEVENT");
  if (vevents.length !== 1) return { error: "This is a repeating event. Change it in the Calendar app on your phone." };
  if (vevents[0].some((l) => /^RRULE[:;]/i.test(l) || /^RECURRENCE-ID[:;]/i.test(l))) {
    return { error: "This is a repeating event. Change it in the Calendar app on your phone." };
  }
  const startIdx = lines.findIndex((l) => l.toUpperCase() === "BEGIN:VEVENT");
  const endIdx = lines.findIndex((l, i) => i > startIdx && l.toUpperCase() === "END:VEVENT");
  const body = lines.slice(startIdx + 1, endIdx);

  // Split the body into the event's own properties and its alarm blocks.
  const own: string[] = [];
  const alarms: string[][] = [];
  let currentAlarm: string[] | null = null;
  for (const l of body) {
    const u = l.toUpperCase();
    if (u === "BEGIN:VALARM") currentAlarm = [];
    if (currentAlarm) currentAlarm.push(l);
    else own.push(l);
    if (u === "END:VALARM" && currentAlarm) {
      alarms.push(currentAlarm);
      currentAlarm = null;
    }
  }

  const drop = new Set<string>(["DTSTAMP", "LAST-MODIFIED"]);
  const add: string[] = [`DTSTAMP:${utcStamp(now)}`, `LAST-MODIFIED:${utcStamp(now)}`];
  if (changes.title !== undefined) {
    drop.add("SUMMARY");
    add.push(`SUMMARY:${escapeText(changes.title)}`);
  }
  if (changes.location !== undefined) {
    drop.add("LOCATION");
    if (changes.location) add.push(`LOCATION:${escapeText(changes.location)}`);
  }
  if (changes.description !== undefined) {
    drop.add("DESCRIPTION");
    if (changes.description) add.push(`DESCRIPTION:${escapeText(changes.description)}`);
  }
  if (changes.start !== undefined && changes.end !== undefined) {
    drop.add("DTSTART");
    drop.add("DTEND");
    drop.add("DURATION");
    add.push(...timeLines(changes as IcsWriteInput));
  } else if (changes.start !== undefined || changes.end !== undefined) {
    return { error: "ics: start and end must change together" };
  }
  const sequence = own.map(parseProp).find((p) => p.name === "SEQUENCE");
  drop.add("SEQUENCE");
  add.push(`SEQUENCE:${(Number(sequence?.value) || 0) + 1}`);

  const kept = own.filter((l) => !drop.has(parseProp(l).name));
  const title = changes.title ?? unescapeText(own.map(parseProp).find((p) => p.name === "SUMMARY")?.value ?? "");
  const newAlarms = changes.triggers ? changes.triggers.map((t) => alarmBlock(t, title)) : alarms;
  const rebuilt = [...lines.slice(0, startIdx + 1), ...kept, ...add, ...newAlarms.flat(), ...lines.slice(endIdx)];
  return { ics: rebuilt.map(fold).join("\r\n") + "\r\n" };
}
