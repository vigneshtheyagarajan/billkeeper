/**
 * src/core/subscription.ts: the subscription state machine (docs/architecture.md "Subscription states"), its periods
 * (docs/money-and-time.md: a trial is its own period; periods are counted from the anchor) and its input parsers.
 * Every state change and every refused one is listed explicitly below.
 */
import { describe, expect, it } from "vitest";
import {
  SUBSCRIPTION_STATUSES,
  type Subscription,
  type SubscriptionStatus,
  canTransition,
  cancelNow,
  changePlan,
  dueAt,
  endTrial,
  hasAccess,
  isLive,
  markPaid,
  markPastDue,
  markUnpaid,
  parseCancel,
  parseChangeSubscription,
  parseCreateSubscription,
  parsePause,
  parseQuantity,
  pause,
  reactivate,
  renew,
  resume,
  scheduleCancel,
  setCoupon,
  startSubscription,
  unscheduleCancel,
} from "../../src/core/subscription.js";
import { StateError, ValidationError } from "../../src/util/errors.js";
import { DAY, MONTHLY, YEARLY, isoOf, planFixture, subscriptionIn, utc } from "../helpers/index.js";

const plan = planFixture({ id: "plan_basic" });
const t0 = utc("2026-01-15T09:30:00Z");

/** The documented state machine, written out by hand. `from === to` is always allowed. */
const ALLOWED: Record<SubscriptionStatus, SubscriptionStatus[]> = {
  trialing: ["active", "past_due", "paused", "canceled", "unpaid"],
  active: ["past_due", "paused", "canceled", "unpaid"],
  past_due: ["active", "unpaid", "paused", "canceled"],
  unpaid: ["active", "canceled"],
  paused: ["active", "canceled"],
  canceled: [],
};

describe("the state machine", () => {
  it("has six statuses", () => {
    expect(SUBSCRIPTION_STATUSES).toEqual(["trialing", "active", "past_due", "unpaid", "paused", "canceled"]);
  });

  for (const from of SUBSCRIPTION_STATUSES) {
    for (const to of SUBSCRIPTION_STATUSES) {
      const allowed = from === to || ALLOWED[from].includes(to);
      it(`${allowed ? "allows" : "refuses"} ${from} -> ${to}`, () => {
        expect(canTransition(from, to)).toBe(allowed);
      });
    }
  }

  it("never goes back to trialing and never leaves canceled", () => {
    for (const s of SUBSCRIPTION_STATUSES) {
      if (s !== "trialing") expect(canTransition(s, "trialing")).toBe(false);
      if (s !== "canceled") expect(canTransition("canceled", s)).toBe(false);
    }
  });

  it.each([
    ["trialing", true, true], ["active", true, true], ["past_due", true, true], ["unpaid", true, false], ["paused", true, false], ["canceled", false, false],
  ] as const)("a %s subscription is live: %s; has access: %s", (status, live, access) => {
    const s = subscriptionIn(status);
    expect(isLive(s)).toBe(live);
    expect(hasAccess(s)).toBe(access);
  });
});

