import { StateError, ValidationError } from "../util/errors.js";
import type { Payment } from "../core/payments.js";
import { type Ctx, emit } from "./context.js";
import { cancelPendingChanges } from "./scheduled.js";

/**
 * Review and reversal of the credit left by the 0.1.0 replay bug: when two collectors recorded the same gateway
 * charge, the second record was kept as a second succeeded payment and, because the invoice had meanwhile been paid,
 * its amount was credited to the customer's balance. No money was taken twice; the credit was money never received.
 *
 * Nothing here runs by itself. An operator lists the cases (`billkeeper replay-credits`) and reverses them
 * (`--reverse <payment id>` or `--reverse all`). A reversal never touches an invoice: it marks the second record
 * "duplicate" (so it counts nowhere) and takes back as much of the credit as is still on the balance. Credit that has
 * already paid later invoices is reported, not re-billed: whether to ask the customer for it is the operator's call.
 */

/** The reason 0.1.0 gave the balance entry it made from a stale, successful charge. */
export const REPLAY_CREDIT_REASON = "payment received for an invoice that was closed meanwhile";

export interface ReplayCredit {
  readonly customerId: string;
  readonly invoiceId: string;
  readonly invoiceNumber: string | null;
  readonly currency: string;
  readonly originalPaymentId: string;
  readonly duplicatePaymentId: string;
  readonly status: Payment["status"];
  /** What the duplicate record put on the balance (0 for a duplicated failed charge). */
  readonly credited: number;
  /** How much a reversal would take back now: the credit, up to the customer's current balance. */
  readonly recoverable: number;
  /** The part of the credit the balance no longer holds: it has already paid later invoices. */
  readonly alreadyUsed: number;
  readonly reversed: boolean;
}

/** Every second record of an already recorded gateway charge, oldest first. Read-only. */
export function findReplayCredits(ctx: Ctx): ReplayCredit[] {
  const out: ReplayCredit[] = [];
  const balances = new Map<string, number>();
  for (const row of ctx.store.db.all("SELECT DISTINCT invoice_id FROM payments ORDER BY invoice_id")) {
    const invoiceId = String(row["invoice_id"]);
    const payments = inRecordOrder(ctx, invoiceId);
    for (const dup of payments) {
      const original = originalOf(payments, dup);
      if (!original) continue;
      const inv = ctx.store.requireInvoice(invoiceId);
      const credited = creditFrom(ctx, dup);
      const reversed = dup.status === "duplicate";
      // Reversals are taken in order from one balance, so later cases see what earlier ones would take.
      const balance = balances.get(dup.customerId) ?? ctx.store.requireCustomer(dup.customerId).balance;
      const recoverable = reversed ? 0 : Math.min(credited, Math.max(0, balance));
      balances.set(dup.customerId, balance - recoverable);
      out.push({
        customerId: dup.customerId, invoiceId, invoiceNumber: inv.number, currency: dup.currency,
        originalPaymentId: original.id, duplicatePaymentId: dup.id, status: dup.status,
        credited, recoverable, alreadyUsed: reversed ? 0 : credited - recoverable, reversed,
      });
    }
  }
  return out;
}

export interface Reversal {
  readonly duplicatePaymentId: string;
  readonly recovered: number;
  readonly alreadyUsed: number;
}

