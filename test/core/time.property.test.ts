/**
 * Randomized checks of the period math. The oracle (test/helpers/oracles.ts) counts days and flips months by hand and
 * never touches Date, so it cannot share a Date.UTC mistake with the code under test.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addMonthsClamped,
  anchorDayOf,
  boundary,
  completedMonths,
  daysInMonth,
  elapsedFraction,
  isLeapYear,
  monthKey,
  nextPeriod,
  overlapMs,
  periodContaining,
  remainingFraction,
  startOfUtcDay,
  startOfUtcMonth,
} from "../../src/core/time.js";
import {
  DAY,
  YEAR_MAX,
  YEAR_MIN,
  addMonthsOracle,
  civilDateArb,
  civilToMs,
  instantArb,
  intervalArb,
  isLeap,
  modernInstantArb,
  monthLength,
  msOfDayArb,
} from "../helpers/index.js";

describe("calendar facts agree with the oracle", () => {
  it("leap years and month lengths, for every year in range", () => {
    for (let y = YEAR_MIN; y <= YEAR_MAX; y++) {
      expect(isLeapYear(y), String(y)).toBe(isLeap(y));
      for (let m = 1; m <= 12; m++) expect(daysInMonth(y, m - 1), `${y}-${m}`).toBe(monthLength(y, m));
    }
  });

  it("the oracle's epoch arithmetic matches Date.UTC (a check on the oracle itself)", () => {
    fc.assert(
      fc.property(civilDateArb, msOfDayArb, (c, ms) => {
        expect(civilToMs(c, ms)).toBe(Date.UTC(c.y, c.m - 1, c.d) + ms);
      }),
    );
  });
});

describe("addMonthsClamped", () => {
  it("moves whole calendar months, clamps the anchor day and keeps the time of day", () => {
    fc.assert(
      fc.property(civilDateArb, msOfDayArb, fc.integer({ min: -600, max: 600 }), fc.integer({ min: 1, max: 31 }), (c, ms, months, anchorDay) => {
        const target = addMonthsOracle(c, months, anchorDay);
        fc.pre(target.y >= YEAR_MIN && target.y <= YEAR_MAX);
        expect(addMonthsClamped(civilToMs(c, ms), months, anchorDay)).toBe(civilToMs(target, ms));
      }),
    );
  });

  it("defaults the anchor day to the UTC day of the starting instant", () => {
    fc.assert(
      fc.property(civilDateArb, msOfDayArb, fc.integer({ min: -240, max: 240 }), (c, ms, months) => {
        const target = addMonthsOracle(c, months, c.d);
        fc.pre(target.y >= YEAR_MIN && target.y <= YEAR_MAX);
        expect(addMonthsClamped(civilToMs(c, ms), months)).toBe(civilToMs(target, ms));
      }),
    );
  });
});

describe("boundary", () => {
  it("puts month and year boundaries at anchor + k x interval, with the anchor day clamped", () => {
    fc.assert(
      fc.property(civilDateArb, msOfDayArb, intervalArb, fc.integer({ min: 0, max: 60 }), (c, ms, interval, k) => {
        fc.pre(interval.unit === "month" || interval.unit === "year");
        const months = k * interval.count * (interval.unit === "year" ? 12 : 1);
        const target = addMonthsOracle(c, months, c.d);
        fc.pre(target.y <= YEAR_MAX);
        expect(boundary(civilToMs(c, ms), interval, k)).toBe(civilToMs(target, ms));
      }),
    );
  });

  it("puts day and week boundaries at exact multiples of 24 hours", () => {
    fc.assert(
      fc.property(instantArb, intervalArb, fc.integer({ min: -200, max: 200 }), (anchor, interval, k) => {
        fc.pre(interval.unit === "day" || interval.unit === "week");
        const len = interval.count * (interval.unit === "week" ? 7 : 1) * DAY;
        expect(boundary(anchor, interval, k)).toBe(anchor + k * len);
      }),
    );
  });

  it("strictly increases with k, so periods never have zero or negative length", () => {
    fc.assert(
      fc.property(modernInstantArb, intervalArb, fc.integer({ min: 0, max: 40 }), (anchor, interval, k) => {
        expect(boundary(anchor, interval, k + 1)).toBeGreaterThan(boundary(anchor, interval, k));
      }),
    );
  });

  it("returns a month anchor's day whenever the month is long enough", () => {
    fc.assert(
      fc.property(modernInstantArb, fc.integer({ min: 1, max: 36 }), fc.integer({ min: 0, max: 50 }), (anchor, count, k) => {
        const b = new Date(boundary(anchor, { unit: "month", count }, k));
        const day = anchorDayOf(anchor);
        expect(b.getUTCDate()).toBe(Math.min(day, daysInMonth(b.getUTCFullYear(), b.getUTCMonth())));
      }),
    );
  });
});

describe("periodContaining", () => {
  it("returns the half-open period [boundary k, boundary k+1) that holds the instant", () => {
    fc.assert(
      fc.property(modernInstantArb, intervalArb, fc.integer({ min: 0, max: 30 * 365 * DAY }), (anchor, interval, offset) => {
        const at = anchor + offset;
        const p = periodContaining(anchor, interval, at);
        expect(p.index).toBeGreaterThanOrEqual(0);
        expect(p.start).toBe(boundary(anchor, interval, p.index));
        expect(p.end).toBe(boundary(anchor, interval, p.index + 1));
        expect(p.start).toBeLessThanOrEqual(at);
        expect(at).toBeLessThan(p.end);
      }),
    );
  });

  it("starts period k exactly at boundary k", () => {
    fc.assert(
      fc.property(modernInstantArb, intervalArb, fc.integer({ min: 0, max: 300 }), (anchor, interval, k) => {
        const b = boundary(anchor, interval, k);
        expect(periodContaining(anchor, interval, b).index).toBe(k);
        if (k > 0) expect(periodContaining(anchor, interval, b - 1).index).toBe(k - 1);
      }),
    );
  });
});

describe("renewal chains", () => {
  it("nextPeriod from each end tiles time with no gap, overlap or drift from the anchor", () => {
    fc.assert(
      fc.property(modernInstantArb, intervalArb, fc.integer({ min: 1, max: 48 }), (anchor, interval, renewals) => {
        let p = periodContaining(anchor, interval, anchor);
        for (let k = 1; k <= renewals; k++) {
          const next = nextPeriod(anchor, interval, p.end);
          expect(next.start).toBe(p.end);
          expect(next.index).toBe(k);
          expect(next.end).toBe(boundary(anchor, interval, k + 1));
          p = next;
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe("fractions", () => {
  it("remaining + elapsed = the whole period, each between 0 and the whole", () => {
    fc.assert(
      fc.property(modernInstantArb, fc.integer({ min: 1, max: 400 * DAY }), fc.integer({ min: -10 * DAY, max: 410 * DAY }), (start, len, off) => {
        const r = remainingFraction(start, start + len, start + off);
        const e = elapsedFraction(start, start + len, start + off);
        expect(r.den).toBe(len);
        expect(e.den).toBe(len);
        expect(r.num + e.num).toBe(len);
        expect(r.num).toBeGreaterThanOrEqual(0);
        expect(r.num).toBeLessThanOrEqual(len);
      }),
    );
  });

  it("never gives back more as time goes on", () => {
    fc.assert(
      fc.property(modernInstantArb, fc.integer({ min: 1, max: 400 * DAY }), fc.integer({ min: -DAY, max: 401 * DAY }), fc.nat({ max: 50 * DAY }), (start, len, a, step) => {
        const r1 = remainingFraction(start, start + len, start + a).num;
        const r2 = remainingFraction(start, start + len, start + a + step).num;
        expect(r2).toBeLessThanOrEqual(r1);
      }),
    );
  });

  it("overlap is symmetric and never longer than either range", () => {
    fc.assert(
      fc.property(fc.integer({ min: -1e6, max: 1e6 }), fc.nat({ max: 1e6 }), fc.integer({ min: -1e6, max: 1e6 }), fc.nat({ max: 1e6 }), (a, la, b, lb) => {
        const o = overlapMs(a, a + la, b, b + lb);
        expect(o).toBe(overlapMs(b, b + lb, a, a + la));
        expect(o).toBeGreaterThanOrEqual(0);
        expect(o).toBeLessThanOrEqual(Math.min(la, lb));
      }),
    );
  });
});

describe("completedMonths", () => {
  it("is the largest m with from + m months <= to", () => {
    fc.assert(
      fc.property(modernInstantArb, fc.integer({ min: 0, max: 20 * 365 * DAY }), (from, off) => {
        const to = from + off;
        const m = completedMonths(from, to);
        const day = anchorDayOf(from);
        expect(m).toBeGreaterThanOrEqual(0);
        expect(addMonthsClamped(from, m, day)).toBeLessThanOrEqual(to);
        expect(addMonthsClamped(from, m + 1, day)).toBeGreaterThan(to);
      }),
    );
  });
});

describe("UTC day and month starts", () => {
  it("startOfUtcDay is the midnight at or before the instant, also before 1970", () => {
    fc.assert(
      fc.property(instantArb, (t) => {
        const s = startOfUtcDay(t);
        expect(s).toBeLessThanOrEqual(t);
        expect(t - s).toBeLessThan(DAY);
        expect(((s % DAY) + DAY) % DAY).toBe(0);
        expect(startOfUtcDay(s)).toBe(s);
      }),
    );
  });

  it("startOfUtcMonth and monthKey name the UTC calendar month of the instant", () => {
    fc.assert(
      fc.property(civilDateArb, msOfDayArb, (c, ms) => {
        const t = civilToMs(c, ms);
        expect(startOfUtcMonth(t)).toBe(civilToMs({ y: c.y, m: c.m, d: 1 }, 0));
        expect(monthKey(t)).toBe(`${c.y}-${String(c.m).padStart(2, "0")}`);
        expect(anchorDayOf(t)).toBe(c.d);
      }),
    );
  });
});
