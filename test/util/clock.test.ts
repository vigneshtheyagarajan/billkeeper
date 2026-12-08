/**
 * src/util/clock.ts: the clock abstraction. ManualClock drives the demo and every engine test; it must never move on
 * its own and must mean the same instant on every server (docs/money-and-time.md: "Nothing depends on the server's
 * time zone").
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DAY, HOUR, MINUTE, ManualClock, SystemClock } from "../../src/util/clock.js";
import { utc } from "../helpers/index.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("constants", () => {
  it("are milliseconds", () => {
    expect([MINUTE, HOUR, DAY]).toEqual([60_000, 3_600_000, 86_400_000]);
  });
});

describe("SystemClock", () => {
  it("reads the system time", () => {
    vi.useFakeTimers({ now: utc("2031-05-06T07:08:09Z") });
    expect(new SystemClock().now()).toBe(utc("2031-05-06T07:08:09Z"));
  });
});

describe("ManualClock", () => {
  it("starts at 2026-01-01 UTC by default", () => {
    expect(new ManualClock().now()).toBe(utc("2026-01-01T00:00:00Z"));
  });

  it("starts at a given instant, as epoch ms or an ISO string with a zone", () => {
    expect(new ManualClock(12345).now()).toBe(12345);
    expect(new ManualClock("2026-01-15T09:00:00Z").now()).toBe(utc("2026-01-15T09:00:00Z"));
    expect(new ManualClock("2026-01-15T10:00:00+01:00").now()).toBe(utc("2026-01-15T09:00:00Z"));
  });

  it("does not move on its own, whatever the system clock does", () => {
    vi.useFakeTimers({ now: utc("2026-06-01T00:00:00Z") });
    const c = new ManualClock("2026-01-15T09:00:00Z");
    vi.advanceTimersByTime(DAY);
    vi.setSystemTime(utc("2030-01-01T00:00:00Z"));
    expect(c.now()).toBe(utc("2026-01-15T09:00:00Z"));
  });

  it("advances forward and returns the new time", () => {
    const c = new ManualClock("2026-01-15T09:00:00Z");
    expect(c.advance(HOUR)).toBe(utc("2026-01-15T10:00:00Z"));
    expect(c.advance(0)).toBe(utc("2026-01-15T10:00:00Z"));
    expect(c.advanceDays(1.5)).toBe(utc("2026-01-16T22:00:00Z"));
    expect(c.now()).toBe(utc("2026-01-16T22:00:00Z"));
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("refuses to advance by %s and stays where it was", (ms) => {
    const c = new ManualClock(1000);
    expect(() => c.advance(ms)).toThrow(RangeError);
    expect(c.now()).toBe(1000);
  });

  it("refuses to go back with advanceDays", () => {
    expect(() => new ManualClock(0).advanceDays(-1)).toThrow(RangeError);
  });

  it("can be set to any instant, including an earlier one", () => {
    const c = new ManualClock("2026-01-15T09:00:00Z");
    c.set("2025-12-31T23:59:59Z");
    expect(c.now()).toBe(utc("2025-12-31T23:59:59Z"));
    c.set(42);
    expect(c.now()).toBe(42);
  });

  it("refuses times it cannot read, and keeps its time", () => {
    expect(() => new ManualClock("not a date")).toThrow(RangeError);
    expect(() => new ManualClock(Number.NaN)).toThrow(RangeError);
    const c = new ManualClock(5);
    expect(() => c.set("2026-13-45T00:00:00Z")).toThrow(RangeError);
    expect(() => c.set(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(c.now()).toBe(5);
  });

  // BUG-12 (docs/testing.md): a date-time string without a zone is read by Date.parse in the server's local zone, so
  // ManualClock("2026-01-15T09:00:00") is 2026-01-14T19:15Z in Pacific/Chatham and 2026-01-15T12:30Z in St. John's.
  // It should either read it as UTC or refuse it, like parseTimestamp does.
  it("BUG-12: means the same instant in every time zone for a zone-less string", () => {
    const c = new ManualClock("2026-01-15T09:00:00");
    expect(c.now()).toBe(utc("2026-01-15T09:00:00Z"));
  });
});