/** Reverse one case: mark the record "duplicate" and take back what is left of its credit, in one transaction. */
export function reverseReplayCredit(ctx: Ctx, duplicatePaymentId: string, note: string): Reversal {
  if (note.trim() === "") throw new ValidationError("a note is required: it goes on the customer's balance history");
  return ctx.store.tx(() => {
    const dup = ctx.store.requirePayment(duplicatePaymentId);
    if (dup.status === "duplicate") throw new StateError("this payment record was already reversed", { paymentId: dup.id });
    const original = originalOf(inRecordOrder(ctx, dup.invoiceId), dup);
    if (!original) throw new ValidationError("this payment is not a second record of an earlier one (same invoice, attempt and gateway reference)", { paymentId: dup.id });
    if (dup.refunded > 0) throw new StateError("this duplicate record was refunded; sort it out by hand (the refund may have returned real money)", { paymentId: dup.id, refunded: dup.refunded });
    const credited = creditFrom(ctx, dup);
    const now = ctx.clock.now();
    ctx.store.putPayment({ ...dup, status: "duplicate" });
    const balance = ctx.store.requireCustomer(dup.customerId).balance;
    const recovered = Math.min(credited, Math.max(0, balance));
    if (recovered > 0) {
      ctx.store.adjustBalance(dup.customerId, -recovered, `reversal of a credit from a duplicate payment record: ${note.trim()}`, dup.id, now);
      emit(ctx, "customer.balance_adjusted", dup.customerId, dup.customerId, { amount: -recovered, reason: "duplicate payment reversed", paymentId: dup.id });
    }
    const alreadyUsed = credited - recovered;
    emit(ctx, "payment.duplicate_reversed", dup.id, dup.customerId, { invoiceId: dup.invoiceId, originalPaymentId: original.id, credited, recovered, alreadyUsed, note: note.trim() });
    return { duplicatePaymentId: dup.id, recovered, alreadyUsed };
  });
}

/**
 * An invoice's payments in the order they were recorded (SQLite rowid). Both records of one charge usually carry the
 * same timestamp, so created_at cannot tell which came second, and ids are random.
 */
function inRecordOrder(ctx: Ctx, invoiceId: string): Payment[] {
  return ctx.store.db.all("SELECT data FROM payments WHERE invoice_id = ? ORDER BY rowid", invoiceId).map((r) => JSON.parse(String(r["data"])) as Payment);
}

/** The earlier record of the same charge, if `p` is a second one: same invoice, attempt and gateway reference. */
function originalOf(payments: readonly Payment[], p: Payment): Payment | undefined {
  if (p.gatewayRef.startsWith("manual:")) return undefined;
  const index = payments.findIndex((x) => x.id === p.id);
  return payments.slice(0, index).find((x) => x.status !== "duplicate" && x.attempt === p.attempt && x.gatewayRef === p.gatewayRef);
}

/** What the duplicate record put on the balance: the 0.1.0 entry that references it. */
function creditFrom(ctx: Ctx, dup: Payment): number {
  return ctx.store
    .listBalanceEntries(dup.customerId)
    .filter((e) => e.ref === dup.id && e.reason === REPLAY_CREDIT_REASON)
    .reduce((s, e) => s + e.amount, 0);
}

export interface PendingOnEndedRepair {
  readonly applied: boolean;
  readonly changes: Array<{ changeId: string; subscriptionId: string; endedAt: number }>;
}

/**
 * The safe repair for "pending-change-on-ended-subscription": such a change can never apply (its subscription is
 * canceled), no money depends on it, and canceling it is exactly what the engine does when a subscription ends. With
 * `apply` false nothing is written. Each change is canceled in its own transaction with the usual event.
 */
export function repairPendingOnEnded(ctx: Ctx, apply: boolean): PendingOnEndedRepair {
  const rows = ctx.store.db.all(
    "SELECT c.id, c.subscription_id FROM scheduled_changes c JOIN subscriptions s ON s.id = c.subscription_id WHERE c.status = 'pending' AND s.status = 'canceled' ORDER BY c.subscription_id, c.effective_at, c.id",
  );
  const changes = rows.map((r) => {
    const sub = ctx.store.requireSubscription(String(r["subscription_id"]));
    return { changeId: String(r["id"]), subscriptionId: sub.id, endedAt: sub.endedAt ?? sub.canceledAt ?? 0 };
  });
  if (apply) {
    const bySub = new Map(changes.map((c) => [c.subscriptionId, c]));
    for (const subscriptionId of bySub.keys()) {
      ctx.store.tx(() => cancelPendingChanges(ctx, ctx.store.requireSubscription(subscriptionId), "the subscription had already ended (canceled by billkeeper repair)"));
    }
  }
  return { applied: apply, changes };
}

