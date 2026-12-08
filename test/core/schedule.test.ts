import { describe, expect, it } from "vitest";
import { chargeFor } from "../../src/core/pricing.js";
import { prorate } from "../../src/core/proration.js";
import {
  MAX_PENDING_CHANGES,
  MAX_SCHEDULE_AHEAD_MS,
  type ScheduledChange,
  applyDueChanges,
  cancelScheduledChange,
  nextChangeAt,
  parseScheduleChange,
  projectedPlanId,
} from "../../src/core/schedule.js";
import { type Subscription, endTrial, markPastDue, pause, renew, scheduleCancel, startSubscription } from "../../src/core/subscription.js";
import { DAY, HOUR } from "../../src/util/clock.js";
import { ConflictError, StateError, ValidationError } from "../../src/util/errors.js";
import { at, basic, catalog, coupon, euro, jan31, pro, proYearly, retired, save20, schedule, seats } from "../fixtures.js";

const cat = catalog();

/** The proration the run will compute for one applied mid-period change. */
function prorationOf(before: Subscription, after: Subscription, when: number) {
  const oldPlan = cat.plan(before.planId)!;
  const newPlan = cat.plan(after.planId)!;
  return prorate({
    oldAmount: chargeFor(oldPlan.pricing, before.quantity, oldPlan.currency).amount,
    newAmount: chargeFor(newPlan.pricing, after.quantity, newPlan.currency).amount,
    periodStart: before.currentPeriodStart,
    periodEnd: before.currentPeriodEnd,
    at: when,
    behavior: "create_prorations",
  });
}

describe("the 31 January anchor", () => {
  it("has the periods the rest of these tests rely on", () => {
    const sub = jan31();
    expect(sub.anchor).toBe(at(2025, 1, 31));
    expect([sub.currentPeriodStart, sub.currentPeriodEnd]).toEqual([at(2025, 1, 31), at(2025, 2, 28)]);
  });
});

describe("a change on the renewal date (31 January anchor)", () => {
  const sub = jan31(basic);
  const change = schedule(sub, { atPeriodEnd: true, planId: pro.id, quantity: 3 }, at(2025, 2, 10));

  it("resolves 'at period end' to the clamped renewal instant, 28 February 09:00", () => {
    expect(change.effectiveAt).toBe(at(2025, 2, 28));
    expect(change.status).toBe("pending");
    expect(change.action).toEqual({ type: "update", planId: pro.id, quantity: 3, coupon: null, prorationBehavior: "create_prorations" });
  });

  it("is not applied one millisecond early", () => {
    const r = applyDueChanges(sub, [change], cat, at(2025, 2, 28) - 1);
    expect(r.subscription).toBe(sub);
    expect(r.settled).toEqual([]);
    expect(r.pending).toEqual([change]);
  });

  it("switches plan and quantity on the boundary without touching the period or the anchor", () => {
    const now = at(2025, 2, 28);
    const r = applyDueChanges(sub, [change], cat, now);
    expect(r.pending).toEqual([]);
    expect(r.settled).toHaveLength(1);
    const s = r.settled[0]!;
    expect(s.timing).toBe("renewal");
    expect(s.at).toBe(at(2025, 2, 28));
    expect(s.reanchored).toBe(false);
    expect(s.change).toMatchObject({ id: change.id, status: "applied", note: null, settledAt: now });
    expect(r.subscription).toMatchObject({
      planId: pro.id,
      quantity: 3,
      anchor: at(2025, 1, 31),
      currentPeriodStart: at(2025, 1, 31),
      currentPeriodEnd: at(2025, 2, 28),
      version: sub.version + 1,
    });
  });

  it("lets the renewal that follows bill the new period on the new terms and return to the 31st", () => {
    const { subscription } = applyDueChanges(sub, [change], cat, at(2025, 2, 28));
    const renewed = renew(subscription, pro);
    expect(renewed.invoicePeriod).toEqual({ start: at(2025, 2, 28), end: at(2025, 3, 31) });
    expect(renewed.subscription.planId).toBe(pro.id);
    expect(renewed.subscription.quantity).toBe(3);
    // The period that ended is still the basic-plan period (usage for it is billed on the old plan).
    expect(renewed.endedPeriod).toEqual({ start: at(2025, 1, 31), end: at(2025, 2, 28) });
    expect(renew(renewed.subscription, pro).invoicePeriod).toEqual({ start: at(2025, 3, 31), end: at(2025, 4, 30) });
  });

  it("gives the same answer when the run is days late", () => {
    const onTime = applyDueChanges(sub, [change], cat, at(2025, 2, 28));
    const late = applyDueChanges(sub, [change], cat, at(2025, 3, 4));
    expect(late.subscription).toEqual(onTime.subscription);
    expect(late.settled[0]!.timing).toBe("renewal");
    expect(late.settled[0]!.at).toBe(at(2025, 2, 28));
  });

  it("re-anchors at the renewal instant when the interval changes, so the yearly period starts on 28 February", () => {
    const yearly = schedule(sub, { atPeriodEnd: true, planId: proYearly.id }, at(2025, 2, 10));
    const r = applyDueChanges(sub, [yearly], cat, at(2025, 2, 28));
    expect(r.settled[0]!.reanchored).toBe(true);
    expect(r.subscription.anchor).toBe(at(2025, 2, 28));
    expect(renew(r.subscription, proYearly).invoicePeriod).toEqual({ start: at(2025, 2, 28), end: at(2026, 2, 28) });
  });

  it("treats a change at midnight on the renewal day as mid-period: the boundary is 09:00, not the date", () => {
    const midnight = schedule(sub, { effectiveAt: at(2025, 2, 28, 0), planId: pro.id }, at(2025, 2, 10));
    const r = applyDueChanges(sub, [midnight], cat, at(2025, 2, 28, 0));
    expect(r.settled[0]!.timing).toBe("mid_period");
    const p = prorationOf(r.settled[0]!.before, r.settled[0]!.after, r.settled[0]!.at);
    expect(p.remaining).toEqual({ num: 9 * HOUR, den: 28 * DAY });
  });
});

