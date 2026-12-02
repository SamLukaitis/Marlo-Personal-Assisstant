import { describe, it, expect, vi, beforeEach } from "vitest";

const icloud = vi.hoisted(() => ({
  icloudFindHome: vi.fn(),
  icloudListCalendars: vi.fn(),
  icloudDefaultCalendarUrl: vi.fn(),
}));
vi.mock("../providers/icloudCalendar.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/icloudCalendar.js")>()),
  ...icloud,
}));
vi.mock("./whatsappReply.js", () => ({ sendScriptedLink: vi.fn(async () => {}), sendScriptedText: vi.fn(async () => {}) }));

import { findOrCreateUserByEmail } from "../db/store.js";
import { listIcloudAccounts } from "../db/calendarStore.js";
import { IcloudAuthError } from "../providers/icloudCalendar.js";
import { createIcloudConnectToken, verifyIcloudConnectToken, completeIcloudConnect } from "./icloudConnect.js";

beforeEach(() => {
  icloud.icloudFindHome.mockReset().mockResolvedValue("https://p42-caldav.icloud.com/1/calendars/");
  icloud.icloudListCalendars.mockReset().mockResolvedValue([{ url: "https://p42-caldav.icloud.com/1/calendars/home/", name: "Home", writable: true }]);
  icloud.icloudDefaultCalendarUrl.mockReset().mockResolvedValue("https://p42-caldav.icloud.com/1/calendars/home/");
});

describe("the connect link token", () => {
  it("belongs to one user, expires after an hour, and can't be altered", () => {
    const user = findOrCreateUserByEmail(`icloud-token-${Date.now()}@example.com`);
    const issued = Date.now();
    const token = createIcloudConnectToken(user.id, issued);
    expect(verifyIcloudConnectToken(token, issued + 1000)).toBe(user.id);
    expect(verifyIcloudConnectToken(token, issued + 61 * 60 * 1000)).toBeNull();
    const [payload, sig] = token.split(".");
    const forged = Buffer.from(`${user.id + 1}.${issued + 3600000}`).toString("base64url");
    expect(verifyIcloudConnectToken(`${forged}.${sig}`)).toBeNull();
    expect(verifyIcloudConnectToken(`${payload}.x${sig.slice(1)}`)).toBeNull();
  });
});

describe("completeIcloudConnect", () => {
  it("checks the login with iCloud, stores it encrypted, and won't take the same link twice", async () => {
    const user = findOrCreateUserByEmail(`icloud-connect-${Date.now()}@example.com`);
    const token = createIcloudConnectToken(user.id);

    const outcome = await completeIcloudConnect(token, " Jake@iCloud.com ", "abcd efgh ijkl mnop");

    expect(outcome).toEqual({ ok: true, calendars: ["Home (main)"] });
    expect(icloud.icloudFindHome).toHaveBeenCalledWith({ appleId: "Jake@iCloud.com", password: "abcdefghijklmnop" });
    expect(listIcloudAccounts(user.id)).toEqual([expect.objectContaining({ appleId: "jake@icloud.com", password: "abcdefghijklmnop" })]);
    expect(verifyIcloudConnectToken(token)).toBeNull();
  });

  it("explains a rejected password without storing anything", async () => {
    const user = findOrCreateUserByEmail(`icloud-connect-bad-${Date.now()}@example.com`);
    icloud.icloudFindHome.mockRejectedValue(new IcloudAuthError());

    const outcome = await completeIcloudConnect(createIcloudConnectToken(user.id), "jake@icloud.com", "wrong");

    expect(outcome).toEqual({ ok: false, message: expect.stringContaining("app-specific password") });
    expect(listIcloudAccounts(user.id)).toEqual([]);
  });
});