describe("startSubscription", () => {
  it("starts a paid subscription now, anchored now, with its first invoice period", () => {
    const { subscription, firstInvoicePeriod } = startSubscription({ id: "sub_1", customerId: "cus_1", plan, quantity: 3, now: t0 });
    expect(subscription).toEqual({
      id: "sub_1", customerId: "cus_1", planId: "plan_basic", quantity: 3, status: "active", anchor: t0, currentPeriodStart: t0,
      currentPeriodEnd: utc("2026-02-15T09:30:00Z"), trialStart: null, trialEnd: null, cancelAtPeriodEnd: false, canceledAt: null,
      cancelReason: null, endedAt: null, pausedAt: null, resumesAt: null, couponId: null, billingCycles: 1, version: 1, metadata: {}, createdAt: t0,
    });
    expect(firstInvoicePeriod).toEqual({ start: t0, end: utc("2026-02-15T09:30:00Z") });
  });

  it("makes a trial its own period, anchors billing at its end, and issues no invoice", () => {
    const trialPlan = planFixture({ trialDays: 14 });
    const { subscription, firstInvoicePeriod } = startSubscription({ id: "sub_1", customerId: "cus_1", plan: trialPlan, quantity: 1, now: t0 });
    const end = t0 + 14 * DAY;
    expect(subscription).toMatchObject({ status: "trialing", anchor: end, currentPeriodStart: t0, currentPeriodEnd: end, trialStart: t0, trialEnd: end, billingCycles: 0 });
    expect(firstInvoicePeriod).toBeNull();
  });

  it("lets the caller override the plan's trial, including to none", () => {
    const trialPlan = planFixture({ trialDays: 14 });
    expect(startSubscription({ id: "s", customerId: "c", plan: trialPlan, quantity: 1, now: t0, trialDays: 0 }).subscription.status).toBe("active");
    expect(startSubscription({ id: "s", customerId: "c", plan, quantity: 1, now: t0, trialDays: 3 }).subscription.trialEnd).toBe(t0 + 3 * DAY);
  });

  it("keeps the coupon and metadata it was given", () => {
    const { subscription } = startSubscription({ id: "s", customerId: "c", plan, quantity: 1, now: t0, couponId: "cpn_1", metadata: { crm: "9" } });
    expect([subscription.couponId, subscription.metadata]).toEqual(["cpn_1", { crm: "9" }]);
  });

  it("starts a 31st-of-the-month subscription on the month-end schedule", () => {
    const jan31 = utc("2026-01-31T10:00:00Z");
    expect(isoOf(startSubscription({ id: "s", customerId: "c", plan, quantity: 1, now: jan31 }).subscription.currentPeriodEnd)).toBe("2026-02-28T10:00:00.000Z");
  });

  it.each([0, -1, 1.5, 1_000_001])("refuses quantity %s", (quantity) => {
    expect(() => startSubscription({ id: "s", customerId: "c", plan, quantity, now: t0 })).toThrow(ValidationError);
  });

  it("refuses an inactive plan", () => {
    expect(() => startSubscription({ id: "s", customerId: "c", plan: planFixture({ active: false }), quantity: 1, now: t0 })).toThrow(StateError);
  });
});

describe("dueAt: what a billing run must do", () => {
  const active = subscriptionIn("active");
  const end = active.currentPeriodEnd;

  it("renews an active subscription at the end of its period, not before", () => {
    expect(dueAt(active, end - 1)).toBeNull();
    expect(dueAt(active, end)).toBe("renewal");
    expect(dueAt(active, end + 40 * DAY)).toBe("renewal");
  });

  it("ends the term instead when a cancellation is scheduled, also for a past-due subscription", () => {
    expect(dueAt({ ...active, cancelAtPeriodEnd: true }, end)).toBe("end_of_term");
    expect(dueAt({ ...active, status: "past_due", cancelAtPeriodEnd: true }, end)).toBe("end_of_term");
  });

  it("does not renew a past-due subscription", () => {
    expect(dueAt({ ...active, status: "past_due" }, end + DAY)).toBeNull();
  });

  it("ends a trial at its end", () => {
    const trial = subscriptionIn("trialing");
    expect(dueAt(trial, (trial.trialEnd as number) - 1)).toBeNull();
    expect(dueAt(trial, trial.trialEnd as number)).toBe("trial_end");
  });

  it("resumes a paused subscription at resumesAt, and never without one", () => {
    const paused = subscriptionIn("paused", { resumesAt: t0 + 10 * DAY });
    expect(dueAt(paused, t0 + 10 * DAY - 1)).toBeNull();
    expect(dueAt(paused, t0 + 10 * DAY)).toBe("resume");
    expect(dueAt(subscriptionIn("paused"), t0 + 1000 * DAY)).toBeNull();
  });

  it("has nothing to do for unpaid or canceled subscriptions", () => {
    expect(dueAt(subscriptionIn("unpaid"), end + 400 * DAY)).toBeNull();
    expect(dueAt(subscriptionIn("canceled"), end + 400 * DAY)).toBeNull();
  });
});

