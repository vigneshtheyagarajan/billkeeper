import type { Ctx } from "./context.js";
import { checkRange } from "./reports.js";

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
 * A running account for one customer: what they were billed, what they paid, which credit was used, and every credit
 * note with its refund, in time order, with the amount still owed after every line. Void invoices are left out.
 *
 * The convention (docs/testing.md, D36): an invoice adds its total; a payment and credit used subtract; every refund
 * appears twice, as its credit note (subtracting the amount, kind "credit") and as the money given back (adding it,
 * kind "refund"), so a refund never changes what is owed; a charge that went to the account credit because the invoice
 * was closed meanwhile is not a payment of that invoice. After the last activity the closing balance is what is still
 * owed on open and uncollectible invoices; account credit is reported separately as `creditBalance`.
 */
export function customerStatement(ctx: Ctx, customerId: string, from: number, to: number): Statement {
  checkRange(from, to);
  const customer = ctx.store.requireCustomer(customerId);
  const raw: Raw[] = [];
  // Payments that were put on the account credit instead (the invoice was closed while the charge was in flight) have
  // a ledger entry pointing at them; they did not pay the invoice.
  const creditedToBalance = new Set(ctx.store.listBalanceEntries(customerId).map((e) => e.ref).filter((r): r is string => r !== null));
  const notes = ctx.store.listCreditNotesForCustomer(customerId);
  for (const inv of ctx.store.listInvoicesForCustomer(customerId)) {
    if (inv.status === "void") continue;
    raw.push({ at: inv.finalizedAt ?? inv.createdAt, order: 0, kind: "invoice", reference: inv.number ?? inv.id, description: `Invoice ${inv.number ?? inv.id}`, amount: inv.total });
    if (inv.creditApplied > 0) raw.push({ at: inv.finalizedAt ?? inv.createdAt, order: 1, kind: "credit_used", reference: inv.number ?? inv.id, description: "Account credit applied", amount: -inv.creditApplied });
    for (const p of ctx.store.listPaymentsForInvoice(inv.id)) {
      if (p.status === "succeeded" && !creditedToBalance.has(p.id)) raw.push({ at: p.createdAt, order: 2, kind: "payment", reference: p.id, description: `Payment for ${inv.number ?? inv.id}`, amount: -p.amount });
    }
    for (const n of notes) {
      if (n.invoiceId === inv.id) raw.push({ at: n.createdAt, order: 3, kind: "credit", reference: n.number, description: `Credit note ${n.number} for ${inv.number ?? inv.id}`, amount: -n.amount });
    }
    for (const r of ctx.store.listRefundsForInvoice(inv.id)) {
      const where = r.gatewayRef === "balance" ? " to account credit" : "";
      raw.push({ at: r.createdAt, order: 4, kind: "refund", reference: r.id, description: `Refund${where}${r.reason ? `: ${r.reason}` : ""}`, amount: r.amount });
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
