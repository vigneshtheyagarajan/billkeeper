/**
 * Randomized checks of dunning: simulate a card that keeps failing and check the decisions against the policy.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type DunningPolicy, type FailureKind, afterFailure, parseDunningPolicy, scheduleFrom, validateDunning } from "../../src/core/dunning.js";
import { DAY, MINUTE, modernInstantArb } from "../helpers/index.js";

const policyArb: fc.Arbitrary<DunningPolicy> = fc.record({
  retryDelaysMs: fc.array(fc.integer({ min: MINUTE, max: 90 * DAY }), { maxLength: 12 }),
  finalAction: fc.constantFrom("cancel", "mark_unpaid", "pause") as fc.Arbitrary<DunningPolicy["finalAction"]>,
});

describe("dunning properties", () => {
  it("a card that always fails softly is tried 1 + retries times, each retry counted from the last failure, then given up on", () => {
    fc.assert(
      fc.property(policyArb, modernInstantArb, fc.array(fc.nat({ max: 3 * DAY }), { minLength: 13, maxLength: 13 }), (policy, first, lateness) => {
        validateDunning(policy);
        let attempts = 1;
        let failedAt = first;
        const scheduled: number[] = [];
        for (;;) {
          const d = afterFailure(policy, attempts, "soft", failedAt);
          if (d.action === "give_up") {
            expect(d.final).toBe(policy.finalAction);
            break;
          }
          expect(d.attempt).toBe(attempts + 1);
          expect(d.at).toBe(failedAt + (policy.retryDelaysMs[attempts - 1] as number));
          scheduled.push(d.at);
          // The retry may run a little late (the billing loop ticks); the next delay counts from when it actually failed.
          failedAt = d.at + (lateness[attempts] as number);
          attempts += 1;
        }
        expect(attempts).toBe(policy.retryDelaysMs.length + 1);
        expect(scheduled).toHaveLength(policy.retryDelaysMs.length);
      }),
    );
  });

  it("retries run exactly on scheduleFrom's dates when each one fails on time", () => {
    fc.assert(
      fc.property(policyArb, modernInstantArb, (policy, first) => {
        const times: number[] = [];
        let at = first;
        for (let attempt = 1; ; attempt++) {
          const d = afterFailure(policy, attempt, "soft", at);
          if (d.action === "give_up") break;
          times.push(d.at);
          at = d.at;
        }
        expect(times).toEqual(scheduleFrom(policy, first));
      }),
    );
  });

  it("a hard failure always gives up, whatever attempt it is", () => {
    fc.assert(
      fc.property(policyArb, fc.integer({ min: 1, max: 20 }), modernInstantArb, (policy, attempt, at) => {
        expect(afterFailure(policy, attempt, "hard" as FailureKind, at)).toMatchObject({ action: "give_up", final: policy.finalAction });
      }),
    );
  });

  it("a policy written in days reads back as the same delays in milliseconds", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 90 }), { maxLength: 12 }), (days) => {
        expect(parseDunningPolicy({ retryDays: days }).retryDelaysMs).toEqual(days.map((d) => d * DAY));
      }),
    );
  });
});
