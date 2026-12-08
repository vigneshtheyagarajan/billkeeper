import { StateError, ValidationError } from "../util/errors.js";
import { DAY } from "../util/clock.js";
import { asObject, fieldsOf, optBool, optEnum, optInt, optMetadata, optString, optTimestamp, reqInt, reqString } from "../util/validate.js";
import type { Plan } from "./plans.js";
import { checkPeriodCharge } from "./pricing.js";
import { PRORATION_BEHAVIORS, type ProrationBehavior } from "./proration.js";
import { boundary, periodContaining } from "./time.js";

export type SubscriptionStatus = "trialing" | "active" | "past_due" | "unpaid" | "paused" | "canceled";
export const SUBSCRIPTION_STATUSES: readonly SubscriptionStatus[] = ["trialing", "active", "past_due", "unpaid", "paused", "canceled"];

export interface Subscription {
  readonly id: string;
  readonly customerId: string;
  readonly planId: string;
  /** Seats (or units) of the plan's recurring price. At least 1. */
  readonly quantity: number;
  readonly status: SubscriptionStatus;
  /** Periods are measured from here: anchor, anchor + interval, anchor + 2 x interval, and so on. */
  readonly anchor: number;
  readonly currentPeriodStart: number;
  readonly currentPeriodEnd: number;
  readonly trialStart: number | null;
  readonly trialEnd: number | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly canceledAt: number | null;
  readonly cancelReason: string | null;
  readonly endedAt: number | null;
  readonly pausedAt: number | null;
  readonly resumesAt: number | null;
  readonly couponId: string | null;
  /** How many paid periods have been invoiced so far (the first invoice makes it 1). */
  readonly billingCycles: number;
  /** Bumped on every change; lets callers detect a concurrent edit. */
  readonly version: number;
  readonly metadata: Record<string, string>;
  readonly createdAt: number;
}

const ALLOWED: Readonly<Record<SubscriptionStatus, readonly SubscriptionStatus[]>> = {
  trialing: ["active", "past_due", "paused", "canceled", "unpaid"],
  active: ["past_due", "paused", "canceled", "unpaid"],
  past_due: ["active", "unpaid", "paused", "canceled"],
  unpaid: ["active", "canceled"],
  paused: ["active", "canceled"],
  canceled: [],
};

export function canTransition(from: SubscriptionStatus, to: SubscriptionStatus): boolean {
  return from === to || ALLOWED[from].includes(to);
}

function move(sub: Subscription, to: SubscriptionStatus, patch: Partial<Subscription> = {}): Subscription {
  if (!canTransition(sub.status, to)) {
    throw new StateError(`a ${sub.status} subscription cannot become ${to}`, { id: sub.id, from: sub.status, to });
  }
  return { ...sub, ...patch, status: to, version: sub.version + 1 };
}

function touch(sub: Subscription, patch: Partial<Subscription>): Subscription {
  return { ...sub, ...patch, version: sub.version + 1 };
}

/** Everything but "canceled" can still be billed or reactivated. */
export function isLive(sub: Subscription): boolean {
  return sub.status !== "canceled";
}

/** Customers in these states get service. */
export function hasAccess(sub: Subscription): boolean {
  return sub.status === "trialing" || sub.status === "active" || sub.status === "past_due";
}

export interface StartArgs {
  readonly id: string;
  readonly customerId: string;
  readonly plan: Plan;
  readonly quantity: number;
  readonly now: number;
  /** Trial length in days; defaults to the plan's trialDays. 0 means no trial. */
  readonly trialDays?: number;
  readonly metadata?: Record<string, string>;
  readonly couponId?: string | null;
}

export interface Started {
  readonly subscription: Subscription;
  /** The period the first invoice covers, or null while the subscription is in a free trial. */
  readonly firstInvoicePeriod: { readonly start: number; readonly end: number } | null;
}

