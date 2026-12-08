import { NotFoundError } from "../util/errors.js";
import { idFor } from "../util/ids.js";
import { newRedemption } from "../core/discounts.js";
import {
  type AppliedChanges,
  type ChangeCatalog,
  type ScheduledChange,
  type SettledChange,
  applyDueChanges,
  buildScheduledChange,
  cancelScheduledChange,
  detachFromMovedRenewal,
  parseScheduleChange,
  releaseHeldChanges,
} from "../core/schedule.js";
import type { Subscription } from "../core/subscription.js";
import { kindsOf } from "./change-api.js";
import { type Ctx, emit } from "./context.js";
import { billEarlyEnd, billPlanChange } from "./invoicing.js";

/**
 * The engine side of scheduled changes (docs/scheduled-changes.md). Everything here runs inside the caller's
 * transaction: the subscription write, settling each change (the exactly-once guard), the invoices and the events
 * commit together or not at all.
 */

export function catalogOf(ctx: Ctx): ChangeCatalog {
  return { plan: (id) => ctx.store.getPlan(id), coupon: (id) => ctx.store.getCoupon(id) };
}

/** Validate and store a new pending change. */
export function scheduleChangeInTx(ctx: Ctx, subscriptionId: string, body: unknown): ScheduledChange {
  const input = parseScheduleChange(body);
  const sub = ctx.store.requireSubscription(subscriptionId);
  const coupon = input.couponCode === null ? null : ctx.store.findCouponByCode(input.couponCode);
  if (input.couponCode !== null && !coupon) throw new NotFoundError("coupon", input.couponCode);
  const change = buildScheduledChange({
    id: idFor("scheduledChange"),
    subscription: sub,
    existing: ctx.store.pendingScheduledChanges(sub.id),
    input,
    now: ctx.clock.now(),
    currentPlan: ctx.store.requirePlan(sub.planId),
    targetPlan: input.planId === null ? null : ctx.store.requirePlan(input.planId),
    coupon: coupon ?? null,
    planOf: (id) => ctx.store.getPlan(id),
  });
  ctx.store.insertScheduledChange(change);
  emit(ctx, "subscription.change_scheduled", sub.id, sub.customerId, changePayload(change));
  return change;
}

/** Withdraw one pending change at the caller's request. */
export function cancelChangeInTx(ctx: Ctx, subscriptionId: string, changeId: string): ScheduledChange {
  const sub = ctx.store.requireSubscription(subscriptionId);
  const change = ctx.store.requireScheduledChange(changeId);
  if (change.subscriptionId !== sub.id) throw new NotFoundError("scheduled change", changeId);
  const canceled = cancelScheduledChange(change, ctx.clock.now(), "canceled by request");
  ctx.store.settleScheduledChange(canceled);
  emitCanceled(ctx, sub, canceled, "requested");
  return canceled;
}

export interface RunApplied {
  readonly subscription: Subscription;
  /** How many changes left "pending" (applied, skipped or canceled). */
  readonly settled: number;
  readonly invoices: number;
  /**
   * The plan the subscription was on at the end of its current period, before any change on the renewal date itself.
   * The usage of the period that is ending is priced on this plan.
   */
  readonly periodPlanId: string;
  /** A change applied on the renewal date itself (it shapes the renewal invoice), or null. */
  readonly renewalChangeId: string | null;
}

/** Apply every scheduled change that is due at `now` and bill it. */
export function applyScheduledInTx(ctx: Ctx, sub: Subscription, now: number): RunApplied {
  const pending = ctx.store.pendingScheduledChanges(sub.id);
  if (pending.length === 0) return { subscription: sub, settled: 0, invoices: 0, periodPlanId: sub.planId, renewalChangeId: null };
  const r = applyDueChanges(sub, pending, catalogOf(ctx), now);
  const invoices = commit(ctx, sub, r);
  const onBoundary = r.settled.find((s) => s.change.status === "applied" && s.timing === "renewal");
  return {
    subscription: r.subscription,
    settled: r.settled.length,
    invoices,
    periodPlanId: onBoundary ? onBoundary.before.planId : r.subscription.planId,
    renewalChangeId: onBoundary && onBoundary.change.action.type === "update" ? onBoundary.change.id : null,
  };
}

