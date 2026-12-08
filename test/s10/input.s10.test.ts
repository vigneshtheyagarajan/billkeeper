/**
 * Slice 10, item 7: BUG-4, BUG-52 and BUG-12 fixed. Times are read the same way everywhere: ISO-8601 with a zone, on
 * a real calendar day and hour (API, library parsers and command line); the manual clock reads a zone-less time as UTC.
 * This file runs in Pacific/Chatham (UTC+13:45 in January), so any local-time reading would show.
 */
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../../src/util/clock.js";
import { ValidationError } from "../../src/util/errors.js";
import { parseTimestamp } from "../../src/util/validate.js";
import { makeBilling, monthLength, serveApi, useBilling, useTempDir, utc } from "../helpers/index.js";
import { runCli } from "../s8/cli.s8.js";

describe("BUG-4: parseTimestamp checks the calendar", () => {
  it.each([
    "2026-02-29T00:00:00Z", // 2026 is a common year
    "1900-02-29T00:00:00Z", // divisible by 100, not by 400
    "2024-02-30T00:00:00Z", "2026-04-31T00:00:00Z", "2026-06-31T12:00:00Z", "2026-09-31T00:00:00+02:00", "2026-11-31T00:00:00Z",
    "2026-13-01T00:00:00Z", "2026-00-10T00:00:00Z", "2026-01-00T00:00:00Z", "2026-01-32T00:00:00Z",
    "2026-01-01T24:00:00Z", "2026-01-01T23:60:00Z", "2026-01-01T23:59:60Z", "2026-01-01T00:00:00+24:00", "2026-01-01T00:00:00+05:60",
  ])("refuses %s as not a real date", (text) => {
    expect(() => parseTimestamp(text, "t")).toThrow(ValidationError);
    expect(() => parseTimestamp(text, "t")).toThrow("t is not a real date");
  });

  it.each([
    ["2024-02-29T00:00:00Z", Date.UTC(2024, 1, 29)],
    ["2000-02-29T12:00:00Z", Date.UTC(2000, 1, 29, 12)],
    ["2026-12-31T23:59:59.999Z", Date.UTC(2026, 11, 31, 23, 59, 59, 999)],
    ["2026-01-01T00:00+14:00", Date.UTC(2025, 11, 31, 10)],
    ["2026-01-01T00:00:00-12:00", Date.UTC(2026, 0, 1, 12)],
  ])("accepts %s", (text, ms) => {
    expect(parseTimestamp(text, "t")).toBe(ms);
  });

  it("accepts every real day of 1970-2399 and refuses the day after each month's last (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1970, max: 2399 }), fc.integer({ min: 1, max: 12 }), (y, m) => {
        const p2 = (n: number) => String(n).padStart(2, "0");
        const last = monthLength(y, m);
        expect(parseTimestamp(`${y}-${p2(m)}-${p2(last)}T00:00:00Z`, "t")).toBe(Date.UTC(y, m - 1, last));
        if (last < 31) expect(() => parseTimestamp(`${y}-${p2(m)}-${p2(last + 1)}T00:00:00Z`, "t")).toThrow(ValidationError);
      }),
    );
  });

  it("reaches every route that reads a time: coupons, usage, pause, reports, exports (400 each)", async () => {
    const t = useBilling();
    const api = await serveApi(t);
    const { subscription } = await t.subscribe({ plan: { usage: { meter: "api_calls", pricing: { model: "per_unit", unitAmount: 1 } } } });
    const bad = "2026-02-30T00:00:00Z";
    const calls: Array<[string, string, unknown]> = [
      ["POST", "/v1/coupons", { code: "FEB30", kind: "percent", percentOff: "10", duration: "once", expiresAt: bad }],
      ["POST", `/v1/subscriptions/${subscription.id}/usage`, { meter: "api_calls", quantity: 1, idempotencyKey: "feb30-usage", timestamp: bad }],
      ["POST", `/v1/subscriptions/${subscription.id}/pause`, { resumesAt: bad }],
      ["GET", `/v1/reports/revenue?from=${bad}`, undefined],
      ["GET", `/v1/exports/invoices.csv?to=${bad}`, undefined],
      ["GET", `/v1/search/invoices?from=${bad}`, undefined],
    ];
    for (const [method, path, body] of calls) {
      const r = await api(method, path, body);
      expect([r.status, r.body?.error?.code], `${method} ${path}`).toEqual([400, "validation_failed"]);
    }
  });
});