describe("endTrial", () => {
  const trial = subscriptionIn("trialing");
  const trialEnd = trial.trialEnd as number;

  it("starts the first paid period at the end of the trial", () => {
    // The trial ends on 29 January; one month later is clamped to 28 February (2026 is not a leap year).
    const adv = endTrial(trial, plan);
    expect(isoOf(trialEnd)).toBe("2026-01-29T09:30:00.000Z");
    expect(adv.subscription).toMatchObject({ status: "active", currentPeriodStart: trialEnd, currentPeriodEnd: utc("2026-02-28T09:30:00Z"), billingCycles: 1, version: trial.version + 1 });
    expect(adv.invoicePeriod).toEqual({ start: trialEnd, end: utc("2026-02-28T09:30:00Z") });
    expect(adv.endedPeriod).toEqual({ start: trial.currentPeriodStart, end: trialEnd });
  });

  it("uses the current plan's interval", () => {
    expect(endTrial(trial, planFixture({ interval: YEARLY })).subscription.currentPeriodEnd).toBe(utc("2027-01-29T09:30:00Z"));
  });

  it("cancels instead, at the end of the trial, when a cancellation was scheduled", () => {
    const scheduled = scheduleCancel(trial, t0 + DAY, "not for me");
    const adv = endTrial(scheduled, plan);
    expect(adv.subscription).toMatchObject({ status: "canceled", endedAt: trialEnd, canceledAt: t0 + DAY });
    expect([adv.invoicePeriod, adv.endedPeriod]).toEqual([null, null]);
  });

  it.each(["active", "past_due", "unpaid", "paused", "canceled"] as const)("refuses a %s subscription", (status) => {
    expect(() => endTrial(subscriptionIn(status), plan)).toThrow(StateError);
  });
});

describe("renew", () => {
  it("moves to the next anchored period and counts a cycle", () => {
    const s = subscriptionIn("active");
    const adv = renew(s, plan);
    expect(adv.subscription).toMatchObject({ status: "active", currentPeriodStart: s.currentPeriodEnd, currentPeriodEnd: utc("2026-03-15T09:30:00Z"), billingCycles: 2, version: s.version + 1 });
    expect(adv.invoicePeriod).toEqual({ start: s.currentPeriodEnd, end: utc("2026-03-15T09:30:00Z") });
    expect(adv.endedPeriod).toEqual({ start: s.currentPeriodStart, end: s.currentPeriodEnd });
  });

  it("keeps a 31st anchor on the month-end schedule across renewals", () => {
    let s = startSubscription({ id: "s", customerId: "c", plan, quantity: 1, now: utc("2026-01-31T00:00:00Z") }).subscription;
    const ends: string[] = [];
    for (let i = 0; i < 4; i++) {
      s = renew(s, plan).subscription;
      ends.push(isoOf(s.currentPeriodEnd).slice(0, 10));
    }
    expect(ends).toEqual(["2026-03-31", "2026-04-30", "2026-05-31", "2026-06-30"]);
  });

  it("also renews a past-due subscription when asked to (the run decides whether to ask)", () => {
    expect(renew(subscriptionIn("past_due"), plan).subscription.status).toBe("past_due");
  });

  it("ends the subscription at the end of the period when a cancellation was scheduled", () => {
    const s = scheduleCancel(subscriptionIn("active"), t0 + DAY, null);
    const adv = renew(s, plan);
    expect(adv.subscription).toMatchObject({ status: "canceled", endedAt: s.currentPeriodEnd, canceledAt: t0 + DAY });
    expect(adv.invoicePeriod).toBeNull();
    expect(adv.endedPeriod).toEqual({ start: s.currentPeriodStart, end: s.currentPeriodEnd });
  });

  it.each(["trialing", "unpaid", "paused", "canceled"] as const)("refuses a %s subscription", (status) => {
    expect(() => renew(subscriptionIn(status), plan)).toThrow(StateError);
  });
});

// ---------------------------------------------------------------- every state change and every refused one