/**
 * A paused subscription resumes at `now`: apply the updates held while it was paused, before it is re-anchored and
 * invoiced. Returns the subscription and the last change applied (it shapes the resume invoice), or null.
 */
export function releaseHeldInTx(ctx: Ctx, sub: Subscription, now: number): { subscription: Subscription; lastAppliedId: string | null } {
  const pending = ctx.store.pendingScheduledChanges(sub.id);
  if (pending.length === 0) return { subscription: sub, lastAppliedId: null };
  const r = releaseHeldChanges(sub, pending, catalogOf(ctx), now);
  commit(ctx, sub, r);
  const applied = r.settled.filter((x) => x.change.status === "applied");
  return { subscription: r.subscription, lastAppliedId: applied.at(-1)?.change.id ?? null };
}

/**
 * The billing schedule was just re-anchored (an immediate interval change, a resume): changes attached to a renewal
 * that no longer exists are detached (docs/scheduled-changes.md, "Interactions"). Returns the subscription as stored.
 */
export function detachMovedInTx(ctx: Ctx, sub: Subscription, now: number): Subscription {
  const pending = ctx.store.pendingScheduledChanges(sub.id);
  if (pending.length === 0) return sub;
  const r = detachFromMovedRenewal(sub, pending, now);
  commit(ctx, sub, r);
  return r.subscription;
}

/** The subscription ended: cancel whatever was still scheduled for it. */
export function cancelPendingChanges(ctx: Ctx, sub: Subscription, note: string): void {
  for (const c of ctx.store.cancelPendingScheduledChanges(sub.id, note, ctx.clock.now())) emitCanceled(ctx, sub, c, "subscription_ended");
}

/**
 * An immediate change just set the plan and/or the quantity: cancel pending changes that would set the same field
 * later, so a scheduled change never silently reverts what was just done. Changes are canceled whole, never edited.
 */
export function supersedePendingChanges(ctx: Ctx, sub: Subscription, changed: { readonly plan: boolean; readonly quantity: boolean }): void {
  if (!changed.plan && !changed.quantity) return;
  const now = ctx.clock.now();
  for (const c of ctx.store.pendingScheduledChanges(sub.id)) {
    if (c.action.type !== "update") continue;
    const clash = (changed.plan && c.action.planId !== null) || (changed.quantity && c.action.quantity !== null);
    if (!clash) continue;
    const canceled = cancelScheduledChange(c, now, "superseded by an immediate change");
    ctx.store.settleScheduledChange(canceled);
    emitCanceled(ctx, sub, canceled, "superseded");
  }
}

/** Write the subscription once, settle every change, then bill and record each one in date order. Returns invoices issued. */
function commit(ctx: Ctx, sub: Subscription, r: AppliedChanges): number {
  if (r.settled.length === 0) return 0;
  if (r.subscription !== sub) ctx.store.updateSubscription(sub, r.subscription);
  for (const s of r.settled) ctx.store.settleScheduledChange(s.change);
  let invoices = 0;
  for (const s of r.settled) invoices += record(ctx, s);
  return invoices;
}

