import type { Invoice, LineInput } from "../core/invoice.js";
import { type Subscription, dueAt, endTrial, renew, resume } from "../core/subscription.js";
import { type Ctx, emit } from "./context.js";
import { issue, subscriptionLine, usageLine } from "./invoicing.js";
import { applyScheduledInTx, cancelPendingChanges, detachMovedInTx, releaseHeldInTx } from "./scheduled.js";

/**
 * One step of the billing run for one subscription. Everything here runs inside the caller's transaction and reads
 * the time only from `ctx.clock`, so the upcoming-invoice preview can run the very same code at a later instant.
 */

export interface Step {
  readonly advanced: boolean;
  /** Invoices issued by this step (scheduled-change prorations included). */
  readonly invoices: number;
  /** The invoice issued by the subscription's own trial end, renewal, end of term or resume, if any. */
  readonly lifecycleInvoice: Invoice | null;
}

/**
 * Move one subscription forward by one step: first the scheduled changes that are due up to the end of its current
 * period, then its own trial end, renewal, end of term or resume. A change on the renewal date is therefore applied
 * before the renewal it shapes, in the same transaction.
 */
export function advanceOne(ctx: Ctx, id: string): Step {
  const { store } = ctx;
  const now = ctx.clock.now();
  const changed = applyScheduledInTx(ctx, store.requireSubscription(id), now);
  const sub = changed.subscription;
  const due = dueAt(sub, now);
  if (due === null) return { advanced: changed.settled > 0, invoices: changed.invoices, lifecycleInvoice: null };
  if (due === "resume") {
    const resumed = resumeInTx(ctx, id);
    return { advanced: true, invoices: changed.invoices + (resumed.invoice ? 1 : 0), lifecycleInvoice: resumed.invoice };
  }
  const plan = store.requirePlan(sub.planId);
  const customer = store.requireCustomer(sub.customerId);

  const adv = due === "trial_end" ? endTrial(sub, plan) : renew(sub, plan);
  store.updateSubscription(sub, adv.subscription);
  if (due === "trial_end") emit(ctx, "subscription.trial_ended", id, sub.customerId, {});
  if (adv.subscription.status === "canceled") emit(ctx, "subscription.canceled", id, sub.customerId, { reason: "scheduled" });
  else if (due === "renewal") emit(ctx, "subscription.renewed", id, sub.customerId, { periodStart: adv.invoicePeriod?.start });
  if (adv.subscription.status === "canceled") {
    store.deleteRedemption(id);
    cancelPendingChanges(ctx, adv.subscription, "the subscription ended");
  }

  const lines: LineInput[] = [];
  if (adv.endedPeriod && due !== "trial_end") {
    // The period that ended is billed on the plan it was on, not on a plan that starts with the next period.
    const periodPlan = changed.periodPlanId === plan.id ? plan : store.requirePlan(changed.periodPlanId);
    const used = usageLine(ctx, sub, periodPlan, adv.endedPeriod.start, adv.endedPeriod.end);
    if (used) lines.push(used);
  }
  if (adv.invoicePeriod) {
    const line = subscriptionLine(plan, sub.quantity, adv.invoicePeriod.start, adv.invoicePeriod.end);
    // A change applied on the renewal date itself shaped this period's line: it carries the change's id.
    lines.unshift(changed.renewalChangeId !== null ? { ...line, scheduledChangeId: changed.renewalChangeId } : line);
  }
  if (lines.length === 0) return { advanced: true, invoices: changed.invoices, lifecycleInvoice: null };
  const invoice = issue(ctx, {
    customer, subscription: adv.subscription, currency: plan.currency, lines,
    periodStart: adv.invoicePeriod?.start ?? null, periodEnd: adv.invoicePeriod?.end ?? null, applyCoupon: true,
  });
  return { advanced: true, invoices: changed.invoices + 1, lifecycleInvoice: invoice };
}

/**
 * Resume a paused subscription now. A scheduled cancellation that is due wins over resuming; then the updates held
 * during the pause apply first, so the new period is invoiced on the new terms.
 */
export function resumeInTx(ctx: Ctx, id: string): { subscription: Subscription; invoice: Invoice | null } {
  const { store } = ctx;
  const now = ctx.clock.now();
  const start = store.requireSubscription(id);
  let sub = applyScheduledInTx(ctx, start, now).subscription;
  if (sub.status === "canceled") {
    // Canceled by a scheduled cancellation that was due: nothing to resume. Already canceled before: refused, like any resume of what is not paused.
    if (start.status === "canceled") resume(start, store.requirePlan(start.planId), now);
    return { subscription: sub, invoice: null };
  }
  let shapedBy: string | null = null;
  if (sub.status === "paused") {
    const released = releaseHeldInTx(ctx, sub, now);
    sub = released.subscription;
    shapedBy = released.lastAppliedId;
  }
  const plan = store.requirePlan(sub.planId);
  const adv = resume(sub, plan, now);
  store.updateSubscription(sub, adv.subscription);
  emit(ctx, "subscription.resumed", id, sub.customerId, {});
  // Resuming re-anchors the schedule: a change attached to the old period end no longer has a renewal to land on.
  const current = detachMovedInTx(ctx, adv.subscription, now);
  const p = adv.invoicePeriod;
  const lines: LineInput[] = p ? [{ ...subscriptionLine(plan, sub.quantity, p.start, p.end), ...(shapedBy !== null ? { scheduledChangeId: shapedBy } : {}) }] : [];
  // Usage recorded between the start of the paused period and the pause is billed now (BUG-27); trial usage is not (D22).
  const pausedAt = sub.pausedAt ?? now;
  const pausedInTrial = sub.trialEnd !== null && pausedAt <= sub.trialEnd;
  const before = pausedInTrial ? null : usageLine(ctx, sub, plan, sub.currentPeriodStart, pausedAt);
  if (before) lines.push(before);
  const invoice = p
    ? issue(ctx, {
        customer: store.requireCustomer(sub.customerId), subscription: adv.subscription, currency: plan.currency,
        lines, periodStart: p.start, periodEnd: p.end, applyCoupon: true,
      })
    : null;
  return { subscription: current, invoice };
}
