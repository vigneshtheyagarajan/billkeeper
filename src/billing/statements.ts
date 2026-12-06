import type { Ctx } from "./context.js";

export type StatementKind = "invoice" | "payment" | "refund" | "credit" | "credit_used";

export interface StatementLine {
  readonly at: number;
  readonly kind: StatementKind;
  readonly reference: string;
  readonly description: string;
  /** Positive increases what the customer owes; negative reduces it. */
  readonly amount: number;
  readonly balanceOwed: number;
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
    raw.push({ at: inv.finalizedAt ?? inv.createdAt, order: 0, kind: "invoice", reference: inv.number ?? inv.id, description: `Invoice ${inv.number ?? inv.id}`, amount: inv.total });
    if (inv.creditApplied > 0) raw.push({ at: inv.finalizedAt ?? inv.createdAt, order: 1, kind: "credit_used", reference: inv.number ?? inv.id, description: "Account credit applied", amount: -inv.creditApplied });
    for (const p of ctx.store.listPaymentsForInvoice(inv.id)) {
      if (p.status === "succeeded") raw.push({ at: p.createdAt, order: 2, kind: "payment", reference: p.id, description: `Payment for ${inv.number ?? inv.id}`, amount: -p.amount });
    }
    for (const r of ctx.store.listRefundsForInvoice(inv.id)) {
      raw.push({ at: r.createdAt, order: 3, kind: "refund", reference: r.id, description: `Refund${r.reason ? `: ${r.reason}` : ""}`, amount: r.amount });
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
    lines.push({ at: r.at, kind: r.kind, reference: r.reference, description: r.description, amount: r.amount, balanceOwed: owed });
  }
  const closing = lines.length > 0 ? (lines[lines.length - 1] as StatementLine).balanceOwed : opening;
  return { customerId, currency: customer.currency, from, to, openingOwed: opening, closingOwed: closing, creditBalance: customer.balance, lines };
}
