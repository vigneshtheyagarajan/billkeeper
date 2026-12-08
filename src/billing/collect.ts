import { idFor } from "../util/ids.js";
import { redactCardData } from "../util/cards.js";
import { StateError, ValidationError } from "../util/errors.js";
import { afterFailure, classifyFailure } from "../core/dunning.js";
import { type Invoice, amountRemaining, applyPayment, markUncollectible, recordFailedAttempt, voidInvoice } from "../core/invoice.js";
import { type CreditNote, type Payment, type Refund, type RefundInput, applyRefund, formatCreditNoteNumber, refundable } from "../core/payments.js";
import { cancelNow, markPaid, markPastDue, markUnpaid, pause } from "../core/subscription.js";
import type { ChargeResult } from "../gateway/gateway.js";
import { type Ctx, emit } from "./context.js";
import { cancelPendingChanges } from "./scheduled.js";

export type Outcome = "paid" | "retry_scheduled" | "gave_up" | "skipped" | "error";

export interface CollectResult {
  readonly outcome: Outcome;
  readonly invoice: Invoice;
  readonly message?: string;
}

/**
 * Charge an open invoice for what is still owed. The gateway call happens outside any transaction (a database lock
 * must never be held across a network call); its result is then recorded atomically. The idempotency key is
 * `<invoice>:<attempt>`, so if the process dies between the charge and the recording, the retry gets the same
 * result from the gateway instead of charging twice.
 */
export async function collect(ctx: Ctx, invoiceId: string, seen?: { readonly attemptCount: number }): Promise<CollectResult> {
  const inv = ctx.store.requireInvoice(invoiceId);
  if (inv.status !== "open") return { outcome: "skipped", invoice: inv, message: `the invoice is ${inv.status}` };
  // The billing run picked this invoice from a list read a moment ago. If another collector (a second engine, a
  // "pay now") has charged it since, its next attempt is not due: charging again now would run the dunning schedule
  // early (a retry right after the failure instead of days later). Only an explicit "pay now" skips the schedule.
  if (seen !== undefined && inv.attemptCount !== seen.attemptCount) {
    return { outcome: "skipped", invoice: inv, message: "another collector charged this invoice meanwhile" };
  }
  const remaining = amountRemaining(inv);
  if (remaining <= 0) return { outcome: "skipped", invoice: inv, message: "nothing is owed" };
  const attempt = inv.attemptCount + 1;
  let result: ChargeResult;
  try {
    result = await ctx.gateway.charge({
      customerId: inv.customerId,
      amount: remaining,
      currency: inv.currency,
      description: `Invoice ${inv.number ?? inv.id}`,
      idempotencyKey: `${inv.id}:${attempt}`,
    });
  } catch (e) {
    // No answer from the gateway: leave the invoice untouched so the same attempt (same key) is repeated later.
    return { outcome: "error", invoice: inv, message: redactCardData(e instanceof Error ? e.message : String(e)) };
  }
  return ctx.store.tx(() => record(ctx, invoiceId, attempt, remaining, result));
}