export function startSubscription(a: StartArgs): Started {
  if (!Number.isInteger(a.quantity) || a.quantity < 1 || a.quantity > 1_000_000) throw new ValidationError("quantity must be a whole number from 1 to 1000000");
  if (!a.plan.active) throw new StateError(`plan ${a.plan.id} is not active`, { planId: a.plan.id });
  checkPeriodCharge(a.plan.pricing, a.quantity, a.plan.currency);
  const trialDays = a.trialDays ?? a.plan.trialDays;
  const base = {
    id: a.id,
    customerId: a.customerId,
    planId: a.plan.id,
    quantity: a.quantity,
    cancelAtPeriodEnd: false,
    canceledAt: null,
    cancelReason: null,
    endedAt: null,
    pausedAt: null,
    resumesAt: null,
    couponId: a.couponId ?? null,
    version: 1,
    metadata: a.metadata ?? {},
    createdAt: a.now,
  };
  if (trialDays > 0) {
    const trialEnd = a.now + trialDays * DAY;
    // The trial is its own period; billing periods are anchored where the trial ends.
    const subscription: Subscription = {
      ...base,
      status: "trialing",
      anchor: trialEnd,
      currentPeriodStart: a.now,
      currentPeriodEnd: trialEnd,
      trialStart: a.now,
      trialEnd,
      billingCycles: 0,
    };
    return { subscription, firstInvoicePeriod: null };
  }
  const end = boundary(a.now, a.plan.interval, 1);
  const subscription: Subscription = {
    ...base,
    status: "active",
    anchor: a.now,
    currentPeriodStart: a.now,
    currentPeriodEnd: end,
    trialStart: null,
    trialEnd: null,
    billingCycles: 1,
  };
  return { subscription, firstInvoicePeriod: { start: a.now, end } };
}

/** Does this subscription need an invoice, a trial ending or a cancellation applied at `now`? */
export type Due = "trial_end" | "renewal" | "end_of_term" | "resume" | null;

export function dueAt(sub: Subscription, now: number): Due {
  if (sub.status === "paused") return sub.resumesAt !== null && sub.resumesAt <= now ? "resume" : null;
  if (sub.status === "trialing") return sub.trialEnd !== null && sub.trialEnd <= now ? "trial_end" : null;
  if (sub.status === "active" || sub.status === "past_due") {
    if (sub.currentPeriodEnd > now) return null;
    return sub.cancelAtPeriodEnd ? "end_of_term" : sub.status === "active" ? "renewal" : null;
  }
  return null;
}

export interface Advance {
  readonly subscription: Subscription;
  readonly invoicePeriod: { readonly start: number; readonly end: number } | null;
  /** The period that just ended (for billing the usage that happened in it), when there was one. */
  readonly endedPeriod: { readonly start: number; readonly end: number } | null;
}

/** The trial is over: the first paid period starts at the trial's end. */
export function endTrial(sub: Subscription, plan: Plan): Advance {
  if (sub.status !== "trialing" || sub.trialEnd === null) throw new StateError("only a trialing subscription can end its trial", { id: sub.id });
  if (sub.cancelAtPeriodEnd) {
    return { subscription: move(sub, "canceled", { endedAt: sub.trialEnd, canceledAt: sub.canceledAt ?? sub.trialEnd }), invoicePeriod: null, endedPeriod: null };
  }
  const start = sub.trialEnd;
  const end = boundary(sub.anchor, plan.interval, 1);
  const next = move(sub, "active", { currentPeriodStart: start, currentPeriodEnd: end, billingCycles: 1 });
  return { subscription: next, invoicePeriod: { start, end }, endedPeriod: { start: sub.currentPeriodStart, end: start } };
}

/** The current period is over: start the next one (or end the subscription if a cancellation was scheduled). */
export function renew(sub: Subscription, plan: Plan): Advance {
  if (sub.status !== "active" && sub.status !== "past_due") throw new StateError("only an active subscription renews", { id: sub.id, status: sub.status });
  const ended = { start: sub.currentPeriodStart, end: sub.currentPeriodEnd };
  if (sub.cancelAtPeriodEnd) {
    return { subscription: move(sub, "canceled", { endedAt: sub.currentPeriodEnd, canceledAt: sub.canceledAt ?? sub.currentPeriodEnd }), invoicePeriod: null, endedPeriod: ended };
  }
  const next = periodContaining(sub.anchor, plan.interval, sub.currentPeriodEnd);
  return {
    subscription: touch(sub, { currentPeriodStart: next.start, currentPeriodEnd: next.end, billingCycles: sub.billingCycles + 1 }),
    invoicePeriod: { start: next.start, end: next.end },
    endedPeriod: ended,
  };
}

