/**
 * Independent reference implementations ("oracles") used by property tests. Each one is written differently from the
 * code under test on purpose (rational arithmetic instead of remainders, day-by-day calendars instead of Date.UTC), so a
 * shared mistake is unlikely. Keep them slow and obvious; they are never used in production.
 */
import type { RoundingMode } from "../../src/core/money.js";

/** floor(n / d) for any sign of n, d > 0. */
export function floorDiv(n: bigint, d: bigint): bigint {
  const q = n / d;
  return n % d !== 0n && n < 0n ? q - 1n : q;
}

/**
 * n / d rounded with `mode`, decided by comparing the exact rational n/d against its two integer neighbours.
 * Works on 2n vs (2k+1)d comparisons, never on remainders.
 */
export function roundRational(n: bigint, d: bigint, mode: RoundingMode): bigint {
  if (d <= 0n) throw new Error("oracle needs d > 0");
  const lo = floorDiv(n, d); // lo <= n/d < lo + 1
  const hi = lo + 1n;
  if (lo * d === n) return lo;
  const positive = n > 0n;
  const towardZero = positive ? lo : hi;
  const awayFromZero = positive ? hi : lo;
  // Compare n/d with the midpoint lo + 1/2  <=>  2n vs (2lo + 1)d.
  const cmp = 2n * n - (2n * lo + 1n) * d; // < 0 closer to lo, > 0 closer to hi, 0 a tie
  const nearest = cmp < 0n ? lo : hi;
  switch (mode) {
    case "floor": return lo;
    case "ceil": return hi;
    case "down": return towardZero;
    case "up": return awayFromZero;
    case "half_up": return cmp === 0n ? awayFromZero : nearest;
    case "half_down": return cmp === 0n ? towardZero : nearest;
    case "half_even": return cmp === 0n ? (lo % 2n === 0n ? lo : hi) : nearest;
  }
}

/** Exact quota total * w / W as a fraction, for checking allocation bounds. */
export function quota(total: number, w: number, W: number): { num: bigint; den: bigint } {
  return { num: BigInt(total) * BigInt(w), den: BigInt(W) };
}

// ---------------------------------------------------------------- calendar

export function isLeap(y: number): boolean {
  if (y % 400 === 0) return true;
  if (y % 100 === 0) return false;
  return y % 4 === 0;
}

/** Month lengths written out by hand, not derived from Date. `month1` is 1-based. */
export function monthLength(y: number, month1: number): number {
  return [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month1 - 1] as number;
}

export interface CivilDate {
  readonly y: number;
  readonly m: number; // 1-12
  readonly d: number; // 1-31
}

/** Days from 1970-01-01 to a civil date, by counting whole years and months (no Date involved). */
export function daysFromEpoch(c: CivilDate): number {
  let days = 0;
  if (c.y >= 1970) {
    for (let y = 1970; y < c.y; y++) days += isLeap(y) ? 366 : 365;
  } else {
    for (let y = c.y; y < 1970; y++) days -= isLeap(y) ? 366 : 365;
  }
  for (let m = 1; m < c.m; m++) days += monthLength(c.y, m);
  return days + (c.d - 1);
}

const DAY_MS = 86_400_000;

/** Civil date + time of day (ms) -> epoch ms, without Date. */
export function civilToMs(c: CivilDate, msOfDay: number): number {
  return daysFromEpoch(c) * DAY_MS + msOfDay;
}

/**
 * The documented month rule (docs/money-and-time.md): move `months` calendar months from (y, m) and use the anchor
 * day clamped to that month's length.
 */
export function addMonthsOracle(c: CivilDate, months: number, anchorDay: number): CivilDate {
  // Step one month at a time, like flipping a wall calendar; deliberately unlike the index arithmetic in src/core/time.ts.
  let y = c.y;
  let m = c.m;
  const step = months >= 0 ? 1 : -1;
  for (let i = 0; i !== months; i += step) {
    m += step;
    if (m === 13) {
      m = 1;
      y += 1;
    } else if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  return { y, m, d: Math.min(anchorDay, monthLength(y, m)) };
}
