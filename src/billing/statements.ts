import type { ScheduledChange } from "../core/schedule.js";
import type { Ctx } from "./context.js";

/** "scheduled_change": a scheduled change was made, applied, skipped or canceled (amount 0: its money is on invoices). */
export type StatementKind = "invoice" | "payment" | "refund" | "credit" | "credit_used" | "scheduled_change";

export interface StatementLine {
  readonly at: number;
  readonly kind: StatementKind;
  readonly reference: string;
  readonly description: string;
  /** Positive increases what the customer owes; negative reduces it. */
  readonly amount: number;
  readonly balanceOwed: number;
  /** On scheduled_change lines, and on invoice lines for invoices a scheduled change caused or shaped. */
  readonly scheduledChangeId?: string;
}

export interface Statement {
  readonly customerId: string;
  readonly currency: string | null;
  readonly from: number;
  readonly to: number;
  readonly openingOwed: number;
  readonly closingOwed: number;
  readonly creditBalance: number;
  readonly lines: StatementLine[];
}

interface Raw {
  readonly at: number;
  readonly order: number;
  readonly kind: StatementKind;
  readonly reference: string;
  readonly scheduledChangeId?: string;
  readonly description: string;
  readonly amount: number;
}

/**
 * A running account for one customer: what they were billed, what they paid, what was refunded and which credit was
 * used, in time order, with the amount still owed after every line. Void invoices are left out; a refund to the card
 * raises what is owed again only if the invoice was paid by that payment.
 */
export function customerStatement(ctx: Ctx, customerId: string, from: number, to: number): Statement {
  const customer = ctx.store.requireCustomer(customerId);
  const raw: Raw[] = [];
  for (const inv of ctx.store.listInvoicesForCustomer(customerId)) {
    if (inv.status === "void") continue;
    const changeId = inv.lines.find((l) => l.scheduledChangeId !== undefined)?.scheduledChangeId;
    raw.push({
      at: inv.finalizedAt ?? inv.createdAt, order: 0, kind: "invoice", reference: inv.number ?? inv.id,
      description: `Invoice ${inv.number ?? inv.id}${changeId !== undefined ? ` (scheduled change ${changeId})` : ""}`, amount: inv.total,
      ...(changeId !== undefined ? { scheduledChangeId: changeId } : {}),
    });
    if (inv.creditApplied > 0) raw.push({ at: inv.finalizedAt ?? inv.createdAt, order: 1, kind: "credit_used", reference: inv.number ?? inv.id, description: "Account credit applied", amount: -inv.creditApplied });
    for (const p of ctx.store.listPaymentsForInvoice(inv.id)) {
      if (p.status === "succeeded") raw.push({ at: p.createdAt, order: 2, kind: "payment", reference: p.id, description: `Payment for ${inv.number ?? inv.id}`, amount: -p.amount });
    }
    for (const r of ctx.store.listRefundsForInvoice(inv.id)) {
      raw.push({ at: r.createdAt, order: 3, kind: "refund", reference: r.id, description: `Refund${r.reason ? `: ${r.reason}` : ""}`, amount: r.amount });
    }
  }
  for (const sub of ctx.store.listSubscriptionsForCustomer(customerId)) {
    for (const c of ctx.store.listScheduledChanges(sub.id)) {
      const what = describeChange(c);
      const when = new Date(c.effectiveAt).toISOString().slice(0, 16).replace("T", " ");
      raw.push({ at: c.createdAt, order: 4, kind: "scheduled_change", reference: c.id, description: `Scheduled for ${when} UTC: ${what}`, amount: 0, scheduledChangeId: c.id });
      if (c.settledAt !== null) {
        const settled = c.status === "applied" ? `Applied: ${what}` : `${c.status === "skipped" ? "Skipped" : "Canceled"}: ${what} (${c.note ?? ""})`;
        raw.push({ at: c.settledAt, order: 4, kind: "scheduled_change", reference: c.id, description: settled, amount: 0, scheduledChangeId: c.id });
      }
    }
  }
  raw.sort((a, b) => a.at - b.at || a.order - b.order || a.reference.localeCompare(b.reference));
  let owed = 0;
  let opening = 0;
  const lines: StatementLine[] = [];
  for (const r of raw) {
    owed += r.amount;
    if (r.at < from) {
      opening = owed;
      continue;
    }
    if (r.at >= to) continue;
    lines.push({ at: r.at, kind: r.kind, reference: r.reference, description: r.description, amount: r.amount, balanceOwed: owed, ...(r.scheduledChangeId !== undefined ? { scheduledChangeId: r.scheduledChangeId } : {}) });
  }
  const closing = lines.length > 0 ? (lines[lines.length - 1] as StatementLine).balanceOwed : opening;
  return { customerId, currency: customer.currency, from, to, openingOwed: opening, closingOwed: closing, creditBalance: customer.balance, lines };
}

/** "plan -> Pro, 3 seats", "remove the coupon", "cancel". */
function describeChange(c: ScheduledChange): string {
  const a = c.action;
  if (a.type === "cancel") return "cancel the subscription";
  const parts: string[] = [];
  if (a.planId !== null) parts.push(`plan ${a.planId}`);
  if (a.quantity !== null) parts.push(`quantity ${a.quantity}`);
  if (a.coupon !== null) parts.push(a.coupon.type === "set" ? `coupon ${a.coupon.couponId}` : "remove the coupon");
  return parts.join(", ");
}