type Outcome = SubscriptionStatus | "same" | "refused";
const now = t0 + 5 * DAY;
const cases: Array<[string, (s: Subscription) => Subscription, Record<SubscriptionStatus, Outcome>]> = [
  ["markPastDue", (s) => markPastDue(s), { trialing: "past_due", active: "past_due", past_due: "same", unpaid: "refused", paused: "refused", canceled: "refused" }],
  ["markUnpaid", (s) => markUnpaid(s), { trialing: "unpaid", active: "unpaid", past_due: "unpaid", unpaid: "unpaid", paused: "refused", canceled: "refused" }],
  ["markPaid", (s) => markPaid(s), { trialing: "same", active: "same", past_due: "active", unpaid: "active", paused: "same", canceled: "same" }],
  ["pause", (s) => pause(s, now, null), { trialing: "paused", active: "paused", past_due: "paused", unpaid: "refused", paused: "refused", canceled: "refused" }],
  ["resume", (s) => resume(s, plan, now).subscription, { trialing: "refused", active: "refused", past_due: "refused", unpaid: "refused", paused: "active", canceled: "refused" }],
  // Since the BUG-13 fix a past-due subscription becomes active too (was "same").
  ["reactivate", (s) => reactivate(s), { trialing: "same", active: "same", past_due: "active", unpaid: "active", paused: "same", canceled: "refused" }],
  ["scheduleCancel", (s) => scheduleCancel(s, now, null), { trialing: "trialing", active: "active", past_due: "past_due", unpaid: "unpaid", paused: "paused", canceled: "refused" }],
  ["unscheduleCancel", (s) => unscheduleCancel(s), { trialing: "same", active: "same", past_due: "same", unpaid: "same", paused: "same", canceled: "refused" }],
  ["cancelNow", (s) => cancelNow(s, now, null), { trialing: "canceled", active: "canceled", past_due: "canceled", unpaid: "canceled", paused: "canceled", canceled: "refused" }],
  ["endTrial", (s) => endTrial(s, plan).subscription, { trialing: "active", active: "refused", past_due: "refused", unpaid: "refused", paused: "refused", canceled: "refused" }],
  ["renew", (s) => renew(s, plan).subscription, { trialing: "refused", active: "active", past_due: "past_due", unpaid: "refused", paused: "refused", canceled: "refused" }],
  ["changePlan", (s) => changePlan(s, plan, plan, 2, now).subscription, { trialing: "trialing", active: "active", past_due: "past_due", unpaid: "unpaid", paused: "refused", canceled: "refused" }],
];

describe("every state change and every refused one", () => {
  for (const [name, op, table] of cases) {
    for (const status of SUBSCRIPTION_STATUSES) {
      const outcome = table[status];
      const label = outcome === "refused" ? "refuses" : outcome === "same" ? "leaves unchanged" : `turns into ${outcome}`;
      it(`${name} ${label} a ${status} subscription`, () => {
        const s = subscriptionIn(status);
        if (outcome === "refused") {
          expect(() => op(s)).toThrow(StateError);
          return;
        }
        const next = op(s);
        if (outcome === "same") {
          expect(next).toBe(s);
          return;
        }
        expect(next.status).toBe(outcome);
        expect(canTransition(s.status, next.status)).toBe(true);
        expect(next.version).toBe(s.version + 1);
        expect(s.status).toBe(status); // the input is never modified
      });
    }
  }
});

