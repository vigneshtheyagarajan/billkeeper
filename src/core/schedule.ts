import { StateError, ValidationError, ConflictError } from "../util/errors.js";
import { DAY } from "../util/clock.js";
import { asObject, onlyKeys, optBool, optEnum, optInt, optString, parseStrictTimestamp } from "../util/validate.js";
import { type Coupon, checkRedeemable, normalizeCouponCode } from "./discounts.js";
import type { Plan } from "./plans.js";
import { checkPeriodCharge } from "./pricing.js";
import { PRORATION_BEHAVIORS, type ProrationBehavior } from "./proration.js";
import { type Subscription, cancelNow, changePlan, scheduleCancel, setCoupon } from "./subscription.js";

/**
 * Scheduled changes: future-dated edits to a subscription (plan, quantity, coupon, or cancel) that the billing run
 * applies exactly once. See docs/scheduled-changes.md for the rules; this module is pure (no clock, no storage).
 */

// ------------------------------------------------------------------ limits

/** Pending changes one subscription may have at a time. */
export const MAX_PENDING_CHANGES = 10;
/** How far ahead a change may be scheduled: five years, so "at period end" works for the longest allowed interval. */
export const MAX_SCHEDULE_AHEAD_MS = 5 * 366 * DAY;
export const MAX_REASON_LENGTH = 200;
const MAX_QUANTITY = 1_000_000;

// ------------------------------------------------------------------- types

/** Where a scheduled change stands: pending until the billing run applies or skips it, or until it is canceled. */
export type ScheduledChangeStatus = "pending" | "applied" | "skipped" | "canceled";
export const SCHEDULED_CHANGE_STATUSES: readonly ScheduledChangeStatus[] = ["pending", "applied", "skipped", "canceled"];

export type CouponChange = { readonly type: "set"; readonly couponId: string } | { readonly type: "remove" };

/** What happens. A change either updates (any of plan, quantity, coupon, together) or cancels; never both. */
export type ScheduledAction =
  | {
      readonly type: "update";
      /** null = keep the plan the subscription has on the day. */
      readonly planId: string | null;
      /** null = keep the quantity the subscription has on the day. */
      readonly quantity: number | null;
      /** null = leave the coupon alone. */
      readonly coupon: CouponChange | null;
      /** Only used when the change lands in the middle of a paid period. */
      readonly prorationBehavior: ProrationBehavior;
    }
  | {
      readonly type: "cancel";
      readonly reason: string | null;
      /** Mid-period only: credit the unused part of the paid period to the customer's balance. */
      readonly creditUnused: boolean;
    };

/** A future-dated change to one subscription (docs/scheduled-changes.md): when it takes effect, what it does, and how it ended. */
export interface ScheduledChange {
  readonly id: string;
  readonly subscriptionId: string;
  /** The instant the change takes effect (UTC ms). Absolute: it does not move if the subscription re-anchors. */
  readonly effectiveAt: number;
  readonly action: ScheduledAction;
  /**
   * Scheduled with `atPeriodEnd`: the change belongs to that renewal. If the schedule is re-anchored before it (an
   * interval change or a resume), that renewal no longer exists and the change is detached instead of being applied
   * in the middle of the new period (see detachFromMovedRenewal). Absent on changes stored before this field existed.
   */
  readonly alignedToRenewal?: boolean;
  readonly status: ScheduledChangeStatus;
  /** Why a change was skipped or canceled. null while pending and when applied. */
  readonly note: string | null;
  readonly createdAt: number;
  /** When the change left "pending" (the time the run or the caller processed it, not effectiveAt). */
  readonly settledAt: number | null;
}

// ------------------------------------------------------------ input parsing

export interface ScheduleChangeInput {
  /** Exactly one of effectiveAt and atPeriodEnd is given. */
  readonly effectiveAt: number | null;
  readonly atPeriodEnd: boolean;
  readonly cancel: boolean;
  readonly planId: string | null;
  readonly quantity: number | null;
  /** Normalized (upper-case) coupon code to attach, or null. */
  readonly couponCode: string | null;
  readonly removeCoupon: boolean;
  readonly prorationBehavior: ProrationBehavior;
  readonly reason: string | null;
  readonly creditUnused: boolean;
}