export function markPastDue(sub: Subscription): Subscription {
  return sub.status === "past_due" ? sub : move(sub, "past_due");
}

export function markUnpaid(sub: Subscription): Subscription {
  return move(sub, "unpaid");
}

/** A payment succeeded: a past-due or unpaid subscription is active again. */
export function markPaid(sub: Subscription): Subscription {
  if (sub.status === "past_due" || sub.status === "unpaid") return move(sub, "active");
  return sub;
}

export function pause(sub: Subscription, now: number, resumesAt: number | null): Subscription {
  if (sub.status === "paused") throw new StateError("the subscription is already paused", { id: sub.id });
  if (resumesAt !== null && resumesAt <= now) throw new ValidationError("resumesAt must be in the future");
  return move(sub, "paused", { pausedAt: now, resumesAt });
}

/**
 * Resume a paused subscription. Billing is re-anchored at `now`: a new period starts today and the customer is
 * invoiced for it. Trial time left when it was paused is not given back.
 */
export function resume(sub: Subscription, plan: Plan, now: number): Advance {
  if (sub.status !== "paused") throw new StateError("only a paused subscription can resume", { id: sub.id });
  const end = boundary(now, plan.interval, 1);
  const next = move(sub, "active", {
    anchor: now,
    currentPeriodStart: now,
    currentPeriodEnd: end,
    pausedAt: null,
    resumesAt: null,
    billingCycles: sub.billingCycles + 1,
    trialEnd: null,
  });
  return { subscription: next, invoicePeriod: { start: now, end }, endedPeriod: null };
}

/** Put a past-due, unpaid or canceled-at-period-end subscription back on track after the customer pays. */
export function reactivate(sub: Subscription): Subscription {
  if (sub.status === "canceled") throw new StateError("a canceled subscription cannot be reactivated; create a new one", { id: sub.id });
  // As the comment says (BUG-13): past-due and unpaid become active, and a scheduled cancellation is taken back.
  const active = sub.status === "past_due" || sub.status === "unpaid" ? move(sub, "active") : sub;
  return active.cancelAtPeriodEnd ? { ...active, cancelAtPeriodEnd: false, canceledAt: null, cancelReason: null, version: sub.version + 1 } : active;
}

export function scheduleCancel(sub: Subscription, now: number, reason: string | null): Subscription {
  if (sub.status === "canceled") throw new StateError("the subscription is already canceled", { id: sub.id });
  if (sub.cancelAtPeriodEnd) return sub;
  return touch(sub, { cancelAtPeriodEnd: true, canceledAt: now, cancelReason: reason });
}

export function unscheduleCancel(sub: Subscription): Subscription {
  if (sub.status === "canceled") throw new StateError("the subscription is already canceled", { id: sub.id });
  if (!sub.cancelAtPeriodEnd) return sub;
  return touch(sub, { cancelAtPeriodEnd: false, canceledAt: null, cancelReason: null });
}

export function cancelNow(sub: Subscription, now: number, reason: string | null): Subscription {
  if (sub.status === "canceled") throw new StateError("the subscription is already canceled", { id: sub.id });
  return move(sub, "canceled", { canceledAt: now, endedAt: now, cancelReason: reason, cancelAtPeriodEnd: false, resumesAt: null });
}

export function setCoupon(sub: Subscription, couponId: string | null): Subscription {
  return touch(sub, { couponId });
}

export interface PlanChange {
  readonly subscription: Subscription;
  /** True when the billing interval changed, so a new period starts now and the old one is credited in full. */
  readonly reanchored: boolean;
}

/**
 * Switch plan and/or quantity. When the interval is the same the current period continues (the caller prorates the
 * difference); when it differs, a new period starts now on the new interval.
 */