function record(ctx: Ctx, s: SettledChange): number {
  const c = s.change;
  const sub = s.before;
  if (c.status === "canceled") {
    emitCanceled(ctx, sub, c, s.detached ? "renewal_moved" : "subscription_ended");
    if (s.movedToPeriodEnd && s.after.cancelAtPeriodEnd && !sub.cancelAtPeriodEnd) {
      emit(ctx, "subscription.cancel_scheduled", sub.id, sub.customerId, { at: s.after.currentPeriodEnd, scheduledChangeId: c.id });
    }
    return 0;
  }
  if (c.status === "skipped") {
    emit(ctx, "subscription.scheduled_change_skipped", sub.id, sub.customerId, changePayload(c, { reason: c.note }));
    return 0;
  }
  emit(ctx, "subscription.scheduled_change_applied", sub.id, sub.customerId, changePayload(c, { timing: s.timing, at: s.at }));
  const ref = { scheduledChangeId: c.id };
  const issued: string[] = [];
  const done = (): number => {
    logApplied(ctx, s, issued);
    return issued.length;
  };

  if (c.action.type === "cancel") {
    if (s.after.status !== "canceled") {
      // On the renewal date: cancel-at-period-end is now set and the run's end-of-term step ends it.
      emit(ctx, "subscription.cancel_scheduled", sub.id, sub.customerId, { at: s.at, ...ref });
      return done();
    }
    const { invoice, credited } = billEarlyEnd(ctx, sub, ctx.store.requirePlan(sub.planId), s.at, c.action.creditUnused, c.id);
    if (invoice) issued.push(invoice.id);
    ctx.store.deleteRedemption(sub.id);
    emit(ctx, "subscription.canceled", sub.id, sub.customerId, { reason: c.action.reason, credited, ...ref });
    return done();
  }

  const after = s.after;
  if (after.planId !== sub.planId) emit(ctx, "subscription.plan_changed", sub.id, sub.customerId, { from: sub.planId, to: after.planId, ...ref });
  if (after.quantity !== sub.quantity) emit(ctx, "subscription.quantity_changed", sub.id, sub.customerId, { from: sub.quantity, to: after.quantity, ...ref });
  if (after.couponId !== sub.couponId) {
    ctx.store.deleteRedemption(sub.id);
    if (after.couponId !== null) {
      const coupon = ctx.store.requireCoupon(after.couponId);
      ctx.store.putCoupon({ ...coupon, redeemedCount: coupon.redeemedCount + 1 });
      ctx.store.putRedemption(newRedemption(coupon, sub.id, ctx.clock.now()));
      emit(ctx, "subscription.coupon_applied", sub.id, sub.customerId, { couponId: coupon.id, code: coupon.code, ...ref });
    } else {
      emit(ctx, "subscription.coupon_removed", sub.id, sub.customerId, { couponId: sub.couponId, ...ref });
    }
  }
  if (s.timing !== "mid_period" || (after.planId === sub.planId && after.quantity === sub.quantity)) return done();
  const invoice = billPlanChange(ctx, {
    customer: ctx.store.requireCustomer(sub.customerId),
    before: sub,
    after,
    oldPlan: ctx.store.requirePlan(sub.planId),
    newPlan: ctx.store.requirePlan(after.planId),
    at: s.at,
    behavior: c.action.prorationBehavior,
    reanchored: s.reanchored,
    basis: "paid",
    scheduledChangeId: c.id,
  });
  if (invoice) issued.push(invoice.id);
  return done();
}

/**
 * One log line per applied change: ids and dates only. Never the customer's email or name, a coupon code (it is worth
 * money to whoever reads it), the free-text reason, or anything from a webhook or the API key.
 */
function logApplied(ctx: Ctx, s: SettledChange, invoiceIds: readonly string[]): void {
  const c = s.change;
  ctx.options.logger.info("scheduled change applied", {
    changeId: c.id,
    subscriptionId: c.subscriptionId,
    customerId: s.before.customerId,
    effectiveAt: new Date(c.effectiveAt).toISOString(),
    timing: s.timing,
    kinds: kindsOf(c),
    invoiceIds: [...invoiceIds],
  });
}

/** Why a change was canceled (the `cause` of subscription.scheduled_change_canceled). */
export type CancelCause = "requested" | "superseded" | "subscription_ended" | "renewal_moved";

function emitCanceled(ctx: Ctx, sub: Subscription, c: ScheduledChange, cause: CancelCause): void {
  emit(ctx, "subscription.scheduled_change_canceled", sub.id, sub.customerId, changePayload(c, { reason: c.note, cause }));
}

/** The format of the scheduled-change event payloads (docs/events.md). Raise it when a field changes meaning or goes. */
export const SCHEDULE_PAYLOAD_VERSION = 1;

/**
 * The payload of every scheduled-change event: the change as it stands after the action (enough to rebuild every
 * change from the events alone), plus what is particular to the event. The 0.2 fields (changeId, effectiveAt,
 * action, timing, at, reason) keep their names.
 */
export function changePayload(c: ScheduledChange, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    payloadVersion: SCHEDULE_PAYLOAD_VERSION,
    changeId: c.id,
    subscriptionId: c.subscriptionId,
    effectiveAt: c.effectiveAt,
    action: c.action,
    alignedToRenewal: c.alignedToRenewal === true,
    status: c.status,
    note: c.note,
    createdAt: c.createdAt,
    settledAt: c.settledAt,
    ...extra,
  };
}