describe("details of each change", () => {
  it("pause records when, and refuses a resume time that is not in the future", () => {
    const p = pause(subscriptionIn("active"), now, now + 7 * DAY);
    expect([p.pausedAt, p.resumesAt]).toEqual([now, now + 7 * DAY]);
    expect(() => pause(subscriptionIn("active"), now, now)).toThrow(ValidationError);
    expect(() => pause(subscriptionIn("active"), now, now - 1)).toThrow(ValidationError);
    expect(() => pause(subscriptionIn("paused"), now, null)).toThrow(/already paused/);
  });

  it("resume re-anchors at now, invoices a new period, clears the pause and does not give back trial time", () => {
    const paused = pause(subscriptionIn("trialing"), now, now + 3 * DAY);
    const adv = resume(paused, plan, now + 3 * DAY);
    expect(adv.subscription).toMatchObject({
      status: "active", anchor: now + 3 * DAY, currentPeriodStart: now + 3 * DAY, pausedAt: null, resumesAt: null, trialEnd: null, billingCycles: paused.billingCycles + 1,
    });
    expect(adv.invoicePeriod).toEqual({ start: now + 3 * DAY, end: adv.subscription.currentPeriodEnd });
    expect(isoOf(adv.subscription.currentPeriodEnd)).toBe("2026-02-23T09:30:00.000Z");
    expect(adv.endedPeriod).toBeNull();
  });

  it("scheduleCancel records when and why, and is idempotent", () => {
    const s = scheduleCancel(subscriptionIn("active"), now, "too expensive");
    expect(s).toMatchObject({ cancelAtPeriodEnd: true, canceledAt: now, cancelReason: "too expensive", status: "active" });
    expect(scheduleCancel(s, now + DAY, "other")).toBe(s);
  });

  it("unscheduleCancel clears a scheduled cancellation", () => {
    const s = scheduleCancel(subscriptionIn("active"), now, "x");
    expect(unscheduleCancel(s)).toMatchObject({ cancelAtPeriodEnd: false, canceledAt: null, cancelReason: null, version: s.version + 1 });
  });

  it("cancelNow ends now, clears any schedule and resume time", () => {
    const s = pause(scheduleCancel(subscriptionIn("active"), now, "x"), now, now + 9 * DAY);
    expect(cancelNow(s, now + DAY, "fraud")).toMatchObject({ status: "canceled", canceledAt: now + DAY, endedAt: now + DAY, cancelReason: "fraud", cancelAtPeriodEnd: false, resumesAt: null });
  });

  it("setCoupon sets or clears the coupon as a new version", () => {
    const s = subscriptionIn("active");
    expect(setCoupon(s, "cpn_1")).toMatchObject({ couponId: "cpn_1", version: s.version + 1 });
    expect(setCoupon(setCoupon(s, "cpn_1"), null).couponId).toBeNull();
  });

  // BUG-13 (docs/testing.md): the comment says reactivate puts "a past-due, unpaid or canceled-at-period-end
  // subscription back on track", but it only handles unpaid; past-due and scheduled cancellations come back unchanged.
  // reactivate is not called anywhere today (collect.ts uses markPaid).
  it("BUG-13: reactivate puts a past-due subscription back to active, as its comment says", () => {
    expect(reactivate(subscriptionIn("past_due")).status).toBe("active");
  });
});

describe("changePlan", () => {
  const yearly = planFixture({ id: "plan_yearly", interval: YEARLY });
  const monthly2 = planFixture({ id: "plan_monthly2", interval: MONTHLY, pricing: { model: "flat", amount: 3000 } });

  it("keeps the current period when the interval is the same", () => {
    const s = subscriptionIn("active");
    const c = changePlan(s, plan, monthly2, 4, now);
    expect(c.reanchored).toBe(false);
    expect(c.subscription).toMatchObject({ planId: "plan_monthly2", quantity: 4, anchor: s.anchor, currentPeriodStart: s.currentPeriodStart, currentPeriodEnd: s.currentPeriodEnd, billingCycles: s.billingCycles });
  });

  it("starts a new period now when the interval changes", () => {
    const s = subscriptionIn("active");
    const c = changePlan(s, plan, yearly, 1, now);
    expect(c.reanchored).toBe(true);
    expect(c.subscription).toMatchObject({ planId: "plan_yearly", anchor: now, currentPeriodStart: now, currentPeriodEnd: utc("2027-01-20T09:30:00Z"), billingCycles: s.billingCycles + 1 });
  });

  it("never re-anchors a trial, even when the interval changes", () => {
    const s = subscriptionIn("trialing");
    const c = changePlan(s, plan, yearly, 1, now);
    expect(c.reanchored).toBe(false);
    expect(c.subscription).toMatchObject({ planId: "plan_yearly", anchor: s.anchor, currentPeriodEnd: s.currentPeriodEnd });
  });

  it("allows staying on a plan that has since been retired (only the quantity changes)", () => {
    const retired = { ...plan, active: false };
    expect(changePlan(subscriptionIn("active"), retired, retired, 5, now).subscription.quantity).toBe(5);
  });

  it("refuses a different currency, a retired target plan and a bad quantity", () => {
    expect(() => changePlan(subscriptionIn("active"), plan, planFixture({ currency: "EUR" }), 1, now)).toThrow(ValidationError);
    expect(() => changePlan(subscriptionIn("active"), plan, planFixture({ active: false }), 1, now)).toThrow(StateError);
    for (const q of [0, 1.5, 1_000_001]) expect(() => changePlan(subscriptionIn("active"), plan, plan, q, now)).toThrow(ValidationError);
  });

  it("refuses to change a paused or canceled subscription, with a reason", () => {
    expect(() => changePlan(subscriptionIn("paused"), plan, plan, 2, now)).toThrow(/resume the subscription/);
    expect(() => changePlan(subscriptionIn("canceled"), plan, plan, 2, now)).toThrow(/canceled subscription cannot be changed/);
  });
});