describe("a change in the middle of a period (31 January anchor)", () => {
  const sub = jan31(basic);
  const change = schedule(sub, { effectiveAt: at(2025, 2, 14), planId: pro.id }, at(2025, 2, 1));

  it("applies at its own effectiveAt and keeps the current period", () => {
    const r = applyDueChanges(sub, [change], cat, at(2025, 2, 14));
    const s = r.settled[0]!;
    expect(s.timing).toBe("mid_period");
    expect(s.at).toBe(at(2025, 2, 14));
    expect(s.reanchored).toBe(false);
    expect(s.before.planId).toBe(basic.id);
    expect(r.subscription).toMatchObject({ planId: pro.id, quantity: 1, currentPeriodStart: at(2025, 1, 31), currentPeriodEnd: at(2025, 2, 28) });
  });

  it("prorates over February's 28 days: 14 of 28 days remain, so half of each price", () => {
    const s = applyDueChanges(sub, [change], cat, at(2025, 2, 14)).settled[0]!;
    const p = prorationOf(s.before, s.after, s.at);
    expect(p.remaining).toEqual({ num: 14 * DAY, den: 28 * DAY });
    expect(p.credit.amount).toBe(1500);
    expect(p.charge.amount).toBe(3000);
    expect(p.net.amount).toBe(1500);
  });

  it("prorates identically when the run is six days late", () => {
    const onTime = applyDueChanges(sub, [change], cat, at(2025, 2, 14));
    const late = applyDueChanges(sub, [change], cat, at(2025, 2, 20));
    expect(late.subscription).toEqual(onTime.subscription);
    const a = onTime.settled[0]!;
    const b = late.settled[0]!;
    expect(prorationOf(b.before, b.after, b.at)).toEqual(prorationOf(a.before, a.after, a.at));
  });

  it("prorates over March's 31 days in the next period: a day is worth less than in February", () => {
    const seated = jan31(seats, 3);
    const march = renew(seated, seats).subscription; // [28 Feb, 31 Mar)
    const c = schedule(march, { effectiveAt: at(2025, 3, 14), quantity: 5 }, at(2025, 3, 1));
    const s = applyDueChanges(march, [c], cat, at(2025, 3, 14)).settled[0]!;
    const p = prorationOf(s.before, s.after, s.at);
    expect(p.remaining).toEqual({ num: 17 * DAY, den: 31 * DAY });
    expect(p.credit.amount).toBe(1645); // 3000 x 17/31 = 1645.16
    expect(p.charge.amount).toBe(2742); // 5000 x 17/31 = 2741.94
  });

  it("starts a new period at effectiveAt when the interval changes (the old period is credited by the caller)", () => {
    const c = schedule(sub, { effectiveAt: at(2025, 2, 14), planId: proYearly.id }, at(2025, 2, 1));
    const r = applyDueChanges(sub, [c], cat, at(2025, 2, 15));
    expect(r.settled[0]!.reanchored).toBe(true);
    expect(r.subscription).toMatchObject({ anchor: at(2025, 2, 14), currentPeriodStart: at(2025, 2, 14), currentPeriodEnd: at(2026, 2, 14) });
    expect(r.subscription.version).toBe(sub.version + 1);
  });

  it("waits for the renewal when the change is dated in the next period, then applies there", () => {
    const c = schedule(sub, { effectiveAt: at(2025, 3, 14), quantity: 2 }, at(2025, 2, 1));
    const early = applyDueChanges(sub, [c], cat, at(2025, 3, 20));
    expect(early.subscription).toBe(sub);
    expect(early.pending).toEqual([c]);
    const renewed = renew(sub, basic).subscription;
    const r = applyDueChanges(renewed, early.pending, cat, at(2025, 3, 20));
    expect(r.settled[0]!.timing).toBe("mid_period");
    expect(r.settled[0]!.before.currentPeriodStart).toBe(at(2025, 2, 28));
    expect(r.subscription.quantity).toBe(2);
  });

  it("applies several due changes in date order with a single version bump", () => {
    const c1 = schedule(sub, { effectiveAt: at(2025, 2, 10), quantity: 2 }, at(2025, 2, 1));
    const c2 = schedule(sub, { effectiveAt: at(2025, 2, 20), planId: pro.id, couponCode: "save20" }, at(2025, 2, 1), [c1]);
    const r = applyDueChanges(sub, [c2, c1], cat, at(2025, 2, 21));
    expect(r.settled.map((s) => s.change.id)).toEqual([c1.id, c2.id]);
    expect(r.settled[1]!.before.quantity).toBe(2);
    expect(r.subscription).toMatchObject({ planId: pro.id, quantity: 2, couponId: save20.id, version: sub.version + 1 });
  });
});