function record(ctx: Ctx, invoiceId: string, attempt: number, amount: number, answer: ChargeResult): CollectResult {
  // Gateway texts may carry card details; they are removed before anything is stored or returned (BUG-35).
  const result: ChargeResult = answer.ok ? answer : { ...answer, message: redactCardData(answer.message) };
  const now = ctx.clock.now();
  const inv = ctx.store.requireInvoice(invoiceId);
  // Two collectors (two engines, or a run and a "pay now") can send the same attempt at once. They share the
  // idempotency key, so the gateway made one charge and answered both with it. Record it once: a second record would
  // add a duplicate payment and, as the invoice has moved on, credit the customer with money that was never taken.
  if (isRecorded(ctx, inv.id, attempt, result.ref)) return { outcome: "skipped", invoice: inv, message: "this charge was already recorded" };
  const payment: Payment = {
    id: idFor("payment"),
    invoiceId: inv.id,
    customerId: inv.customerId,
    amount,
    currency: inv.currency,
    status: result.ok ? "succeeded" : "failed",
    gatewayRef: result.ref,
    failureCode: result.ok ? null : result.code,
    failureMessage: result.ok ? null : result.message,
    refunded: 0,
    attempt,
    createdAt: now,
  };
  ctx.store.putPayment(payment);

  const stale = inv.status !== "open" || inv.attemptCount !== attempt - 1 || amountRemaining(inv) !== amount;
  if (stale) {
    // The invoice changed while the gateway call was in flight. If money was taken it must not be lost: keep it as credit.
    if (result.ok) {
      ctx.store.adjustBalance(inv.customerId, amount, "payment received for an invoice that was closed meanwhile", payment.id, now);
      emit(ctx, "payment.succeeded", payment.id, inv.customerId, { invoiceId: inv.id, amount, creditedToBalance: true });
    }
    return { outcome: "skipped", invoice: inv, message: "the invoice changed during the charge" };
  }

  if (result.ok) {
    const paid = applyPayment(inv, amount, now);
    ctx.store.putInvoice(paid);
    emit(ctx, "payment.succeeded", payment.id, inv.customerId, { invoiceId: inv.id, amount, attempt });
    emit(ctx, "invoice.paid", inv.id, inv.customerId, { number: inv.number, amount });
    reactivateAfterPayment(ctx, paid);
    return { outcome: "paid", invoice: paid };
  }

  emit(ctx, "payment.failed", payment.id, inv.customerId, { invoiceId: inv.id, code: result.code, attempt });
  const kind = classifyFailure(result.code);
  const decision = afterFailure(ctx.store.dunningPolicy(), attempt, kind, now);
  if (decision.action === "retry") {
    const next = recordFailedAttempt(inv, decision.at, result.message);
    ctx.store.putInvoice(next);
    emit(ctx, "invoice.payment_failed", inv.id, inv.customerId, { attempt, nextAttemptAt: decision.at, code: result.code });
    flagPastDue(ctx, next);
    return { outcome: "retry_scheduled", invoice: next, message: result.message };
  }
  const failed = markUncollectible(recordFailedAttempt(inv, null, result.message));
  ctx.store.putInvoice(failed);
  emit(ctx, "invoice.payment_failed", inv.id, inv.customerId, { attempt, nextAttemptAt: null, code: result.code, final: true });
  emit(ctx, "invoice.uncollectible", inv.id, inv.customerId, { reason: decision.reason });
  applyFinalAction(ctx, failed, decision.final);
  return { outcome: "gave_up", invoice: failed, message: decision.reason };
}

/** A gateway charge is identified by its invoice and attempt (its idempotency key) and the gateway's reference. */
function isRecorded(ctx: Ctx, invoiceId: string, attempt: number, ref: string): boolean {
  return ctx.store.listPaymentsForInvoice(invoiceId).some((p) => p.attempt === attempt && p.gatewayRef === ref);
}

function flagPastDue(ctx: Ctx, inv: Invoice): void {
  if (!inv.subscriptionId) return;
  const sub = ctx.store.getSubscription(inv.subscriptionId);
  if (!sub || (sub.status !== "active" && sub.status !== "trialing")) return;
  ctx.store.updateSubscription(sub, markPastDue(sub));
  emit(ctx, "subscription.past_due", sub.id, sub.customerId, { invoiceId: inv.id });
}

function reactivateAfterPayment(ctx: Ctx, inv: Invoice): void {
  if (!inv.subscriptionId) return;
  const sub = ctx.store.getSubscription(inv.subscriptionId);
  if (!sub || (sub.status !== "past_due" && sub.status !== "unpaid")) return;
  // Only the invoice for the current period brings the subscription back; paying an old one does not.
  const open = ctx.store.listInvoicesForSubscription(sub.id).some((i) => i.status === "open" && i.id !== inv.id);
  if (open) return;
  ctx.store.updateSubscription(sub, markPaid(sub));
  emit(ctx, "subscription.reactivated", sub.id, sub.customerId, { invoiceId: inv.id });
}