describe("BUG-52: the command line reads dates and numbers like the API", () => {
  async function db() {
    const path = join(useTempDir(), "cli.db");
    const t = makeBilling({ dbPath: path, start: "2026-03-10T12:00:00Z" });
    for (let i = 0; i < 3; i++) await t.subscribe({ plan: { currency: "EUR", pricing: { model: "flat", amount: 1000 } } });
    t.close();
    return path;
  }

  it("the same instant written in UTC or with an offset gives the same report; without a zone it is refused", async () => {
    const path = await db();
    const utcRun = await runCli(["revenue", "--from", "2026-03-10T00:00:00Z", "--to", "2026-03-11T00:00:00Z"], { BILLKEEPER_DB: path });
    const offsetRun = await runCli(["revenue", "--from", "2026-03-10T13:00:00+13:00", "--to", "2026-03-10T19:00:00-05:00"], { BILLKEEPER_DB: path });
    expect(utcRun.code).toBe(0);
    expect(utcRun.out).toContain("invoices: 3");
    expect(offsetRun).toEqual(utcRun);
    expect(await runCli(["revenue", "--from", "2026-03-10T00:00:00"], { BILLKEEPER_DB: path })).toEqual({ code: 1, out: "", err: "error: not a date: 2026-03-10T00:00:00\n" });
    expect(await runCli(["revenue", "--to", "2026-02-29T00:00:00Z"], { BILLKEEPER_DB: path })).toEqual({ code: 1, out: "", err: "error: not a date: 2026-02-29T00:00:00Z\n" });
  });

  it("events --after takes a whole event number: 0 lists everything, 2 starts at event 3", async () => {
    const path = await db();
    const all = (await runCli(["events"], { BILLKEEPER_DB: path })).out.split("\n").filter(Boolean);
    const zero = (await runCli(["events", "--after", "0"], { BILLKEEPER_DB: path })).out.split("\n").filter(Boolean);
    const afterTwo = (await runCli(["events", "--after", "2"], { BILLKEEPER_DB: path })).out.split("\n").filter(Boolean);
    expect(zero).toEqual(all);
    expect(afterTwo).toEqual(all.slice(2));
    expect(Number(afterTwo[0]?.trim().split(/\s+/)[0])).toBe(3);
  });
});

describe("BUG-12: the manual clock reads a zone-less time as UTC, in every time zone", () => {
  it.each([
    ["2026-01-15T09:00:00", "2026-01-15T09:00:00Z"],
    ["2026-01-15T09:00", "2026-01-15T09:00:00Z"],
    ["2026-01-15T09:00:00.250", "2026-01-15T09:00:00.250Z"],
    ["2026-01-15", "2026-01-15T00:00:00Z"],
    ["2026-01-15T09:00:00+13:45", "2026-01-14T19:15:00Z"],
  ])("new ManualClock(%j) is %s, and so is set()", (text, iso) => {
    expect(new ManualClock(text).now()).toBe(utc(iso));
    const c = new ManualClock(0);
    c.set(text);
    expect(c.now()).toBe(utc(iso));
  });

  it("refuses text that is not ISO-8601, which Date.parse would read in local time", () => {
    for (const text of ["Jan 15 2026 09:00", "2026/01/15 09:00", "15 January 2026", "2026-01-15 09:00:00"]) {
      expect(() => new ManualClock(text), text).toThrow(RangeError);
    }
    expect(new Date(2026, 0, 15, 9).getTimezoneOffset()).not.toBe(0); // this run is not in UTC, so the check means something
  });
});
