import { ValidationError } from "../util/errors.js";
import { DAY } from "../util/clock.js";
import { asObject, fieldsOf, optEnum, reqArray, reqInt } from "../util/validate.js";

/** What happens to the subscription once every retry has failed. */
export type FinalAction = "cancel" | "mark_unpaid" | "pause";
export const FINAL_ACTIONS: readonly FinalAction[] = ["cancel", "mark_unpaid", "pause"];

export interface DunningPolicy {
  /** Wait before each retry, counted from the previous failed attempt. One entry per retry. */
  readonly retryDelaysMs: readonly number[];
  readonly finalAction: FinalAction;
}

export const DEFAULT_DUNNING: DunningPolicy = {
  retryDelaysMs: [1 * DAY, 3 * DAY, 5 * DAY, 7 * DAY],
  finalAction: "mark_unpaid",
};

export function validateDunning(p: DunningPolicy): DunningPolicy {
  if (p.retryDelaysMs.length > 12) throw new ValidationError("a dunning policy may have at most 12 retries");
  for (const d of p.retryDelaysMs) {
    if (!Number.isInteger(d) || d < 60_000 || d > 90 * DAY) throw new ValidationError("each retry delay must be between one minute and 90 days");
  }
  if (!FINAL_ACTIONS.includes(p.finalAction)) throw new ValidationError(`finalAction must be one of ${FINAL_ACTIONS.join(", ")}`);
  return p;
}

export function parseDunningPolicy(body: unknown): DunningPolicy {
  const o = fieldsOf(body, ["retryDays", "finalAction"]);
  const days = reqArray(o, "retryDays", 12).map((d, i) => {
    if (typeof d !== "number" || !(d > 0)) throw new ValidationError(`retryDays[${i}] must be a positive number of days`);
    return Math.round(d * DAY);
  });
  return validateDunning({ retryDelaysMs: days, finalAction: optEnum(o, "finalAction", FINAL_ACTIONS) ?? "mark_unpaid" });
}

/** Whether a failed charge is worth retrying. Hard failures (stolen or closed cards) will not get better with time. */
export type FailureKind = "soft" | "hard";

const HARD_CODES = new Set(["card_stolen", "card_lost", "account_closed", "invalid_card", "fraudulent", "do_not_honor_permanent"]);

export function classifyFailure(code: string): FailureKind {
  return HARD_CODES.has(code) ? "hard" : "soft";
}

export type DunningDecision =
  | { readonly action: "retry"; readonly at: number; readonly attempt: number }
  | { readonly action: "give_up"; readonly final: FinalAction; readonly reason: string };

/**
 * After a failed attempt: `attemptsMade` is how many charges have been tried so far (1 after the first failure).
 * Soft failures are retried on the policy's schedule; a hard failure, or running out of retries, gives up.
 */
export function afterFailure(policy: DunningPolicy, attemptsMade: number, kind: FailureKind, failedAt: number): DunningDecision {
  if (kind === "hard") return { action: "give_up", final: policy.finalAction, reason: "the payment method was rejected permanently" };
  const delay = policy.retryDelaysMs[attemptsMade - 1];
  if (delay === undefined) return { action: "give_up", final: policy.finalAction, reason: "all retries failed" };
  return { action: "retry", at: failedAt + delay, attempt: attemptsMade + 1 };
}

export function totalRetries(policy: DunningPolicy): number {
  return policy.retryDelaysMs.length;
}

/** The moments retries are scheduled for if every one fails, given the first failure time. For previews and docs. */
export function scheduleFrom(policy: DunningPolicy, firstFailure: number): number[] {
  const out: number[] = [];
  let t = firstFailure;
  for (const d of policy.retryDelaysMs) {
    t += d;
    out.push(t);
  }
  return out;
}

export function parseRetryCount(body: unknown): number {
  return reqInt(asObject(body), "retries", 0, 12);
}