/** Shape checks on an untrusted body. Everything that depends on stored state is checked by `buildScheduledChange`. */
/** The fields a schedule request may have. Anything else is refused (a misspelt field must not be ignored). */
export const SCHEDULE_FIELDS = ["effectiveAt", "atPeriodEnd", "cancel", "planId", "quantity", "couponCode", "removeCoupon", "prorationBehavior", "reason", "creditUnused"] as const;

export function parseScheduleChange(body: unknown): ScheduleChangeInput {
  const o = asObject(body);
  onlyKeys(o, SCHEDULE_FIELDS);
  const effectiveAt = o["effectiveAt"] === undefined || o["effectiveAt"] === null ? null : parseStrictTimestamp(o["effectiveAt"], "effectiveAt");
  const atPeriodEnd = optBool(o, "atPeriodEnd") ?? false;
  if (effectiveAt === null && !atPeriodEnd) throw new ValidationError("give effectiveAt or atPeriodEnd: true");
  if (effectiveAt !== null && atPeriodEnd) throw new ValidationError("give effectiveAt or atPeriodEnd, not both");

  const cancel = optBool(o, "cancel") ?? false;
  const planId = optString(o, "planId", 60) ?? null;
  const quantity = optInt(o, "quantity", 1, MAX_QUANTITY) ?? null;
  const rawCode = optString(o, "couponCode", 40) ?? null;
  const removeCoupon = optBool(o, "removeCoupon") ?? false;
  const prorationBehavior = optEnum(o, "prorationBehavior", PRORATION_BEHAVIORS) ?? null;
  const reason = optString(o, "reason", MAX_REASON_LENGTH) ?? null;
  const creditUnused = optBool(o, "creditUnused") ?? false;

  if (planId !== null && planId.trim() === "") throw new ValidationError("planId must not be empty");
  if (rawCode !== null && removeCoupon) throw new ValidationError("give couponCode or removeCoupon, not both");

  if (cancel) {
    if (planId !== null || quantity !== null || rawCode !== null || removeCoupon || prorationBehavior !== null) {
      throw new ValidationError("a scheduled cancellation cannot also change the plan, quantity or coupon");
    }
    if (creditUnused && atPeriodEnd) throw new ValidationError("creditUnused only applies to a cancellation in the middle of a period; at the period end nothing is unused");
  } else {
    if (planId === null && quantity === null && rawCode === null && !removeCoupon) {
      throw new ValidationError("give planId, quantity, couponCode, removeCoupon or cancel: true");
    }
    if (reason !== null) throw new ValidationError("reason only applies to a scheduled cancellation");
    if (creditUnused) throw new ValidationError("creditUnused only applies to a scheduled cancellation");
  }

  return {
    effectiveAt,
    atPeriodEnd,
    cancel,
    planId,
    quantity,
    couponCode: rawCode === null ? null : normalizeCouponCode(rawCode),
    removeCoupon,
    prorationBehavior: prorationBehavior ?? "create_prorations",
    reason,
    creditUnused,
  };
}

// ------------------------------------------------------ building a change

export interface BuildScheduledChangeArgs {
  readonly id: string;
  readonly subscription: Subscription;
  /** The subscription's changes; only the pending ones are looked at. */
  readonly existing: readonly ScheduledChange[];
  readonly input: ScheduleChangeInput;
  readonly now: number;
  /** The subscription's current plan. */
  readonly currentPlan: Plan;
  /** The plan named by input.planId, already looked up (the caller raises not-found). null when no planId was given. */
  readonly targetPlan: Plan | null;
  /** The coupon named by input.couponCode, already looked up. null when no couponCode was given. */
  readonly coupon: Coupon | null;
  /**
   * Looks up the plans other pending changes name, to check the price of every period after this change. Without it
   * only the state this change itself produces is checked.
   */
  readonly planOf?: (id: string) => Plan | undefined;
}

function pendingOf(sub: Subscription, changes: readonly ScheduledChange[]): ScheduledChange[] {
  return changes.filter((c) => c.status === "pending" && c.subscriptionId === sub.id).sort(byEffective);
}