function applyFinalAction(ctx: Ctx, inv: Invoice, action: "cancel" | "mark_unpaid" | "pause"): void {
  if (!inv.subscriptionId) return;
  const sub = ctx.store.getSubscription(inv.subscriptionId);
  if (!sub || sub.status === "canceled") return;
  const now = ctx.clock.now();
  if (action === "cancel") {
    ctx.store.updateSubscription(sub, cancelNow(sub, now, "payment failed"));
    emit(ctx, "subscription.canceled", sub.id, sub.customerId, { reason: "payment failed" });
    cancelPendingChanges(ctx, sub, "the subscription was canceled after failed payments");
  } else if (sub.status === "paused") {
    // Already paused (by the customer, while dunning ran): it stays paused; "pause" and "mark_unpaid" have nothing to
    // add, and a paused subscription cannot become unpaid (BUG-23).
    return;
  } else if (action === "pause") {
    // Already unpaid: it stays as it is ("unpaid -> paused" is not a transition, and writing an unchanged
    // subscription is refused).
    if (sub.status !== "unpaid") {
      ctx.store.updateSubscription(sub, pause(sub, now, null));
      emit(ctx, "subscription.paused", sub.id, sub.customerId, { reason: "payment failed" });
    }
  } else {
    ctx.store.updateSubscription(sub, markUnpaid(sub));
    emit(ctx, "subscription.unpaid", sub.id, sub.customerId, { invoiceId: inv.id });
  }
  // A paused subscription stays paused when dunning gives up on one of its older invoices: it gets no service either
  // way, "paused -> unpaid" is not a transition, and the invoice is uncollectible like any other.
}

/** Collect every open invoice that is waiting for a first charge or whose retry time has come. */
export async function collectDue(ctx: Ctx, limit = 200): Promise<CollectResult[]> {
  const now = ctx.clock.now();
  const seen = new Set<string>();
  const results: CollectResult[] = [];
  for (const inv of [...ctx.store.unattemptedInvoices(limit), ...ctx.store.invoicesDueForRetry(now, limit)]) {
    if (seen.has(inv.id)) continue;
    seen.add(inv.id);
    try {
      results.push(await collect(ctx, inv.id, { attemptCount: inv.attemptCount }));
    } catch (e) {
      // Recording this result failed and was rolled back; the next run repeats the same attempt with the same key,
      // so no money is lost. One invoice must not stop every other customer from being charged (BUG-23).
      results.push({ outcome: "error", invoice: inv, message: redactCardData(e instanceof Error ? e.message : String(e)) });
    }
  }
  return results;
}

/** Take an invoice out of the retry loop and mark it paid because the money arrived another way (bank transfer, cash). */
export function recordManualPayment(ctx: Ctx, invoiceId: string, reference: string): Invoice {
  return ctx.store.tx(() => {
    const inv = ctx.store.requireInvoice(invoiceId);
    if (inv.status !== "open" && inv.status !== "uncollectible") throw new StateError(`a ${inv.status} invoice cannot be paid`, { id: inv.id });
    const amount = amountRemaining(inv);
    const now = ctx.clock.now();
    const payment: Payment = {
      id: idFor("payment"), invoiceId: inv.id, customerId: inv.customerId, amount, currency: inv.currency, status: "succeeded",
      gatewayRef: `manual:${reference}`, failureCode: null, failureMessage: null, refunded: 0, attempt: inv.attemptCount, createdAt: now,
    };
    ctx.store.putPayment(payment);
    const paid = applyPayment({ ...inv, status: "open" }, amount, now);
    ctx.store.putInvoice(paid);
    emit(ctx, "payment.succeeded", payment.id, inv.customerId, { invoiceId: inv.id, amount, manual: true });
    emit(ctx, "invoice.paid", inv.id, inv.customerId, { number: inv.number, amount, manual: true });
    reactivateAfterPayment(ctx, paid);
    return paid;
  });
}

export function voidOpenInvoice(ctx: Ctx, invoiceId: string): Invoice {
  return ctx.store.tx(() => {
    const inv = ctx.store.requireInvoice(invoiceId);
    const now = ctx.clock.now();
    const voided = voidInvoice(inv, now);
    ctx.store.putInvoice(voided);
    // Give back what the voided invoice took from the customer's balance, and take back what it gave.
    if (inv.creditApplied > 0) ctx.store.adjustBalance(inv.customerId, inv.creditApplied, "invoice voided: credit returned", inv.id, now);
    if (inv.balanceCredited > 0) ctx.store.adjustBalance(inv.customerId, -inv.balanceCredited, "invoice voided: credit withdrawn", inv.id, now);
    emit(ctx, "invoice.voided", inv.id, inv.customerId, { number: inv.number });
    return voided;
  });
}