describe("applied exactly once", () => {
  it("ignores changes that are no longer pending, so feeding the result back is a no-op", () => {
    const sub = jan31();
    const c = schedule(sub, { effectiveAt: at(2025, 2, 14), quantity: 2 }, at(2025, 2, 1));
    const first = applyDueChanges(sub, [c], cat, at(2025, 2, 14));
    const again = applyDueChanges(first.subscription, first.settled.map((s) => s.change), cat, at(2025, 2, 15));
    expect(again.subscription).toBe(first.subscription);
    expect(again.settled).toEqual([]);
  });

  it("ignores changes that belong to another subscription", () => {
    const sub = jan31();
    const c = { ...schedule(sub, { effectiveAt: at(2025, 2, 14), quantity: 2 }, at(2025, 2, 1)), subscriptionId: "sub_other" };
    expect(applyDueChanges(sub, [c], cat, at(2025, 2, 14)).subscription).toBe(sub);
  });
});

describe("cancellation", () => {
  const sub = jan31();

  it("on the renewal date sets cancel-at-period-end, and the renewal ends the subscription on 28 February", () => {
    const c = schedule(sub, { atPeriodEnd: true, cancel: true, reason: "too expensive" }, at(2025, 2, 1));
    const r = applyDueChanges(sub, [c], cat, at(2025, 2, 28));
    expect(r.settled[0]!.timing).toBe("renewal");
    expect(r.subscription).toMatchObject({ status: "active", cancelAtPeriodEnd: true, cancelReason: "too expensive" });
    const ended = renew(r.subscription, basic);
    expect(ended.subscription).toMatchObject({ status: "canceled", endedAt: at(2025, 2, 28) });
    expect(ended.invoicePeriod).toBeNull();
  });

  it("mid-period ends the subscription at effectiveAt and cancels what was scheduled after it", () => {
    const later = schedule(sub, { effectiveAt: at(2025, 2, 20), quantity: 4 }, at(2025, 2, 1));
    // Scheduling refuses a cancellation before a pending change, but the apply step must not rely on that.
    const c = schedule(sub, { effectiveAt: at(2025, 2, 14), cancel: true }, at(2025, 2, 1), []);
    const r = applyDueChanges(sub, [later, c], cat, at(2025, 2, 25));
    expect(r.subscription).toMatchObject({ status: "canceled", endedAt: at(2025, 2, 14), canceledAt: at(2025, 2, 14), quantity: 1 });
    expect(r.settled.map((s) => [s.change.id, s.change.status])).toEqual([
      [c.id, "applied"],
      [later.id, "canceled"],
    ]);
    expect(r.settled[1]!.change.note).toBe("the subscription ended before this change");
    expect(r.pending).toEqual([]);
  });

  it("cancels every pending change when handed a canceled subscription", () => {
    const c = schedule(sub, { effectiveAt: at(2025, 5, 1), quantity: 4 }, at(2025, 2, 1));
    const gone: Subscription = { ...sub, status: "canceled", endedAt: at(2025, 2, 2) };
    const r = applyDueChanges(gone, [c], cat, at(2025, 2, 3));
    expect(r.settled[0]!.change.status).toBe("canceled");
    expect(r.subscription).toBe(gone);
  });
});