function byEffective(a: ScheduledChange, b: ScheduledChange): number {
  return a.effectiveAt - b.effectiveAt || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The plan the subscription will be on at `at` if the pending changes before it apply. */
export function projectedPlanId(sub: Subscription, pending: readonly ScheduledChange[], at: number): string {
  let planId = sub.planId;
  for (const c of pendingOf(sub, pending)) {
    if (c.effectiveAt >= at) break;
    if (c.action.type === "update" && c.action.planId !== null) planId = c.action.planId;
  }
  return planId;
}

/**
 * Validate a request against the subscription and its pending changes and return the new pending change.
 * Throws ValidationError for a bad date or value, StateError when the subscription's state forbids it and
 * ConflictError when another pending change already takes that instant.
 */
export function buildScheduledChange(a: BuildScheduledChangeArgs): ScheduledChange {
  const { subscription: sub, input, now } = a;
  if (sub.status === "canceled") throw new StateError("a canceled subscription cannot have scheduled changes", { id: sub.id });
  if (a.currentPlan.id !== sub.planId) throw new Error("currentPlan is not the subscription's plan");

  let effectiveAt: number;
  if (input.atPeriodEnd) {
    if (sub.status === "paused") throw new StateError("a paused subscription has no period end; give effectiveAt", { id: sub.id });
    effectiveAt = sub.currentPeriodEnd;
    if (effectiveAt <= now) throw new StateError("the current period has already ended; give effectiveAt", { id: sub.id, periodEnd: effectiveAt });
  } else {
    effectiveAt = input.effectiveAt as number;
    if (effectiveAt <= now) throw new ValidationError("effectiveAt must be in the future");
  }
  if (effectiveAt > now + MAX_SCHEDULE_AHEAD_MS) throw new ValidationError("effectiveAt may be at most five years ahead");

  const ending = sub.cancelAtPeriodEnd && sub.status !== "paused";
  if (ending && effectiveAt >= sub.currentPeriodEnd) {
    throw new StateError("the subscription ends at the end of this period; undo the cancellation before scheduling changes on or after that date", {
      id: sub.id,
      endsAt: sub.currentPeriodEnd,
    });
  }

  const pending = pendingOf(sub, a.existing);
  if (pending.length >= MAX_PENDING_CHANGES) {
    throw new StateError(`a subscription can have at most ${MAX_PENDING_CHANGES} pending scheduled changes`, { id: sub.id });
  }
  const clash = pending.find((c) => c.effectiveAt === effectiveAt);
  if (clash) throw new ConflictError("another change is already scheduled for that instant; cancel it and schedule one change that does both", { changeId: clash.id });
  const cancelBefore = pending.find((c) => c.action.type === "cancel" && c.effectiveAt < effectiveAt);
  if (cancelBefore) throw new StateError("the subscription is scheduled to cancel before that date", { changeId: cancelBefore.id, cancelsAt: cancelBefore.effectiveAt });
  if (input.cancel) {
    const after = pending.find((c) => c.effectiveAt > effectiveAt);
    if (after) throw new StateError("other changes are scheduled after that date; cancel them first", { changeId: after.id, effectiveAt: after.effectiveAt });
    return pendingChange(a, effectiveAt, { type: "cancel", reason: input.reason, creditUnused: input.creditUnused });
  }

  const currency = a.currentPlan.currency;
  if (input.planId !== null) {
    const target = a.targetPlan;
    if (target === null || target.id !== input.planId) throw new Error("targetPlan does not match input.planId");
    if (target.currency !== currency) throw new ValidationError("a subscription cannot change currency; start a new subscription", { from: currency, to: target.currency });
    if (!target.active && target.id !== sub.planId) throw new StateError(`plan ${target.id} is not active`, { planId: target.id });
  }
  let couponChange: CouponChange | null = null;
  if (input.couponCode !== null) {
    const coupon = a.coupon;
    if (coupon === null || coupon.code !== input.couponCode) throw new Error("coupon does not match input.couponCode");
    const planOnTheDay = input.planId ?? projectedPlanId(sub, pending, effectiveAt);
    const ok = checkRedeemable(coupon, effectiveAt, planOnTheDay, currency);
    if (!ok.ok) throw new ValidationError(`${ok.reason ?? "the coupon cannot be used"} on that date`, { couponId: coupon.id });
    couponChange = { type: "set", couponId: coupon.id };
  } else if (input.removeCoupon) {
    couponChange = { type: "remove" };
  }
  const change = pendingChange(a, effectiveAt, {
    type: "update",
    planId: input.planId,
    quantity: input.quantity,
    coupon: couponChange,
    prorationBehavior: input.prorationBehavior,
  });
  checkPrices(a, pending, change);
  return change;
}

/**
 * Every state the subscription goes through from this change on (this change, then each later pending change) must
 * have a period price the run can bill (checkPeriodCharge). Otherwise the change would be accepted now and then fail
 * at every billing run: the renewal could never be invoiced.
 */
function checkPrices(a: BuildScheduledChangeArgs, pending: readonly ScheduledChange[], change: ScheduledChange): void {
  const planOf = (id: string): Plan | undefined => (id === a.currentPlan.id ? a.currentPlan : id === a.targetPlan?.id ? a.targetPlan : a.planOf?.(id));
  let planId = a.subscription.planId;
  let quantity = a.subscription.quantity;
  let reached = false;
  for (const c of [...pending, change].sort(byEffective)) {
    if (c.action.type === "cancel") break;
    planId = c.action.planId ?? planId;
    quantity = c.action.quantity ?? quantity;
    if (c === change) reached = true;
    if (!reached) continue;
    const plan = planOf(planId);
    if (!plan) continue;
    const when = c === change ? "after this change, one period" : `after the change scheduled for ${new Date(c.effectiveAt).toISOString()}, one period`;
    checkPeriodCharge(plan.pricing, quantity, plan.currency, when);
  }
}

function pendingChange(a: BuildScheduledChangeArgs, effectiveAt: number, action: ScheduledAction): ScheduledChange {
  return { id: a.id, subscriptionId: a.subscription.id, effectiveAt, action, alignedToRenewal: a.input.atPeriodEnd, status: "pending", note: null, createdAt: a.now, settledAt: null };
}

/** A pending change withdrawn by the caller (or superseded, or orphaned by the subscription ending). */
export function cancelScheduledChange(change: ScheduledChange, now: number, note: string): ScheduledChange {
  if (change.status !== "pending") throw new StateError(`the scheduled change is already ${change.status}`, { id: change.id });
  return { ...change, status: "canceled", note, settledAt: now };
}

// ------------------------------------------------------------ applying changes

/** Read-only lookups the apply step needs. Must not have side effects. */
export interface ChangeCatalog {
  plan(id: string): Plan | undefined;
  coupon(id: string): Coupon | undefined;
}

/**
 * Where the change landed relative to the subscription's current period:
 * - renewal: exactly on the boundary where the next period starts; nothing is prorated.
 * - mid_period: inside a paid period; the caller prorates at `at` according to the change's prorationBehavior.
 * - trial: inside a free trial; nothing is prorated.
 * - outside_period: the subscription was not being billed (paused, unpaid, or past due after its period ended).
 * - resume: held while paused and applied when the subscription resumes, where its new period starts; nothing is prorated.
 */
export type ChangeTiming = "renewal" | "mid_period" | "trial" | "outside_period" | "resume";

export interface SettledChange {
  /** The change with its final status (applied, skipped or canceled), note and settledAt. */
  readonly change: ScheduledChange;
  /** null when the change was skipped or canceled. */
  readonly timing: ChangeTiming | null;
  /** The instant the change was applied at: effectiveAt, or the period start if effectiveAt is earlier than that. */
  readonly at: number;
  /**
   * The subscription just before and just after this one change, for pricing the proration. These are working copies:
   * only `AppliedChanges.subscription` (with a single version bump) is meant to be stored.
   */
  readonly before: Subscription;
  readonly after: Subscription;
  /** The billing schedule now starts at `at` because the interval changed. */
  readonly reanchored: boolean;
  /** A cancellation detached from a moved renewal: the subscription now cancels at the end of its new period. */
  readonly movedToPeriodEnd?: boolean;
  /** Canceled because the renewal it was attached to moved (see detachFromMovedRenewal). */
  readonly detached?: boolean;
}

export interface AppliedChanges {
  /** The subscription after every due change. Its version is the input version + 1 if anything changed, else unchanged. */
  readonly subscription: Subscription;
  /** Changes that left "pending", in the order they were processed. */
  readonly settled: readonly SettledChange[];
  /** Changes still pending: not yet due, due after the current period ends (renew first), or held. */
  readonly pending: readonly ScheduledChange[];
}

/** Statuses in which only a cancellation is applied; other changes wait until the subscription is billed again. */
function holdsUpdates(sub: Subscription): boolean {
  return sub.status === "paused" || sub.status === "past_due" || sub.status === "unpaid";
}

/** A change of this kind can be applied while the subscription has this status (ignoring the date). */
function isActionable(sub: Subscription, c: ScheduledChange): boolean {
  if (sub.status === "canceled") return false;
  return c.action.type === "cancel" || !holdsUpdates(sub);
}

/**
 * The earliest instant at which one of the pending changes can be applied, or null. The billing run folds this into
 * the subscription's due time (see docs/scheduled-changes.md). Held changes do not count, so a paused subscription
 * with a due plan change is not picked up again and again.
 */
export function nextChangeAt(sub: Subscription, changes: readonly ScheduledChange[]): number | null {
  const next = pendingOf(sub, changes).find((c) => isActionable(sub, c));
  return next ? next.effectiveAt : null;
}

/**
 * The subscription's `due_at`: the earlier of its next lifecycle step and its next scheduled change that can act in its
 * current status (see nextChangeAt). The billing run finds both through this one indexed column.
 */
export function dueAtFor(s: Subscription, pending: readonly ScheduledChange[]): number | null {
  const lifecycle = lifecycleDueAt(s);
  const change = nextChangeAt(s, pending);
  if (lifecycle === null) return change;
  if (change === null) return lifecycle;
  return Math.min(lifecycle, change);
}

/** The next time the subscription's own lifecycle needs the run (trial end, renewal, end of term, resume), or null. */
function lifecycleDueAt(s: Subscription): number | null {
  switch (s.status) {
    case "trialing":
      return s.trialEnd;
    case "paused":
      return s.resumesAt;
    case "active":
      return s.currentPeriodEnd;
    case "past_due":
      return s.cancelAtPeriodEnd ? s.currentPeriodEnd : null;
    default:
      return null;
  }
}

/**
 * Apply every pending change that is due at `now`, oldest first, and return the subscription afterwards.
 *
 * Changes dated after the current period's end stay pending even if `now` is later: the renewal for that boundary must
 * be invoiced first, then this is called again. A change on the boundary itself is applied before the renewal, so the
 * new period is billed on the new terms. A change inside the period is applied at its own effectiveAt (not `now`), so a
 * late run gives the same result as a punctual one. Each change applies in full or is skipped in full.
 */
export function applyDueChanges(sub: Subscription, changes: readonly ScheduledChange[], catalog: ChangeCatalog, now: number): AppliedChanges {
  let cur = sub;
  const settled: SettledChange[] = [];
  const left: ScheduledChange[] = [];
  const settle = (c: ScheduledChange, status: ScheduledChangeStatus, note: string | null, timing: ChangeTiming | null, at: number, before: Subscription, reanchored = false): void => {
    settled.push({ change: { ...c, status, note, settledAt: now }, timing, at, before, after: cur, reanchored });
  };

  const detach = (c: ScheduledChange): void => {
    const before = cur;
    const d = detachOne(cur, c, now);
    cur = d.subscription;
    settled.push({ change: d.change, timing: null, at: now, before, after: cur, reanchored: false, movedToPeriodEnd: d.moved, detached: true });
  };
  for (const c of pendingOf(sub, changes)) {
    if (cur.status === "canceled") {
      settle(c, "canceled", "the subscription ended before this change", null, c.effectiveAt, cur);
      continue;
    }
    if (isDetached(cur, c)) {
      detach(c);
      continue;
    }
    if (c.effectiveAt > now || !isActionable(cur, c)) {
      left.push(c);
      continue;
    }
    const place = placeOf(cur, c.effectiveAt);
    if (place === "after_period") {
      left.push(c);
      continue;
    }
    const before = cur;
    const { timing, at } = place;

    if (c.action.type === "cancel") {
      // On the boundary, reuse cancel-at-period-end so the run's end-of-term step ends it and bills the last usage.
      cur = timing === "renewal" ? scheduleCancel(cur, at, c.action.reason) : cancelNow(cur, at, c.action.reason);
      settle(c, "applied", null, timing, at, before);
      continue;
    }

    const action = c.action;
    const problem = cur.cancelAtPeriodEnd && at >= cur.currentPeriodEnd ? "the subscription ends on this date" : unusable(cur, action, at, catalog);
    if (problem !== null) {
      settle(c, "skipped", problem, null, at, before);
      continue;
    }
    const oldPlan = catalog.plan(cur.planId) as Plan;
    const newPlan = action.planId === null ? oldPlan : (catalog.plan(action.planId) as Plan);
    const quantity = action.quantity ?? cur.quantity;
    let reanchored = false;
    if (newPlan.id !== cur.planId || quantity !== cur.quantity) {
      const sameInterval = oldPlan.interval.unit === newPlan.interval.unit && oldPlan.interval.count === newPlan.interval.count;
      if (timing === "renewal" && cur.status === "active" && !sameInterval) {
        // The next period is computed from the anchor; moving it to the boundary makes that period start here on the new interval.
        cur = { ...cur, planId: newPlan.id, quantity, anchor: at, version: cur.version + 1 };
        reanchored = true;
      } else if (timing === "renewal") {
        cur = { ...cur, planId: newPlan.id, quantity, version: cur.version + 1 };
      } else {
        const changed = changePlan(cur, oldPlan, newPlan, quantity, at);
        cur = changed.subscription;
        reanchored = changed.reanchored;
      }
    }
    cur = withCoupon(cur, action);
    settle(c, "applied", null, timing, at, before, reanchored);
  }

  // A change that re-anchored the schedule in this call can leave later renewal-attached changes behind: detach them now.
  const remaining = left.filter((c) => {
    if (cur.status === "canceled" || !isDetached(cur, c)) return true;
    detach(c);
    return false;
  });
  const pending = cur.status === "canceled" ? [] : remaining;
  if (cur.status === "canceled") {
    for (const c of remaining) settle(c, "canceled", "the subscription ended before this change", null, c.effectiveAt, cur);
  }
  const subscription = cur === sub ? sub : { ...cur, version: sub.version + 1 };
  return {
    subscription,
    settled: settled.map((s) => ({ ...s, after: s.after === cur ? subscription : s.after })),
    pending,
  };
}

/**
 * A paused subscription is resuming at `at`: apply the updates that were held while it was paused (dated at or before
 * `at`), oldest first, as if on a boundary. The caller then resumes on the resulting plan, so the new period and its
 * invoice are on the new terms and nothing is prorated. Cancellations are not touched here: they are never held, so
 * `applyDueChanges` handles them (call it first). Usability is checked at `at`, when the change really takes effect.
 */
export function releaseHeldChanges(sub: Subscription, changes: readonly ScheduledChange[], catalog: ChangeCatalog, at: number): AppliedChanges {
  if (sub.status !== "paused") throw new StateError("held changes are released only when a paused subscription resumes", { id: sub.id });
  let cur = sub;
  const settled: SettledChange[] = [];
  const left: ScheduledChange[] = [];
  for (const c of pendingOf(sub, changes)) {
    if (c.effectiveAt > at || c.action.type === "cancel") {
      left.push(c);
      continue;
    }
    const before = cur;
    const problem = unusable(cur, c.action, at, catalog);
    if (problem === null) {
      const planId = c.action.planId ?? cur.planId;
      const quantity = c.action.quantity ?? cur.quantity;
      if (planId !== cur.planId || quantity !== cur.quantity) cur = { ...cur, planId, quantity, version: cur.version + 1 };
      cur = withCoupon(cur, c.action);
    }
    settled.push({
      change: { ...c, status: problem === null ? "applied" : "skipped", note: problem, settledAt: at },
      timing: problem === null ? "resume" : null,
      at,
      before,
      after: cur,
      reanchored: false,
    });
  }
  const subscription = cur === sub ? sub : { ...cur, version: sub.version + 1 };
  return { subscription, settled: settled.map((s) => ({ ...s, after: s.after === cur ? subscription : s.after })), pending: left };
}

/**
 * A change attached to a renewal (`alignedToRenewal`) whose date is no longer the subscription's period end: the
 * schedule was re-anchored by an interval change or a resume, and that renewal is gone. Only for subscriptions whose
 * period moves (trialing and active); a paused or past-due subscription keeps its old period until it is billed again.
 */
function isDetached(sub: Subscription, c: ScheduledChange): boolean {
  return c.alignedToRenewal === true && (sub.status === "active" || sub.status === "trialing") && c.effectiveAt !== sub.currentPeriodEnd;
}

const MOVED = "the renewal it was scheduled for moved when the billing schedule was re-anchored";

/**
 * Detach one renewal-attached change: an update is canceled (applying it mid-period would prorate what was meant for a
 * renewal); a cancellation becomes cancel-at-period-end, so the customer still leaves at the end of the period they are in.
 */
function detachOne(sub: Subscription, c: ScheduledChange, now: number): { subscription: Subscription; change: ScheduledChange; moved: boolean } {
  if (c.action.type === "cancel") {
    const next = sub.cancelAtPeriodEnd ? sub : scheduleCancel(sub, now, c.action.reason);
    return { subscription: next, change: { ...c, status: "canceled", note: `${MOVED}; the subscription now cancels at the end of its new period`, settledAt: now }, moved: true };
  }
  return { subscription: sub, change: { ...c, status: "canceled", note: MOVED, settledAt: now }, moved: false };
}

/**
 * After the schedule was re-anchored (an immediate interval change, a resume), detach every pending change that was
 * attached to a renewal that no longer exists. Returns the subscription with a single version bump if it changed.
 */
export function detachFromMovedRenewal(sub: Subscription, changes: readonly ScheduledChange[], now: number): AppliedChanges {
  let cur = sub;
  const settled: SettledChange[] = [];
  const pending: ScheduledChange[] = [];
  for (const c of pendingOf(sub, changes)) {
    if (!isDetached(cur, c)) {
      pending.push(c);
      continue;
    }
    const before = cur;
    const d = detachOne(cur, c, now);
    cur = d.subscription;
    settled.push({ change: d.change, timing: null, at: now, before, after: cur, reanchored: false, movedToPeriodEnd: d.moved, detached: true });
  }
  const subscription = cur === sub ? sub : { ...cur, version: sub.version + 1 };
  return { subscription, settled: settled.map((s) => ({ ...s, after: s.after === cur ? subscription : s.after })), pending };
}

function withCoupon(sub: Subscription, action: Extract<ScheduledAction, { type: "update" }>): Subscription {
  if (action.coupon === null) return sub;
  const couponId = action.coupon.type === "set" ? action.coupon.couponId : null;
  return couponId === sub.couponId ? sub : setCoupon(sub, couponId);
}

type Place = { readonly timing: ChangeTiming; readonly at: number } | "after_period";

function placeOf(sub: Subscription, effectiveAt: number): Place {
  const end = sub.currentPeriodEnd;
  if (sub.status === "paused" || sub.status === "unpaid") return { timing: "outside_period", at: effectiveAt };
  if (sub.status === "past_due") return { timing: effectiveAt < end ? "mid_period" : "outside_period", at: effectiveAt };
  if (effectiveAt > end) return "after_period";
  if (effectiveAt === end) return { timing: "renewal", at: effectiveAt };
  // Earlier than the period start only happens when the run was late and the subscription re-anchored meanwhile:
  // prorate over the whole current period rather than give part of it on the wrong terms.
  const at = Math.max(effectiveAt, sub.currentPeriodStart);
  return { timing: sub.status === "trialing" ? "trial" : "mid_period", at };
}

/** Why this update's plan or coupon cannot be used at `at`, or null if they can. */
function unusable(sub: Subscription, action: Extract<ScheduledAction, { type: "update" }>, at: number, catalog: ChangeCatalog): string | null {
  const oldPlan = catalog.plan(sub.planId);
  if (!oldPlan) return `the subscription's plan ${sub.planId} no longer exists`;
  let planOnTheDay = oldPlan;
  if (action.planId !== null && action.planId !== sub.planId) {
    const plan = catalog.plan(action.planId);
    if (!plan) return `plan ${action.planId} no longer exists`;
    if (!plan.active) return `plan ${action.planId} is no longer active`;
    if (plan.currency !== oldPlan.currency) return `plan ${action.planId} is billed in ${plan.currency}, the subscription in ${oldPlan.currency}`;
    planOnTheDay = plan;
  }
  try {
    checkPeriodCharge(planOnTheDay.pricing, action.quantity ?? sub.quantity, planOnTheDay.currency, "after this change, one period");
  } catch (e) {
    if (e instanceof ValidationError) return e.message;
    throw e;
  }
  if (action.coupon !== null && action.coupon.type === "set" && action.coupon.couponId !== sub.couponId) {
    const coupon = catalog.coupon(action.coupon.couponId);
    if (!coupon) return `coupon ${action.coupon.couponId} no longer exists`;
    const ok = checkRedeemable(coupon, at, planOnTheDay.id, planOnTheDay.currency);
    if (!ok.ok) return `coupon ${coupon.code}: ${ok.reason ?? "cannot be used"}`;
  }
  return null;
}