export function changePlan(sub: Subscription, oldPlan: Plan, newPlan: Plan, quantity: number, now: number): PlanChange {
  if (!isLive(sub)) throw new StateError("a canceled subscription cannot be changed", { id: sub.id });
  if (sub.status === "paused") throw new StateError("resume the subscription before changing it", { id: sub.id });
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1_000_000) throw new ValidationError("quantity must be a whole number from 1 to 1000000");
  if (newPlan.currency !== oldPlan.currency) throw new ValidationError("a subscription cannot change currency; start a new subscription", { from: oldPlan.currency, to: newPlan.currency });
  if (!newPlan.active && newPlan.id !== oldPlan.id) throw new StateError(`plan ${newPlan.id} is not active`);
  checkPeriodCharge(newPlan.pricing, quantity, newPlan.currency, "after the change, one period");
  const sameInterval = oldPlan.interval.unit === newPlan.interval.unit && oldPlan.interval.count === newPlan.interval.count;
  if (sameInterval || sub.status === "trialing") {
    return { subscription: touch(sub, { planId: newPlan.id, quantity }), reanchored: false };
  }
  const end = boundary(now, newPlan.interval, 1);
  return {
    subscription: touch(sub, { planId: newPlan.id, quantity, anchor: now, currentPeriodStart: now, currentPeriodEnd: end, billingCycles: sub.billingCycles + 1 }),
    reanchored: true,
  };
}

export interface CreateSubscriptionInput {
  readonly customerId: string;
  readonly planId: string;
  readonly quantity: number;
  readonly trialDays: number | undefined;
  readonly couponCode: string | null;
  readonly startAt: number | null;
  readonly metadata: Record<string, string>;
}

export function parseCreateSubscription(body: unknown): CreateSubscriptionInput {
  const o = fieldsOf(body, ["customerId", "planId", "quantity", "trialDays", "couponCode", "startAt", "metadata"]);
  return {
    customerId: reqString(o, "customerId", 60),
    planId: reqString(o, "planId", 60),
    quantity: optInt(o, "quantity", 1, 1_000_000) ?? 1,
    trialDays: optInt(o, "trialDays", 0, 365),
    couponCode: optString(o, "couponCode", 40) ?? null,
    startAt: optTimestamp(o, "startAt") ?? null,
    metadata: optMetadata(o),
  };
}

export interface ChangeSubscriptionInput {
  readonly planId: string | null;
  readonly quantity: number | null;
  readonly prorationBehavior: ProrationBehavior;
}

export function parseChangeSubscription(body: unknown): ChangeSubscriptionInput {
  const o = fieldsOf(body, ["planId", "quantity", "prorationBehavior"]);
  const planId = optString(o, "planId", 60) ?? null;
  const quantity = optInt(o, "quantity", 1, 1_000_000) ?? null;
  if (planId === null && quantity === null) throw new ValidationError("give planId, quantity or both");
  return { planId, quantity, prorationBehavior: optEnum(o, "prorationBehavior", PRORATION_BEHAVIORS) ?? "create_prorations" };
}

export interface CancelInput {
  readonly atPeriodEnd: boolean;
  readonly reason: string | null;
  /** Immediate cancellation only: credit the unused part of the paid period to the customer's balance. */
  readonly creditUnused: boolean;
}

export function parseCancel(body: unknown): CancelInput {
  const o = body === undefined || body === null ? {} : fieldsOf(body, ["atPeriodEnd", "reason", "creditUnused"]);
  const atPeriodEnd = optBool(o, "atPeriodEnd") ?? true;
  const creditUnused = optBool(o, "creditUnused") ?? false;
  if (atPeriodEnd && creditUnused) throw new ValidationError("creditUnused only applies when canceling immediately (atPeriodEnd: false)");
  return { atPeriodEnd, reason: optString(o, "reason", 200) ?? null, creditUnused };
}

export interface PauseInput {
  readonly resumesAt: number | null;
}

export function parsePause(body: unknown): PauseInput {
  const o = body === undefined || body === null ? {} : fieldsOf(body, ["resumesAt"]);
  return { resumesAt: optTimestamp(o, "resumesAt") ?? null };
}

export function parseQuantity(body: unknown): number {
  return reqInt(asObject(body), "quantity", 1, 1_000_000);
}