describe("trial, pause and past due", () => {
  const trialing = startSubscription({ id: "sub_trial", customerId: "cus_1", plan: basic, quantity: 1, now: at(2025, 1, 31), trialDays: 14 }).subscription;

  it("changes inside a trial are state-only; a change at the trial end shapes the first paid period", () => {
    const mid = schedule(trialing, { effectiveAt: at(2025, 2, 5), quantity: 2 }, at(2025, 2, 1));
    const end = schedule(trialing, { atPeriodEnd: true, planId: pro.id }, at(2025, 2, 1), [mid]);
    expect(end.effectiveAt).toBe(at(2025, 2, 14));
    const r = applyDueChanges(trialing, [mid, end], cat, at(2025, 2, 14));
    expect(r.settled.map((s) => s.timing)).toEqual(["trial", "renewal"]);
    const paid = endTrial(r.subscription, pro);
    expect(paid.invoicePeriod).toEqual({ start: at(2025, 2, 14), end: at(2025, 3, 14) });
    expect(paid.subscription).toMatchObject({ planId: pro.id, quantity: 2, status: "active" });
  });

  it("holds plan changes while paused but applies a cancellation on its date", () => {
    const sub = jan31();
    const update = schedule(sub, { effectiveAt: at(2025, 2, 14), planId: pro.id }, at(2025, 2, 1));
    const cancel = schedule(sub, { effectiveAt: at(2025, 3, 15), cancel: true }, at(2025, 2, 1), [update]);
    const paused = pause(sub, at(2025, 2, 10), null);
    expect(nextChangeAt(paused, [update, cancel])).toBe(at(2025, 3, 15));
    const held = applyDueChanges(paused, [update, cancel], cat, at(2025, 3, 1));
    expect(held.subscription).toBe(paused);
    expect(held.pending).toEqual([update, cancel]);
    const r = applyDueChanges(paused, [update, cancel], cat, at(2025, 3, 15));
    expect(r.subscription).toMatchObject({ status: "canceled", endedAt: at(2025, 3, 15), planId: basic.id });
    expect(r.settled.map((s) => [s.change.id, s.change.status, s.timing])).toEqual([
      [cancel.id, "applied", "outside_period"],
      [update.id, "canceled", null],
    ]);
  });

  it("holds plan changes while past due (the period is unpaid) and does not count them as due", () => {
    const sub = jan31();
    const c = schedule(sub, { effectiveAt: at(2025, 2, 14), planId: pro.id }, at(2025, 2, 1));
    const late = markPastDue(sub);
    expect(nextChangeAt(late, [c])).toBeNull();
    expect(applyDueChanges(late, [c], cat, at(2025, 2, 20)).pending).toEqual([c]);
    // Once paid again the change is applied as of its own date, as if the run had simply been late.
    const s = applyDueChanges(sub, [c], cat, at(2025, 2, 20)).settled[0]!;
    expect([s.timing, s.at]).toEqual(["mid_period", at(2025, 2, 14)]);
  });
});

