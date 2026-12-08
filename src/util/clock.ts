/** Source of "now", in milliseconds since the Unix epoch (UTC). Everything time-dependent takes one of these. */
export interface Clock {
  now(): number;
}

/** The real clock (`Date.now()`). */
export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }
}

/** A clock you move by hand: for the demo command, simulations and anything that must not wait in real time. */
/**
 * Reads an ISO-8601 date or date-time. One without a zone is read as UTC, not in the machine's local zone, so the same
 * text means the same instant everywhere (BUG-12); other formats give NaN.
 */
function parseClockTime(text: string): number {
  const m = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(text);
  if (!m) return Number.NaN;
  return Date.parse(m[1] !== undefined && m[4] === undefined ? `${text}Z` : text);
}

/** A clock you set and move by hand, for tests, demos and replays. Starts at the given time (milliseconds, or an ISO-8601 text). */
export class ManualClock implements Clock {
  private t: number;

  constructor(start: number | string = Date.UTC(2026, 0, 1)) {
    this.t = typeof start === "string" ? parseClockTime(start) : start;
    if (!Number.isFinite(this.t)) throw new RangeError(`not a valid time: ${String(start)}`);
  }

  now(): number {
    return this.t;
  }

  set(t: number | string): void {
    const v = typeof t === "string" ? parseClockTime(t) : t;
    if (!Number.isFinite(v)) throw new RangeError(`not a valid time: ${String(t)}`);
    this.t = v;
  }

  advance(ms: number): number {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError("a clock can only move forward");
    this.t += ms;
    return this.t;
  }

  advanceDays(days: number): number {
    return this.advance(days * 86_400_000);
  }
}

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
