/**
 * Randomized walks through the subscription state machine: whatever sequence of operations is attempted, every change
 * is an allowed transition with a version one higher, every refusal is a StateError or ValidationError, and the
 * subscription stays internally consistent.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Subscription,
  canTransition,
  cancelNow,
  changePlan,
  endTrial,
  markPaid,
  markPastDue,
  markUnpaid,
  pause,
  renew,
  resume,
  scheduleCancel,
  startSubscription,
  unscheduleCancel,
} from "../../src/core/subscription.js";
import { boundary } from "../../src/core/time.js";
import { StateError, ValidationError } from "../../src/util/errors.js";
import { DAY, YEARLY, intervalArb, modernInstantArb, planFixture } from "../helpers/index.js";

const monthly = planFixture({ id: "plan_m" });
const yearly = planFixture({ id: "plan_y", interval: YEARLY });

type Op = (s: Subscription, now: number) => Subscription;
const OPS: Record<string, Op> = {
  markPastDue: (s) => markPastDue(s),
  markUnpaid: (s) => markUnpaid(s),
  markPaid: (s) => markPaid(s),
  pause: (s, now) => pause(s, now, null),
  pauseUntil: (s, now) => pause(s, now, now + 3 * DAY),
  resume: (s, now) => resume(s, monthly, now).subscription,
  scheduleCancel: (s, now) => scheduleCancel(s, now, "walk"),
  unscheduleCancel: (s) => unscheduleCancel(s),
  cancelNow: (s, now) => cancelNow(s, now, "walk"),
  endTrial: (s) => endTrial(s, s.planId === yearly.id ? yearly : monthly).subscription,
  renew: (s) => renew(s, s.planId === yearly.id ? yearly : monthly).subscription,
  toYearly: (s, now) => changePlan(s, s.planId === yearly.id ? yearly : monthly, yearly, 1, now).subscription,
  toMonthly: (s, now) => changePlan(s, s.planId === yearly.id ? yearly : monthly, monthly, 2, now).subscription,
};

function consistent(s: Subscription): void {
  expect(s.currentPeriodEnd).toBeGreaterThan(s.currentPeriodStart);
  if (s.status === "canceled") expect(s.endedAt).not.toBeNull();
  else expect(s.endedAt).toBeNull();
  if (s.status === "trialing") expect(s.trialEnd).not.toBeNull();
  if (s.status === "paused") expect(s.pausedAt).not.toBeNull();
  if (s.cancelAtPeriodEnd) expect(s.canceledAt).not.toBeNull();
  expect(Number.isInteger(s.quantity) && s.quantity >= 1).toBe(true);
}

describe("state machine walks", () => {
  it("only ever makes allowed transitions, one version at a time, and stays consistent", () => {
    fc.assert(
      fc.property(
        modernInstantArb, fc.boolean(),
        fc.array(fc.tuple(fc.constantFrom(...Object.keys(OPS)), fc.integer({ min: 0, max: 40 * DAY })), { minLength: 1, maxLength: 40 }),
        (start, trial, steps) => {
          let s = startSubscription({ id: "sub_w", customerId: "cus_w", plan: planFixture({ id: "plan_m", trialDays: trial ? 14 : 0 }), quantity: 1, now: start }).subscription;
          let now = start;
          consistent(s);
          for (const [name, wait] of steps) {
            now += wait;
            let next: Subscription;
            try {
              next = (OPS[name] as Op)(s, now);
            } catch (e) {
              expect(e instanceof StateError || e instanceof ValidationError).toBe(true);
              continue;
            }
            if (next === s) continue;
            expect(canTransition(s.status, next.status)).toBe(true);
            expect(next.version).toBe(s.version + 1);
            expect(next.id).toBe(s.id);
            expect(next.createdAt).toBe(s.createdAt);
            consistent(next);
            s = next;
          }
        },
      ),
    );
  });
});

describe("renewal chains", () => {
  it("renewing N times gives contiguous periods on the anchor's schedule and counts N more cycles", () => {
    fc.assert(
      fc.property(modernInstantArb, intervalArb, fc.integer({ min: 1, max: 30 }), (start, interval, n) => {
        const plan = planFixture({ interval });
        let s = startSubscription({ id: "s", customerId: "c", plan, quantity: 1, now: start }).subscription;
        for (let k = 1; k <= n; k++) {
          const adv = renew(s, plan);
          expect(adv.invoicePeriod?.start).toBe(s.currentPeriodEnd);
          expect(adv.subscription.currentPeriodStart).toBe(boundary(start, interval, k));
          expect(adv.subscription.currentPeriodEnd).toBe(boundary(start, interval, k + 1));
          s = adv.subscription;
        }
        expect(s.billingCycles).toBe(1 + n);
      }),
      { numRuns: 100 },
    );
  });
});
