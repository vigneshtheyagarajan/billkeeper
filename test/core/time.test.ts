/**
 * src/core/time.ts: UTC calendar arithmetic for billing periods (docs/money-and-time.md, "Time").
 * The suite runs in Pacific/Chatham (UTC+12:45/+13:45), so any local-time getter would move dates by a day.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INTERVAL_UNITS,
  type Interval,
  addDays,
  addMonthsClamped,
  anchorDayOf,
  boundary,
  completedMonths,
  daysInMonth,
  elapsedFraction,
  intervalLabel,
  isLeapYear,
  iso,
  monthKey,
  nextPeriod,
  overlapMs,
  periodContaining,
  remainingFraction,
  startOfUtcDay,
  startOfUtcMonth,
  validateInterval,
  wholeDaysBetween,
} from "../../src/core/time.js";
import { ValidationError } from "../../src/util/errors.js";
import { DAY, HOUR, MONTHLY, YEARLY, isoOf, utc } from "../helpers/index.js";

const month = (count = 1): Interval => ({ unit: "month", count });
const year = (count = 1): Interval => ({ unit: "year", count });

describe("intervals", () => {
  it("has four units", () => {
    expect(INTERVAL_UNITS).toEqual(["day", "week", "month", "year"]);
  });

  it.each([
    ["day", 1], ["day", 365], ["week", 1], ["week", 52], ["month", 1], ["month", 36], ["year", 1], ["year", 5],
  ] as const)("accepts %s x %i", (unit, count) => {
    expect(validateInterval({ unit, count })).toEqual({ unit, count });
  });

  it.each([
    ["day", 366], ["week", 53], ["month", 37], ["year", 6], ["month", 0], ["month", -1], ["month", 1.5], ["month", Number.NaN],
  ] as const)("refuses %s x %s", (unit, count) => {
    expect(() => validateInterval({ unit, count })).toThrow(ValidationError);
  });

  it("refuses unknown units", () => {
    for (const unit of ["hour", "quarter", "Month", "", "__proto__"]) {
      expect(() => validateInterval({ unit, count: 1 } as unknown as Interval), unit).toThrow(ValidationError);
    }
  });

  it("returns a clean copy without extra fields", () => {
    const input = { unit: "month", count: 3, extra: true } as unknown as Interval;
    const out = validateInterval(input);
    expect(out).toEqual({ unit: "month", count: 3 });
    expect(out).not.toBe(input);
  });

  it("labels intervals in plain words", () => {
    expect(intervalLabel(month())).toBe("every month");
    expect(intervalLabel(month(3))).toBe("every 3 months");
    expect(intervalLabel({ unit: "week", count: 2 })).toBe("every 2 weeks");
    expect(intervalLabel({ unit: "day", count: 1 })).toBe("every day");
  });
});

describe("calendar facts", () => {
  it.each([
    [2024, true], [2026, false], [2000, true], [1900, false], [2100, false], [2400, true], [1996, true],
  ])("knows whether %i is a leap year", (y, leap) => {
    expect(isLeapYear(y)).toBe(leap);
  });

  it("knows month lengths with a 0-based month index", () => {
    expect(daysInMonth(2024, 1)).toBe(29);
    expect(daysInMonth(2026, 1)).toBe(28);
    expect(daysInMonth(1900, 1)).toBe(28);
    expect(daysInMonth(2000, 1)).toBe(29);
    expect(daysInMonth(2026, 0)).toBe(31);
    expect(daysInMonth(2026, 3)).toBe(30);
    expect(daysInMonth(2026, 11)).toBe(31);
  });
});

describe("UTC day and month helpers", () => {
  // 20:00 UTC on 31 January is already 1 February in the suite's local zone.
  const lateJan31 = utc("2026-01-31T20:00:00Z");

  it("formats instants as ISO-8601 UTC", () => {
    expect(iso(lateJan31)).toBe("2026-01-31T20:00:00.000Z");
  });

  it("finds the start of the UTC day, not the local one", () => {
    expect(startOfUtcDay(lateJan31)).toBe(utc("2026-01-31T00:00:00Z"));
    expect(startOfUtcDay(utc("2026-01-31T00:00:00Z"))).toBe(utc("2026-01-31T00:00:00Z"));
    expect(startOfUtcDay(utc("2026-01-31T23:59:59.999Z"))).toBe(utc("2026-01-31T00:00:00Z"));
  });

  it("handles instants before 1970", () => {
    expect(startOfUtcDay(-1)).toBe(-DAY);
    expect(startOfUtcDay(-DAY)).toBe(-DAY);
    expect(startOfUtcDay(utc("1969-07-20T20:17:40Z"))).toBe(utc("1969-07-20T00:00:00Z"));
  });

  it("adds whole days of 24 hours", () => {
    expect(addDays(lateJan31, 1)).toBe(utc("2026-02-01T20:00:00Z"));
    expect(addDays(lateJan31, -31)).toBe(utc("2025-12-31T20:00:00Z"));
  });

  it("reads the anchor day in UTC", () => {
    expect(anchorDayOf(lateJan31)).toBe(31);
    expect(anchorDayOf(utc("2026-03-01T00:00:00Z"))).toBe(1);
  });

  it("keys and starts months in UTC", () => {
    expect(monthKey(lateJan31)).toBe("2026-01");
    expect(monthKey(utc("2026-12-31T23:59:59.999Z"))).toBe("2026-12");
    expect(startOfUtcMonth(lateJan31)).toBe(utc("2026-01-01T00:00:00Z"));
  });

  it("counts whole days, rounding partial days down", () => {
    const a = utc("2026-01-01T12:00:00Z");
    expect(wholeDaysBetween(a, a)).toBe(0);
    expect(wholeDaysBetween(a, a + DAY)).toBe(1);
    expect(wholeDaysBetween(a, a + DAY - 1)).toBe(0);
    expect(wholeDaysBetween(a, a + 2.5 * DAY)).toBe(2);
  });

  it("measures overlap of half-open ranges", () => {
    expect(overlapMs(0, 10, 5, 20)).toBe(5);
    expect(overlapMs(0, 10, 10, 20)).toBe(0); // touching is not overlapping
    expect(overlapMs(0, 10, 20, 30)).toBe(0);
    expect(overlapMs(0, 100, 10, 20)).toBe(10);
  });
});

describe("addMonthsClamped (the month-end rule)", () => {
  it("clamps to the end of shorter months (docs example)", () => {
    expect(addMonthsClamped(utc("2026-01-31T10:00:00Z"), 1)).toBe(utc("2026-02-28T10:00:00Z"));
    expect(addMonthsClamped(utc("2024-01-31T10:00:00Z"), 1)).toBe(utc("2024-02-29T10:00:00Z"));
    expect(addMonthsClamped(utc("2026-01-31T10:00:00Z"), 2)).toBe(utc("2026-03-31T10:00:00Z"));
    expect(addMonthsClamped(utc("2026-01-31T10:00:00Z"), 3)).toBe(utc("2026-04-30T10:00:00Z"));
  });

  it("keeps the time of day to the millisecond", () => {
    expect(addMonthsClamped(utc("2026-01-15T23:59:59.999Z"), 1)).toBe(utc("2026-02-15T23:59:59.999Z"));
  });

  it("crosses year ends in both directions", () => {
    expect(addMonthsClamped(utc("2025-12-31T00:00:00Z"), 2)).toBe(utc("2026-02-28T00:00:00Z"));
    expect(addMonthsClamped(utc("2026-03-31T00:00:00Z"), -1)).toBe(utc("2026-02-28T00:00:00Z"));
    expect(addMonthsClamped(utc("2026-01-15T00:00:00Z"), -13)).toBe(utc("2024-12-15T00:00:00Z"));
    expect(addMonthsClamped(utc("2026-01-15T00:00:00Z"), 0)).toBe(utc("2026-01-15T00:00:00Z"));
  });

  it("uses an explicit anchor day instead of the day of the instant it starts from", () => {
    // Feb 28 on a 31st schedule: the next month is back on the 31st, not the 28th.
    expect(addMonthsClamped(utc("2026-02-28T00:00:00Z"), 1, 31)).toBe(utc("2026-03-31T00:00:00Z"));
    expect(addMonthsClamped(utc("2026-02-28T00:00:00Z"), 1)).toBe(utc("2026-03-28T00:00:00Z"));
  });

  it("handles leap-day anchors", () => {
    expect(addMonthsClamped(utc("2024-02-29T00:00:00Z"), 12)).toBe(utc("2025-02-28T00:00:00Z"));
    expect(addMonthsClamped(utc("2024-02-29T00:00:00Z"), 48)).toBe(utc("2028-02-29T00:00:00Z"));
    expect(addMonthsClamped(utc("2096-02-29T00:00:00Z"), 48)).toBe(utc("2100-02-28T00:00:00Z")); // 2100 is not a leap year
  });
});

describe("boundary: periods are computed from the anchor", () => {
  it("returns the anchor for k = 0", () => {
    const a = utc("2026-01-31T10:00:00Z");
    for (const i of [month(), year(), { unit: "day", count: 3 }, { unit: "week", count: 2 }] as Interval[]) {
      expect(boundary(a, i, 0)).toBe(a);
    }
  });

  it("bills a 31st anchor on the last day of shorter months and returns to the 31st (docs rule)", () => {
    const anchor = utc("2026-01-31T09:00:00Z");
    const dates = Array.from({ length: 13 }, (_, k) => isoOf(boundary(anchor, MONTHLY, k)).slice(0, 10));
    expect(dates).toEqual([
      "2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31", "2026-06-30",
      "2026-07-31", "2026-08-31", "2026-09-30", "2026-10-31", "2026-11-30", "2026-12-31", "2027-01-31",
    ]);
  });

  it("does not drift the way 'previous end + 1 month' would", () => {
    const anchor = utc("2026-01-31T00:00:00Z");
    // Adding a month to Feb 28 gives Mar 28; the schedule must say Mar 31.
    expect(boundary(anchor, MONTHLY, 2)).not.toBe(addMonthsClamped(boundary(anchor, MONTHLY, 1), 1));
    expect(boundary(anchor, MONTHLY, 2)).toBe(utc("2026-03-31T00:00:00Z"));
  });

  it("steps multi-month intervals from the anchor", () => {
    const anchor = utc("2025-11-30T00:00:00Z");
    const dates = [0, 1, 2, 3].map((k) => isoOf(boundary(anchor, month(3), k)).slice(0, 10));
    expect(dates).toEqual(["2025-11-30", "2026-02-28", "2026-05-30", "2026-08-30"]);
  });

  it("keeps a leap-day yearly anchor on Feb 29 in leap years and Feb 28 otherwise", () => {
    const anchor = utc("2024-02-29T12:00:00Z");
    const dates = [1, 2, 3, 4].map((k) => isoOf(boundary(anchor, YEARLY, k)).slice(0, 10));
    expect(dates).toEqual(["2025-02-28", "2026-02-28", "2027-02-28", "2028-02-29"]);
    expect(isoOf(boundary(anchor, year(2), 2))).toBe("2028-02-29T12:00:00.000Z");
  });

  it("uses fixed lengths for days and weeks", () => {
    const a = utc("2026-03-01T00:00:00Z");
    expect(boundary(a, { unit: "day", count: 1 }, 10)).toBe(a + 10 * DAY);
    expect(boundary(a, { unit: "week", count: 2 }, 3)).toBe(a + 42 * DAY);
  });

  it("refuses a fractional period index", () => {
    expect(() => boundary(0, MONTHLY, 1.5)).toThrow(RangeError);
  });
});

describe("periodContaining and nextPeriod", () => {
  const anchor = utc("2026-01-31T09:00:00Z");

  it("puts the anchor itself in period 0", () => {
    expect(periodContaining(anchor, MONTHLY, anchor)).toEqual({ index: 0, start: anchor, end: utc("2026-02-28T09:00:00Z") });
  });

  it("treats periods as half-open [start, end)", () => {
    const end = utc("2026-02-28T09:00:00Z");
    expect(periodContaining(anchor, MONTHLY, end - 1).index).toBe(0);
    expect(periodContaining(anchor, MONTHLY, end)).toEqual({ index: 1, start: end, end: utc("2026-03-31T09:00:00Z") });
  });

  it("finds the right period many years later", () => {
    const p = periodContaining(anchor, MONTHLY, utc("2036-02-29T09:00:00Z"));
    expect(p.index).toBe(121);
    expect(isoOf(p.start)).toBe("2036-02-29T09:00:00.000Z");
    expect(isoOf(p.end)).toBe("2036-03-31T09:00:00.000Z");
  });

  it("refuses a time before the anchor", () => {
    expect(() => periodContaining(anchor, MONTHLY, anchor - 1)).toThrow(RangeError);
  });

  it("follows a period with the one starting at its end", () => {
    const first = periodContaining(anchor, MONTHLY, anchor);
    const second = nextPeriod(anchor, MONTHLY, first.end);
    expect(second).toEqual({ index: 1, start: first.end, end: utc("2026-03-31T09:00:00Z") });
  });
});

describe("fractions of a period (proration is by milliseconds)", () => {
  const start = utc("2026-02-01T00:00:00Z");
  const end = utc("2026-03-01T00:00:00Z"); // 28 days

  it("is all remaining at or before the start and nothing at or after the end", () => {
    expect(remainingFraction(start, end, start)).toEqual({ num: 28 * DAY, den: 28 * DAY });
    expect(remainingFraction(start, end, start - HOUR)).toEqual({ num: 28 * DAY, den: 28 * DAY });
    expect(remainingFraction(start, end, end)).toEqual({ num: 0, den: 28 * DAY });
    expect(remainingFraction(start, end, end + HOUR)).toEqual({ num: 0, den: 28 * DAY });
  });

  it("counts milliseconds, not days", () => {
    const at = start + 14 * DAY + 1;
    expect(remainingFraction(start, end, at)).toEqual({ num: 14 * DAY - 1, den: 28 * DAY });
    expect(elapsedFraction(start, end, at)).toEqual({ num: 14 * DAY + 1, den: 28 * DAY });
  });

  it("refuses empty or reversed periods", () => {
    expect(() => remainingFraction(start, start, start)).toThrow(RangeError);
    expect(() => remainingFraction(end, start, start)).toThrow(RangeError);
    expect(() => elapsedFraction(end, start, start)).toThrow(RangeError);
  });
});

describe("completedMonths", () => {
  it.each([
    ["2026-01-15T10:00:00Z", "2026-02-15T10:00:00Z", 1],
    ["2026-01-15T10:00:00Z", "2026-02-15T09:59:59.999Z", 0],
    ["2026-01-31T00:00:00Z", "2026-02-28T00:00:00Z", 1], // month-end clamp counts as a full month
    ["2026-01-31T00:00:00Z", "2026-02-27T23:59:59Z", 0],
    ["2026-01-15T00:00:00Z", "2027-01-15T00:00:00Z", 12],
    ["2024-02-29T00:00:00Z", "2025-02-28T00:00:00Z", 12],
    ["2026-01-15T00:00:00Z", "2026-01-15T00:00:00Z", 0],
    ["2026-03-15T00:00:00Z", "2026-01-15T00:00:00Z", 0], // backwards counts as nothing
  ])("from %s to %s is %i", (from, to, n) => {
    expect(completedMonths(utc(from), utc(to))).toBe(n);
  });
});

describe("purity", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives the same answers whatever the system clock says (nothing here reads it)", () => {
    const run = () => {
      const a = utc("2026-01-31T09:00:00Z");
      return [
        boundary(a, MONTHLY, 5), periodContaining(a, MONTHLY, a + 400 * DAY), addMonthsClamped(a, 7), completedMonths(a, a + 90 * DAY),
        startOfUtcDay(a), startOfUtcMonth(a), monthKey(a), remainingFraction(a, a + DAY, a + HOUR), anchorDayOf(a), iso(a),
      ];
    };
    vi.useFakeTimers({ now: utc("1999-12-31T23:59:59Z") });
    const first = run();
    vi.setSystemTime(utc("2087-06-01T12:00:00Z"));
    expect(run()).toEqual(first);
  });
});
