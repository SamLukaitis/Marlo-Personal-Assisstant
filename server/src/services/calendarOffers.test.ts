import { describe, it, expect } from "vitest";
import { DateTime } from "luxon";
import { proposalFromEmail, offerText } from "./calendarOffers.js";

const zone = "Europe/London";
const now = DateTime.fromISO("2026-12-01T12:00:00", { zone }).toMillis();

describe("proposalFromEmail", () => {
  it("proposes a restaurant booking at the place's local time", () => {
    const p = proposalFromEmail(
      "reservation_confirmed",
      {
        summary: "Your table at *Dishoom*",
        calendarTitle: "Dinner at Dishoom",
        eventStart: "2026-12-04T20:00:00+00:00",
        eventTimezone: "Europe/London",
        location: "Dishoom Covent Garden",
        emailSubject: "Your booking is confirmed",
      },
      zone,
      now
    );
    expect(p?.input).toEqual({
      title: "Dinner at Dishoom",
      start: "2026-12-04T20:00:00",
      start_timezone: "Europe/London",
      location: "Dishoom Covent Garden",
      description: "From your email: Your booking is confirmed",
      origin: "email",
    });
  });

  it("keeps a flight's arrival as an exact instant in another timezone", () => {
    const p = proposalFromEmail(
      "reservation_confirmed",
      {
        summary: "x",
        calendarTitle: "Flight BA117 to New York",
        eventStart: "2026-12-10T08:25:00+00:00",
        eventEnd: "2026-12-10T11:30:00-05:00",
        eventTimezone: "Europe/London",
      },
      zone,
      now
    );
    expect(p?.input).toMatchObject({ start: "2026-12-10T08:25:00", start_timezone: "Europe/London", end: "2026-12-10T11:30:00-05:00" });
  });

  it("makes a hotel stay an all-day event from check-in to check-out", () => {
    const p = proposalFromEmail("reservation_confirmed", { summary: "x", merchant: "Hotel Arts", eventStart: "2026-12-19", eventEnd: "2026-12-22" }, zone, now);
    expect(p?.input).toMatchObject({ title: "Hotel Arts", start: "2026-12-19", end: "2026-12-22" });
  });

  it("makes a bill's due date an all-day deadline", () => {
    const p = proposalFromEmail("invoice_due", { summary: "x", merchant: "British Gas", amount: "£84", dueDate: "2026-12-15" }, zone, now);
    expect(p?.input).toMatchObject({ title: "Due: British Gas (£84)", start: "2026-12-15" });
  });

  it("offers nothing that's already over, undated, or not a booking or deadline", () => {
    expect(proposalFromEmail("reservation_confirmed", { summary: "x", merchant: "A", eventStart: "2026-11-20T19:00:00+00:00" }, zone, now)).toBeNull();
    expect(proposalFromEmail("reservation_confirmed", { summary: "x", merchant: "A" }, zone, now)).toBeNull();
    expect(proposalFromEmail("delivery_notification", { summary: "x", merchant: "A", eventStart: "2026-12-04" }, zone, now)).toBeNull();
    expect(proposalFromEmail("invoice_due", { summary: "x", merchant: "A", dueDate: "2026-11-01" }, zone, now)).toBeNull();
  });
});

describe("offerText", () => {
  const p = { input: { title: "Dinner at Dishoom", start: "x", location: "Covent Garden" }, title: "Dinner at Dishoom", emailSubject: "Booking confirmed" };

  it("says what, when, where it would go, and the email it came from", () => {
    expect(offerText(p, "Fri 4 Dec, 20:00", ["Google", "iCloud"], null)).toBe(
      "📅 Add this to Google and iCloud?\n*Dinner at Dishoom*, Fri 4 Dec, 20:00\n📍 Covent Garden\nFrom: Booking confirmed"
    );
  });

  it("mentions an event already at that time rather than deciding it's a duplicate", () => {
    expect(offerText(p, "Fri 4 Dec, 20:00", ["Google"], "Dishoom")).toContain("You already have *Dishoom* at that time");
  });
});
