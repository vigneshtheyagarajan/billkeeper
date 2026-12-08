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
export class ManualClock implements Clock {
  private t: number;

  constructor(start: number | string = Date.UTC(2026, 0, 1)) {
    this.t = typeof start === "string" ? Date.parse(start) : start;
    if (!Number.isFinite(this.t)) throw new RangeError(`not a valid time: ${String(start)}`);
  }

  now(): number {
    return this.t;
  }

  set(t: number | string): void {
    const v = typeof t === "string" ? Date.parse(t) : t;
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
