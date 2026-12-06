import { ValidationError } from "../util/errors.js";
import { DAY } from "../util/clock.js";

/** Billing time is UTC. A timestamp is milliseconds since the epoch. These helpers never read the system clock. */
export type IntervalUnit = "day" | "week" | "month" | "year";

export interface Interval {
  readonly unit: IntervalUnit;
  readonly count: number;
}

export const INTERVAL_UNITS: readonly IntervalUnit[] = ["day", "week", "month", "year"];

export function validateInterval(i: Interval): Interval {
  if (!INTERVAL_UNITS.includes(i.unit)) throw new ValidationError(`interval unit must be one of ${INTERVAL_UNITS.join(", ")}`);
  const max = i.unit === "day" ? 365 : i.unit === "week" ? 52 : i.unit === "month" ? 36 : 5;
  if (!Number.isInteger(i.count) || i.count < 1 || i.count > max) {
    throw new ValidationError(`interval count for ${i.unit} must be a whole number from 1 to ${max}`);
  }
  return { unit: i.unit, count: i.count };
}

export function intervalLabel(i: Interval): string {
  return i.count === 1 ? `every ${i.unit}` : `every ${i.count} ${i.unit}s`;
}

export function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

const DIM = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Days in a month; `month0` is 0 for January. */
export function daysInMonth(year: number, month0: number): number {
  return month0 === 1 && isLeapYear(year) ? 29 : (DIM[month0] as number);
}

export function iso(ts: number): string {
  return new Date(ts).toISOString();
}

export function startOfUtcDay(ts: number): number {
  return ts - (((ts % DAY) + DAY) % DAY);
}

export function addDays(ts: number, days: number): number {
  return ts + days * DAY;
}

/** The UTC day-of-month of `ts` (1 to 31). Subscriptions remember this so a 31st-of-the-month anchor comes back after February. */
export function anchorDayOf(ts: number): number {
  return new Date(ts).getUTCDate();
}

/**
 * `ts` moved by whole calendar months, keeping the time of day. The day-of-month is `anchorDay` clamped to the
 * length of the target month: Jan 31 + 1 month = Feb 28 (or 29), but Jan 31 + 2 months = Mar 31.
 */
export function addMonthsClamped(ts: number, months: number, anchorDay: number = anchorDayOf(ts)): number {
  const d = new Date(ts);
  const index = d.getUTCFullYear() * 12 + d.getUTCMonth() + months;
  const year = Math.floor(index / 12);
  const month0 = ((index % 12) + 12) % 12;
  const day = Math.min(anchorDay, daysInMonth(year, month0));
  return Date.UTC(year, month0, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

function unitMs(unit: "day" | "week"): number {
  return unit === "day" ? DAY : 7 * DAY;
}

/** The k-th period boundary after `anchor` (k = 0 is the anchor itself; k may be negative for fixed-length units only via the same formula). */
export function boundary(anchor: number, interval: Interval, k: number): number {
  if (!Number.isInteger(k)) throw new RangeError("boundary index must be an integer");
  switch (interval.unit) {
    case "day":
    case "week":
      return anchor + k * interval.count * unitMs(interval.unit);
    case "month":
      return addMonthsClamped(anchor, k * interval.count, anchorDayOf(anchor));
    case "year":
      return addMonthsClamped(anchor, k * interval.count * 12, anchorDayOf(anchor));
  }
}

export interface Period {
  readonly index: number;
  readonly start: number;
  readonly end: number;
}

/** The period [start, end) of this schedule that contains `at`. `at` must not be before the anchor. */
export function periodContaining(anchor: number, interval: Interval, at: number): Period {
  if (at < anchor) throw new RangeError("time is before the anchor");
  const approx = approxPeriodMs(interval);
  let k = Math.max(0, Math.floor((at - anchor) / approx));
  while (boundary(anchor, interval, k) > at) k--;
  while (boundary(anchor, interval, k + 1) <= at) k++;
  return { index: k, start: boundary(anchor, interval, k), end: boundary(anchor, interval, k + 1) };
}

function approxPeriodMs(i: Interval): number {
  switch (i.unit) {
    case "day": return i.count * DAY;
    case "week": return i.count * 7 * DAY;
    case "month": return i.count * 30 * DAY;
    case "year": return i.count * 365 * DAY;
  }
}

/** The period that follows [start, end) when the schedule is anchored at `anchor`. */
export function nextPeriod(anchor: number, interval: Interval, end: number): Period {
  return periodContaining(anchor, interval, end);
}

export interface Fraction {
  readonly num: number;
  readonly den: number;
}

/** The part of [start, end) that is still ahead at `at`, as a fraction of milliseconds. 0 at or after the end, 1 at or before the start. */
export function remainingFraction(start: number, end: number, at: number): Fraction {
  if (end <= start) throw new RangeError("a period must have a positive length");
  const den = end - start;
  const num = Math.min(den, Math.max(0, end - at));
  return { num, den };
}

export function elapsedFraction(start: number, end: number, at: number): Fraction {
  const r = remainingFraction(start, end, at);
  return { num: r.den - r.num, den: r.den };
}

export function wholeDaysBetween(a: number, b: number): number {
  return Math.floor((b - a) / DAY);
}

/** Overlap of [aStart, aEnd) and [bStart, bEnd) in ms (0 if they do not overlap). */
export function overlapMs(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

/** Months from `from` to `to` as a whole number, counting only completed months (used for tenure and reports). */
export function completedMonths(from: number, to: number): number {
  if (to < from) return 0;
  const a = new Date(from);
  const b = new Date(to);
  let months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
  if (addMonthsClamped(from, months, anchorDayOf(from)) > to) months--;
  return Math.max(0, months);
}

/** "YYYY-MM" key for the UTC month containing `ts`, used by reports. */
export function monthKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function startOfUtcMonth(ts: number): number {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}
