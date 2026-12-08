import type { Coupon } from "../src/core/discounts.js";
import type { Plan } from "../src/core/plans.js";
import { type ChangeCatalog, type ScheduledChange, buildScheduledChange, parseScheduleChange } from "../src/core/schedule.js";
import { type Subscription, startSubscription } from "../src/core/subscription.js";

/** 09:00 UTC on the given day (month is 1-based). The anchor's time of day is kept on every boundary. */
export function at(year: number, month: number, day: number, hour = 9): number {
  return Date.UTC(year, month - 1, day, hour);
}

function plan(id: string, amount: number, extra: Partial<Plan> = {}): Plan {
  return {
    id,
    name: id,
    currency: "USD",
    interval: { unit: "month", count: 1 },
    pricing: { model: "flat", amount },
    usage: null,
    trialDays: 0,
    active: true,
    metadata: {},
    createdAt: 0,
    ...extra,
  };
}

export const basic = plan("plan_basic", 3000);
export const pro = plan("plan_pro", 6000);
export const seats = plan("plan_seats", 0, { pricing: { model: "per_unit", unitAmount: 1000 } });
export const proYearly = plan("plan_pro_yearly", 60000, { interval: { unit: "year", count: 1 } });
export const euro = plan("plan_euro", 3000, { currency: "EUR" });
export const retired = plan("plan_retired", 2000, { active: false });

export function coupon(id: string, code: string, extra: Partial<Coupon> = {}): Coupon {
  return {
    id,
    code,
    name: code,
    kind: "percent",
    percentPpm: 200_000,
    amountOff: null,
    currency: null,
    duration: "forever",
    durationInvoices: null,
    maxRedemptions: null,
    redeemedCount: 0,
    expiresAt: null,
    appliesToPlans: null,
    minSubtotal: 0,
    active: true,
    createdAt: 0,
    ...extra,
  };
}

export const save20 = coupon("cpn_save20", "SAVE20");

export function catalog(plans: readonly Plan[] = [basic, pro, seats, proYearly, euro, retired], coupons: readonly Coupon[] = [save20]): ChangeCatalog {
  const p = new Map(plans.map((x) => [x.id, x]));
  const c = new Map(coupons.map((x) => [x.id, x]));
  return { plan: (id) => p.get(id), coupon: (id) => c.get(id) };
}

/** An active subscription started 31 Jan 2025 09:00 UTC: periods end 28 Feb, 31 Mar, 30 Apr, 31 May... */
export function jan31(planOf: Plan = basic, quantity = 1): Subscription {
  return startSubscription({ id: "sub_jan31", customerId: "cus_1", plan: planOf, quantity, now: at(2025, 1, 31), trialDays: 0 }).subscription;
}

let seq = 0;

/** Parse and validate a request the way the API will, with an explicit "now" and the given pending changes. */
export function schedule(
  sub: Subscription,
  body: Record<string, unknown>,
  now: number,
  existing: readonly ScheduledChange[] = [],
  plans: readonly Plan[] = [basic, pro, seats, proYearly, euro, retired],
  coupons: readonly Coupon[] = [save20],
): ScheduledChange {
  const input = parseScheduleChange(body);
  const find = (id: string): Plan => {
    const p = plans.find((x) => x.id === id);
    if (!p) throw new Error(`fixture has no plan ${id}`);
    return p;
  };
  seq += 1;
  return buildScheduledChange({
    id: `sch_test${String(seq).padStart(12, "0")}`,
    subscription: sub,
    existing,
    input,
    now,
    currentPlan: find(sub.planId),
    targetPlan: input.planId === null ? null : find(input.planId),
    coupon: input.couponCode === null ? null : (coupons.find((c) => c.code === input.couponCode) ?? null),
  });
}