describe("unusable on the date", () => {
  const sub = jan31();

  it("skips the whole change when its plan was deactivated after scheduling", () => {
    const c = schedule(sub, { effectiveAt: at(2025, 2, 14), planId: pro.id, couponCode: "SAVE20" }, at(2025, 2, 1));
    const later = catalog([basic, { ...pro, active: false }]);
    const r = applyDueChanges(sub, [c], later, at(2025, 2, 14));
    expect(r.subscription).toBe(sub);
    expect(r.settled[0]!.change).toMatchObject({ status: "skipped", note: `plan ${pro.id} is no longer active` });
    expect(r.settled[0]!.timing).toBeNull();
  });

  it("skips the whole change (plan included) when the coupon expired before the date", () => {
    const c = schedule(sub, { effectiveAt: at(2025, 2, 14), planId: pro.id, couponCode: "SAVE20" }, at(2025, 2, 1));
    const later = catalog(undefined, [{ ...save20, expiresAt: at(2025, 2, 10) }]);
    const r = applyDueChanges(sub, [c], later, at(2025, 2, 14));
    expect(r.subscription.planId).toBe(basic.id);
    expect(r.settled[0]!.change).toMatchObject({ status: "skipped", note: "coupon SAVE20: this coupon has expired" });
  });

  it("skips a change on the end date of a subscription that was set to cancel after it was scheduled", () => {
    const c = schedule(sub, { atPeriodEnd: true, planId: pro.id }, at(2025, 2, 1));
    const ending = scheduleCancel(sub, at(2025, 2, 5), null);
    const r = applyDueChanges(ending, [c], cat, at(2025, 2, 28));
    expect(r.settled[0]!.change).toMatchObject({ status: "skipped", note: "the subscription ends on this date" });
  });

  it("removing a coupon is always possible", () => {
    const withCoupon = { ...sub, couponId: save20.id };
    const c = schedule(withCoupon, { effectiveAt: at(2025, 2, 14), removeCoupon: true }, at(2025, 2, 1));
    const r = applyDueChanges(withCoupon, [c], catalog([basic], []), at(2025, 2, 14));
    expect(r.subscription.couponId).toBeNull();
  });
});

describe("parseScheduleChange", () => {
  it("accepts an ISO time and normalizes the coupon code", () => {
    const input = parseScheduleChange({ effectiveAt: "2025-02-14T09:00:00Z", couponCode: "save20" });
    expect(input).toMatchObject({ effectiveAt: at(2025, 2, 14), atPeriodEnd: false, couponCode: "SAVE20", cancel: false, prorationBehavior: "create_prorations" });
  });

  it.each([
    [{ planId: "plan_pro" }, "give effectiveAt or atPeriodEnd: true"],
    [{ effectiveAt: 1, atPeriodEnd: true, planId: "plan_pro" }, "not both"],
    [{ atPeriodEnd: true }, "give planId, quantity, couponCode, removeCoupon or cancel: true"],
    [{ atPeriodEnd: true, cancel: true, planId: "plan_pro" }, "cannot also change"],
    [{ atPeriodEnd: true, cancel: true, prorationBehavior: "none" }, "cannot also change"],
    [{ atPeriodEnd: true, cancel: true, creditUnused: true }, "nothing is unused"],
    [{ atPeriodEnd: true, quantity: 2, reason: "x" }, "reason only applies"],
    [{ atPeriodEnd: true, quantity: 2, creditUnused: true }, "creditUnused only applies"],
    [{ atPeriodEnd: true, couponCode: "SAVE20", removeCoupon: true }, "not both"],
    [{ atPeriodEnd: true, quantity: 0 }, "quantity must be between 1 and 1000000"],
    [{ atPeriodEnd: true, quantity: 1.5 }, "quantity must be an integer"],
    [{ atPeriodEnd: true, couponCode: "!" }, "a coupon code is 3 to 32 characters"],
    [{ atPeriodEnd: true, cancel: true, reason: "x".repeat(201) }, "at most 200"],
    [{ effectiveAt: "2025-02-14", quantity: 2 }, "ISO-8601"],
  ])("rejects %j", (body, message) => {
    expect(() => parseScheduleChange(body)).toThrow(ValidationError);
    expect(() => parseScheduleChange(body)).toThrow(message);
  });
});

