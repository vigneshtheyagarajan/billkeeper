/**
 * src/core/dunning.ts: the retry schedule after a failed charge (docs/architecture.md "Dunning": soft failures are
 * retried at the policy's delays; a hard failure or the last failed retry applies the final action).
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DUNNING,
  FINAL_ACTIONS,
  afterFailure,
  classifyFailure,
  parseDunningPolicy,
  parseRetryCount,
  scheduleFrom,
  totalRetries,
  validateDunning,
} from "../../src/core/dunning.js";
import { ValidationError } from "../../src/util/errors.js";
import { DAY, MINUTE, utc } from "../helpers/index.js";

const failedAt = utc("2026-03-01T09:00:00Z");

describe("the default policy", () => {
  it("retries after 1, 3, 5 and 7 days, then marks the subscription unpaid", () => {
    expect(DEFAULT_DUNNING).toEqual({ retryDelaysMs: [1 * DAY, 3 * DAY, 5 * DAY, 7 * DAY], finalAction: "mark_unpaid" });
    expect(totalRetries(DEFAULT_DUNNING)).toBe(4);
    expect(() => validateDunning(DEFAULT_DUNNING)).not.toThrow();
  });

  it("lists the three final actions", () => {
    expect(FINAL_ACTIONS).toEqual(["cancel", "mark_unpaid", "pause"]);
  });
});

describe("validateDunning", () => {
  it("accepts no retries, twelve retries, and delays from one minute to 90 days", () => {
    expect(validateDunning({ retryDelaysMs: [], finalAction: "cancel" }).retryDelaysMs).toEqual([]);
    expect(validateDunning({ retryDelaysMs: Array.from({ length: 12 }, () => DAY), finalAction: "pause" }).retryDelaysMs).toHaveLength(12);
    expect(validateDunning({ retryDelaysMs: [MINUTE, 90 * DAY], finalAction: "mark_unpaid" }).retryDelaysMs).toEqual([MINUTE, 90 * DAY]);
  });

  it.each([
    ["thirteen retries", { retryDelaysMs: Array.from({ length: 13 }, () => DAY), finalAction: "cancel" }],
    ["a delay under a minute", { retryDelaysMs: [MINUTE - 1], finalAction: "cancel" }],
    ["a delay over 90 days", { retryDelaysMs: [90 * DAY + 1], finalAction: "cancel" }],
    ["a fractional delay", { retryDelaysMs: [MINUTE + 0.5], finalAction: "cancel" }],
    ["an unknown final action", { retryDelaysMs: [DAY], finalAction: "delete" }],
  ])("refuses %s", (_what, policy) => {
    expect(() => validateDunning(policy as never)).toThrow(ValidationError);
  });
});

describe("parseDunningPolicy", () => {
  it("reads retry delays in days, fractions allowed, and defaults the final action to mark_unpaid", () => {
    expect(parseDunningPolicy({ retryDays: [1, 2.5, 0.5] })).toEqual({ retryDelaysMs: [DAY, 2.5 * DAY, 0.5 * DAY], finalAction: "mark_unpaid" });
    expect(parseDunningPolicy({ retryDays: [], finalAction: "cancel" })).toEqual({ retryDelaysMs: [], finalAction: "cancel" });
  });

  it("rounds a fractional day to whole milliseconds", () => {
    const p = parseDunningPolicy({ retryDays: [1 / 3] });
    expect(p.retryDelaysMs).toEqual([Math.round(DAY / 3)]);
    expect(Number.isInteger(p.retryDelaysMs[0])).toBe(true);
  });

  it.each([
    ["a missing list", {}],
    ["more than twelve retries", { retryDays: Array.from({ length: 13 }, () => 1) }],
    ["zero days", { retryDays: [0] }],
    ["negative days", { retryDays: [-1] }],
    ["days as text", { retryDays: ["1"] }],
    ["NaN", { retryDays: [Number.NaN] }],
    ["a delay under a minute", { retryDays: [0.0001] }],
    ["a delay over 90 days", { retryDays: [91] }],
    ["an unknown final action", { retryDays: [1], finalAction: "delete" }],
    ["a body that is not an object", [1, 2, 3]],
  ])("refuses %s", (_what, body) => {
    expect(() => parseDunningPolicy(body)).toThrow(ValidationError);
  });

  it("reads a retry count from 0 to 12", () => {
    expect(parseRetryCount({ retries: 0 })).toBe(0);
    expect(parseRetryCount({ retries: 12 })).toBe(12);
    expect(() => parseRetryCount({ retries: 13 })).toThrow(ValidationError);
    expect(() => parseRetryCount({ retries: -1 })).toThrow(ValidationError);
    expect(() => parseRetryCount({})).toThrow(ValidationError);
  });
});

describe("classifyFailure", () => {
  it.each(["card_stolen", "card_lost", "account_closed", "invalid_card", "fraudulent", "do_not_honor_permanent"])("treats %s as hard", (code) => {
    expect(classifyFailure(code)).toBe("hard");
  });

  it.each(["insufficient_funds", "card_declined", "network_error", "processing_error", "", "CARD_STOLEN", "something_new"])("treats %j as soft", (code) => {
    expect(classifyFailure(code)).toBe("soft");
  });
});

describe("afterFailure", () => {
  it("retries a soft failure at the next delay, counted from the failed attempt", () => {
    expect(afterFailure(DEFAULT_DUNNING, 1, "soft", failedAt)).toEqual({ action: "retry", at: failedAt + 1 * DAY, attempt: 2 });
    expect(afterFailure(DEFAULT_DUNNING, 2, "soft", failedAt)).toEqual({ action: "retry", at: failedAt + 3 * DAY, attempt: 3 });
    expect(afterFailure(DEFAULT_DUNNING, 4, "soft", failedAt)).toEqual({ action: "retry", at: failedAt + 7 * DAY, attempt: 5 });
  });

  it("gives up after the last retry has failed, with the policy's final action", () => {
    expect(afterFailure(DEFAULT_DUNNING, 5, "soft", failedAt)).toEqual({ action: "give_up", final: "mark_unpaid", reason: "all retries failed" });
    expect(afterFailure({ retryDelaysMs: [DAY], finalAction: "cancel" }, 2, "soft", failedAt)).toMatchObject({ action: "give_up", final: "cancel" });
  });

  it("gives up at once on a hard failure, even with retries left", () => {
    expect(afterFailure(DEFAULT_DUNNING, 1, "hard", failedAt)).toEqual({ action: "give_up", final: "mark_unpaid", reason: "the payment method was rejected permanently" });
    expect(afterFailure({ retryDelaysMs: [DAY], finalAction: "pause" }, 1, "hard", failedAt)).toMatchObject({ action: "give_up", final: "pause" });
  });

  it("gives up on the first failure when the policy has no retries", () => {
    expect(afterFailure({ retryDelaysMs: [], finalAction: "cancel" }, 1, "soft", failedAt)).toMatchObject({ action: "give_up", final: "cancel" });
  });
});

describe("scheduleFrom", () => {
  it("adds the delays up from the first failure", () => {
    expect(scheduleFrom(DEFAULT_DUNNING, failedAt)).toEqual([failedAt + 1 * DAY, failedAt + 4 * DAY, failedAt + 9 * DAY, failedAt + 16 * DAY]);
    expect(scheduleFrom({ retryDelaysMs: [], finalAction: "cancel" }, failedAt)).toEqual([]);
  });
});