export function markInvoiceUncollectible(ctx: Ctx, invoiceId: string): Invoice {
  return ctx.store.tx(() => {
    const inv = ctx.store.requireInvoice(invoiceId);
    const next = markUncollectible(inv);
    ctx.store.putInvoice(next);
    emit(ctx, "invoice.uncollectible", inv.id, inv.customerId, { reason: "marked by an operator" });
    return next;
  });
}

export interface RefundOutcome {
  readonly refund: Refund;
  readonly creditNote: CreditNote;
  readonly payment: Payment;
}

/** A refund lock older than this was left by a process that died mid-refund; it is taken over. */
const STALE_REFUND_LOCK_MS = 5 * 60_000;

/**
 * Refund part or all of a payment, to the card or to the customer's balance. The payment is locked (in the settings
 * table, so the lock holds across processes) before the gateway is called: a second refund of the same payment that
 * overlaps is refused before it reaches the gateway, instead of being paid out and then not recorded (BUG-31).
 */
export async function refund(ctx: Ctx, input: RefundInput): Promise<RefundOutcome> {
  const lock = `refund-lock:${input.paymentId}`;
  const payment = ctx.store.tx(() => {
    const p = ctx.store.requirePayment(input.paymentId);
    const held = ctx.store.getSetting<{ at: number } | null>(lock, null);
    if (held && ctx.clock.now() - held.at < STALE_REFUND_LOCK_MS) {
      throw new StateError("another refund of this payment is in progress; retry when it has finished", { paymentId: p.id });
    }
    const left = refundable(p);
    const amount = input.amount ?? left;
    if (amount <= 0) throw new ValidationError("nothing is left to refund on this payment");
    if (amount > left) throw new ValidationError("refund is more than what is left to refund", { refundable: left, amount });
    ctx.store.setSetting(lock, { at: ctx.clock.now() });
    return p;
  });
  try {
    return await refundLocked(ctx, input, payment);
  } finally {
    ctx.store.tx(() => ctx.store.deleteSetting(lock));
  }
}

async function refundLocked(ctx: Ctx, input: RefundInput, payment: Payment): Promise<RefundOutcome> {
  const amount = input.amount ?? refundable(payment);
  let gatewayRef = "balance";
  if (!input.toBalance) {
    const res = await ctx.gateway.refund({
      chargeRef: payment.gatewayRef,
      amount,
      currency: payment.currency,
      idempotencyKey: `refund:${payment.id}:${payment.refunded}:${amount}`,
    });
    if (!res.ok) throw new StateError(`the gateway refused the refund: ${redactCardData(res.message)}`, { code: res.code });
    gatewayRef = res.ref;
  }

  return ctx.store.tx(() => {
    const fresh = ctx.store.requirePayment(payment.id);
    if (fresh.refunded !== payment.refunded) throw new StateError("the payment was refunded meanwhile; retry", { paymentId: payment.id });
    const now = ctx.clock.now();
    const updated = applyRefund(fresh, amount);
    ctx.store.putPayment(updated);
    const r: Refund = {
      id: idFor("refund"), paymentId: payment.id, invoiceId: payment.invoiceId, customerId: payment.customerId,
      amount, currency: payment.currency, reason: input.reason, gatewayRef, createdAt: now,
    };
    ctx.store.putRefund(r);
    if (input.toBalance) ctx.store.adjustBalance(payment.customerId, amount, "refund to balance", r.id, now);
    const year = new Date(now).getUTCFullYear();
    const note: CreditNote = {
      id: idFor("creditNote"), number: formatCreditNoteNumber(year, ctx.store.nextSequence(`credit_note:${year}`)),
      invoiceId: payment.invoiceId, customerId: payment.customerId, amount, currency: payment.currency,
      kind: input.toBalance ? "balance" : "refund", reason: input.reason, createdAt: now,
    };
    ctx.store.putCreditNote(note);
    emit(ctx, "refund.created", r.id, payment.customerId, { paymentId: payment.id, amount, toBalance: input.toBalance });
    emit(ctx, "credit_note.created", note.id, payment.customerId, { number: note.number, amount });
    return { refund: r, creditNote: note, payment: updated };
  });
}