describe("scheduling rules and limits", () => {
  const sub = jan31();
  const now = at(2025, 2, 1);

  it("requires a future date, at most five years ahead", () => {
    expect(() => schedule(sub, { effectiveAt: now, quantity: 2 }, now)).toThrow("must be in the future");
    expect(() => schedule(sub, { effectiveAt: now + MAX_SCHEDULE_AHEAD_MS + 1, quantity: 2 }, now)).toThrow("five years");
    expect(schedule(sub, { effectiveAt: now + MAX_SCHEDULE_AHEAD_MS, quantity: 2 }, now).effectiveAt).toBe(now + MAX_SCHEDULE_AHEAD_MS);
  });

  it(`allows at most ${MAX_PENDING_CHANGES} pending changes`, () => {
    const pending: ScheduledChange[] = [];
    for (let i = 0; i < MAX_PENDING_CHANGES; i++) pending.push(schedule(sub, { effectiveAt: at(2025, 3, 1 + i), quantity: 2 + i }, now, pending));
    expect(() => schedule(sub, { effectiveAt: at(2025, 4, 1), quantity: 2 }, now, pending)).toThrow(StateError);
    // Settled changes do not count.
    const oneSettled = [cancelScheduledChange(pending[0]!, now, "withdrawn"), ...pending.slice(1)];
    expect(schedule(sub, { effectiveAt: at(2025, 4, 1), quantity: 2 }, now, oneSettled).status).toBe("pending");
  });

  it("allows one pending change per instant", () => {
    const first = schedule(sub, { atPeriodEnd: true, quantity: 2 }, now);
    expect(() => schedule(sub, { atPeriodEnd: true, couponCode: "SAVE20" }, now, [first])).toThrow(ConflictError);
  });

  it("allows nothing after a pending cancellation, and no cancellation before pending changes", () => {
    const cancel = schedule(sub, { effectiveAt: at(2025, 2, 20), cancel: true }, now);
    expect(() => schedule(sub, { effectiveAt: at(2025, 2, 21), quantity: 2 }, now, [cancel])).toThrow("scheduled to cancel before that date");
    expect(schedule(sub, { effectiveAt: at(2025, 2, 19), quantity: 2 }, now, [cancel]).effectiveAt).toBe(at(2025, 2, 19));
    const update = schedule(sub, { effectiveAt: at(2025, 2, 25), quantity: 2 }, now);
    expect(() => schedule(sub, { effectiveAt: at(2025, 2, 20), cancel: true }, now, [update])).toThrow("other changes are scheduled after that date");
  });

  it("refuses dates on or after the end of a subscription that is set to cancel at period end", () => {
    const ending = scheduleCancel(sub, now, null);
    expect(() => schedule(ending, { atPeriodEnd: true, quantity: 2 }, now)).toThrow(StateError);
    expect(schedule(ending, { effectiveAt: at(2025, 2, 14), quantity: 2 }, now).status).toBe("pending");
  });

  it("checks the plan and coupon against the date and the plan the subscription will be on", () => {
    expect(() => schedule(sub, { atPeriodEnd: true, planId: euro.id }, now)).toThrow("cannot change currency");
    expect(() => schedule(sub, { atPeriodEnd: true, planId: retired.id }, now)).toThrow("is not active");
    const expiring = coupon("cpn_exp", "EXPIRING", { expiresAt: at(2025, 2, 20) });
    expect(() => schedule(sub, { atPeriodEnd: true, couponCode: "EXPIRING" }, now, [], undefined, [expiring])).toThrow("this coupon has expired on that date");
    const proOnly = coupon("cpn_pro", "PROONLY", { appliesToPlans: [pro.id] });
    expect(() => schedule(sub, { atPeriodEnd: true, couponCode: "PROONLY" }, now, [], undefined, [proOnly])).toThrow("does not apply to that plan");
    const toPro = schedule(sub, { effectiveAt: at(2025, 2, 14), planId: pro.id }, now);
    expect(projectedPlanId(sub, [toPro], at(2025, 2, 28))).toBe(pro.id);
    expect(schedule(sub, { atPeriodEnd: true, couponCode: "PROONLY" }, now, [toPro], undefined, [proOnly]).action).toMatchObject({ coupon: { type: "set", couponId: proOnly.id } });
  });

  it("refuses a canceled subscription, and 'at period end' on a paused one", () => {
    expect(() => schedule({ ...sub, status: "canceled" }, { effectiveAt: at(2025, 3, 1), quantity: 2 }, now)).toThrow("canceled subscription");
    expect(() => schedule(pause(sub, now, null), { atPeriodEnd: true, quantity: 2 }, now)).toThrow("no period end");
  });
});

describe("nextChangeAt", () => {
  it("is the earliest pending change for an active subscription and ignores settled ones", () => {
    const sub = jan31();
    const a = schedule(sub, { effectiveAt: at(2025, 2, 14), quantity: 2 }, at(2025, 2, 1));
    const b = schedule(sub, { effectiveAt: at(2025, 2, 10), quantity: 3 }, at(2025, 2, 1), [a]);
    expect(nextChangeAt(sub, [a, b])).toBe(at(2025, 2, 10));
    expect(nextChangeAt(sub, [a, cancelScheduledChange(b, at(2025, 2, 2), "withdrawn")])).toBe(at(2025, 2, 14));
    expect(nextChangeAt({ ...sub, status: "canceled" }, [a])).toBeNull();
  });
});