describe("input parsers", () => {
  it("parseCreateSubscription defaults quantity to 1 and leaves the trial to the plan", () => {
    expect(parseCreateSubscription({ customerId: "cus_1", planId: "plan_1" })).toEqual({
      customerId: "cus_1", planId: "plan_1", quantity: 1, trialDays: undefined, couponCode: null, startAt: null, metadata: {},
    });
    expect(parseCreateSubscription({ customerId: "c", planId: "p", quantity: 5, trialDays: 0, couponCode: "SAVE20", startAt: "2026-01-01T00:00:00Z", metadata: { a: "b" } })).toEqual({
      customerId: "c", planId: "p", quantity: 5, trialDays: 0, couponCode: "SAVE20", startAt: utc("2026-01-01T00:00:00Z"), metadata: { a: "b" },
    });
  });

  it.each([
    ["no customer", { planId: "p" }],
    ["no plan", { customerId: "c" }],
    ["quantity 0", { customerId: "c", planId: "p", quantity: 0 }],
    ["a trial of 366 days", { customerId: "c", planId: "p", trialDays: 366 }],
    ["a start without a zone", { customerId: "c", planId: "p", startAt: "2026-01-01T00:00:00" }],
    ["a coupon code over 40 characters", { customerId: "c", planId: "p", couponCode: "X".repeat(41) }],
  ])("parseCreateSubscription refuses %s", (_what, body) => {
    expect(() => parseCreateSubscription(body)).toThrow(ValidationError);
  });

  it("parseChangeSubscription needs a plan, a quantity or both, and defaults to creating prorations", () => {
    expect(parseChangeSubscription({ planId: "p" })).toEqual({ planId: "p", quantity: null, prorationBehavior: "create_prorations" });
    expect(parseChangeSubscription({ quantity: 3, prorationBehavior: "none" })).toEqual({ planId: null, quantity: 3, prorationBehavior: "none" });
    expect(() => parseChangeSubscription({})).toThrow(ValidationError);
    expect(() => parseChangeSubscription({ planId: "p", prorationBehavior: "later" })).toThrow(ValidationError);
  });

  it("parseCancel cancels at period end by default and only credits unused time when canceling now", () => {
    expect(parseCancel(undefined)).toEqual({ atPeriodEnd: true, reason: null, creditUnused: false });
    expect(parseCancel(null)).toEqual({ atPeriodEnd: true, reason: null, creditUnused: false });
    expect(parseCancel({ atPeriodEnd: false, creditUnused: true, reason: "moving" })).toEqual({ atPeriodEnd: false, reason: "moving", creditUnused: true });
    expect(() => parseCancel({ creditUnused: true })).toThrow(ValidationError);
    expect(() => parseCancel({ atPeriodEnd: "no" })).toThrow(ValidationError);
  });

  it("parsePause reads an optional resume time", () => {
    expect(parsePause(undefined)).toEqual({ resumesAt: null });
    expect(parsePause({ resumesAt: "2026-04-01T00:00:00Z" })).toEqual({ resumesAt: utc("2026-04-01T00:00:00Z") });
    expect(() => parsePause({ resumesAt: "soon" })).toThrow(ValidationError);
  });

  it("parseQuantity needs 1 to 1,000,000", () => {
    expect(parseQuantity({ quantity: 1 })).toBe(1);
    expect(parseQuantity({ quantity: 1_000_000 })).toBe(1_000_000);
    for (const q of [0, 1_000_001, 2.5, "3"]) expect(() => parseQuantity({ quantity: q })).toThrow(ValidationError);
  });
});
