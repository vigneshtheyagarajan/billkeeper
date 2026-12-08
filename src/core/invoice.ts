import { StateError, ValidationError } from "../util/errors.js";
import { type Coupon, discountFor } from "./discounts.js";
import { type TaxBreakdown, type TaxRate, computeTax } from "./tax.js";

export type InvoiceStatus = "draft" | "open" | "paid" | "void" | "uncollectible";
export const INVOICE_STATUSES: readonly InvoiceStatus[] = ["draft", "open", "paid", "void", "uncollectible"];

export type LineKind = "subscription" | "usage" | "proration_credit" | "proration_charge" | "adjustment";

export interface InvoiceLine {
  readonly id: string;
  readonly kind: LineKind;
  readonly description: string;
  readonly quantity: number;
  /** Informational: the unit price behind `amount` where one exists. */
  readonly unitAmount: number;
  /** Before discount and tax. Negative for credits. */
  readonly amount: number;
  readonly discountAmount: number;
  readonly taxAmount: number;
  readonly taxable: boolean;
  readonly discountable: boolean;
  readonly planId: string | null;
  readonly periodStart: number | null;
  readonly periodEnd: number | null;
  /** Present when the line exists because of a scheduled change (its proration, the period it started, its renewal). */
  readonly scheduledChangeId?: string;
}

export interface Invoice {
  readonly id: string;
  /** Assigned when the invoice is finalized; drafts have none. */
  readonly number: string | null;
  readonly customerId: string;
  readonly subscriptionId: string | null;
  readonly currency: string;
  readonly status: InvoiceStatus;
  readonly lines: readonly InvoiceLine[];
  /** Sum of line amounts. */
  readonly subtotal: number;
  readonly discountTotal: number;
  readonly couponId: string | null;
  /** Tax added on top of the subtotal (exclusive rates). */
  readonly taxExclusive: number;
  /** Tax already contained in line amounts (inclusive rates); informational. */
  readonly taxInclusive: number;
  readonly taxBreakdown: readonly TaxBreakdown[];
  readonly reverseCharge: boolean;
  /** subtotal - discountTotal + taxExclusive, never below zero. */
  readonly total: number;
  /** A negative total is not payable: the shortfall becomes customer credit instead. */
  readonly balanceCredited: number;
  /** Customer credit used against `total`. */
  readonly creditApplied: number;
  /** total - creditApplied: what must be collected. */
  readonly amountDue: number;
  readonly amountPaid: number;
  readonly periodStart: number | null;
  readonly periodEnd: number | null;
  readonly createdAt: number;
  readonly finalizedAt: number | null;
  readonly dueAt: number | null;
  readonly paidAt: number | null;
  readonly voidedAt: number | null;
  readonly attemptCount: number;
  readonly nextAttemptAt: number | null;
  readonly lastError: string | null;
}

export interface LineInput {
  readonly kind: LineKind;
  readonly description: string;
  readonly quantity: number;
  readonly unitAmount: number;
  readonly amount: number;
  readonly taxable?: boolean;
  readonly discountable?: boolean;
  readonly planId?: string | null;
  readonly periodStart?: number | null;
  readonly periodEnd?: number | null;
  readonly scheduledChangeId?: string;
}

export interface BuildArgs {
  readonly id: string;
  readonly customerId: string;
  readonly subscriptionId: string | null;
  readonly currency: string;
  readonly lines: readonly (LineInput & { readonly id: string })[];
  readonly coupon: Coupon | null;
  readonly taxRates: readonly TaxRate[];
  readonly reverseCharge: boolean;
  readonly taxRounding: "per_line" | "per_invoice";
  readonly periodStart: number | null;
  readonly periodEnd: number | null;
  readonly now: number;
  readonly dueInMs: number;
  /** The customer's credit balance available to apply (minor units). */
  readonly creditAvailable: number;
}

/**
 * Build a finished-but-unnumbered invoice from its lines. Order of operations (the order matters for the totals):
 * 1. subtotal = sum of line amounts;
 * 2. coupon discount on the eligible lines;
 * 3. tax on each line's amount after its discount;
 * 4. total = subtotal - discount + exclusive tax, floored at zero (a negative total becomes customer credit);
 * 5. customer credit is applied to the total, leaving amountDue.
 */
export function buildInvoice(a: BuildArgs): Invoice {
  const lines0 = a.lines;
  if (lines0.length === 0) throw new ValidationError("an invoice needs at least one line");
  const subtotal = lines0.reduce((s, l) => s + l.amount, 0);

  const discount = a.coupon
    ? discountFor(a.coupon, lines0.map((l) => ({ amount: l.amount, discountable: l.discountable ?? discountableByDefault(l.kind) })), a.currency)
    : { total: 0, perLine: lines0.map(() => 0) };

  const tax = computeTax(
    lines0.map((l, i) => ({ amount: l.amount - (discount.perLine[i] as number), taxable: l.taxable ?? true })),
    a.reverseCharge ? [] : a.taxRates,
    a.currency,
    a.taxRounding,
  );

  const lines: InvoiceLine[] = lines0.map((l, i) => ({
    id: l.id,
    kind: l.kind,
    description: l.description,
    quantity: l.quantity,
    unitAmount: l.unitAmount,
    amount: l.amount,
    discountAmount: discount.perLine[i] as number,
    taxAmount: tax.perLine[i] as number,
    taxable: l.taxable ?? true,
    discountable: l.discountable ?? discountableByDefault(l.kind),
    planId: l.planId ?? null,
    periodStart: l.periodStart ?? null,
    periodEnd: l.periodEnd ?? null,
    ...(l.scheduledChangeId !== undefined ? { scheduledChangeId: l.scheduledChangeId } : {}),
  }));

  const raw = subtotal - discount.total + tax.exclusiveTotal;
  const total = Math.max(0, raw);
  const balanceCredited = raw < 0 ? -raw : 0;
  const creditApplied = Math.min(Math.max(0, a.creditAvailable), total);
  const amountDue = total - creditApplied;
  const settled = amountDue === 0;
  const invoice: Invoice = {
    id: a.id,
    number: null,
    customerId: a.customerId,
    subscriptionId: a.subscriptionId,
    currency: a.currency,
    status: settled ? "paid" : "open",
    lines,
    subtotal,
    discountTotal: discount.total,
    couponId: a.coupon && discount.total > 0 ? a.coupon.id : null,
    taxExclusive: tax.exclusiveTotal,
    taxInclusive: tax.inclusiveTotal,
    taxBreakdown: tax.breakdown,
    reverseCharge: a.reverseCharge,
    total,
    balanceCredited,
    creditApplied,
    amountDue,
    amountPaid: 0,
    periodStart: a.periodStart,
    periodEnd: a.periodEnd,
    createdAt: a.now,
    finalizedAt: null,
    dueAt: a.now + a.dueInMs,
    paidAt: settled ? a.now : null,
    voidedAt: null,
    attemptCount: 0,
    nextAttemptAt: null,
    lastError: null,
  };
  assertInvariants(invoice);
  return invoice;
}

export class InvoiceInvariantError extends Error {
  constructor(message: string) {
    super(`invoice invariant broken: ${message}`);
    this.name = "InvoiceInvariantError";
  }
}

/** The arithmetic every stored invoice must satisfy. Throws InvoiceInvariantError on the first violation. */
/** Only subscription and usage lines take a coupon by default; credits, prorations and adjustments do not (BUG-11). */
function discountableByDefault(kind: InvoiceLine["kind"]): boolean {
  return kind === "subscription" || kind === "usage";
}

export function assertInvariants(inv: Invoice): void {
  const sum = (f: (l: InvoiceLine) => number): number => inv.lines.reduce((s, l) => s + f(l), 0);
  if (sum((l) => l.amount) !== inv.subtotal) throw new InvoiceInvariantError("line amounts do not add up to the subtotal");
  if (sum((l) => l.discountAmount) !== inv.discountTotal) throw new InvoiceInvariantError("line discounts do not add up to the discount total");
  if (sum((l) => l.taxAmount) !== inv.taxExclusive + inv.taxInclusive) throw new InvoiceInvariantError("line taxes do not add up to the tax totals");
  const raw = inv.subtotal - inv.discountTotal + inv.taxExclusive;
  if (inv.total !== Math.max(0, raw)) throw new InvoiceInvariantError("total is not subtotal - discount + tax (floored at zero)");
  if (inv.balanceCredited !== Math.max(0, -raw)) throw new InvoiceInvariantError("balanceCredited does not match the shortfall");
  if (inv.creditApplied < 0 || inv.creditApplied > inv.total) throw new InvoiceInvariantError("creditApplied is outside 0..total");
  if (inv.amountDue !== inv.total - inv.creditApplied) throw new InvoiceInvariantError("amountDue is not total - creditApplied");
  if (inv.amountPaid < 0 || inv.amountPaid > inv.amountDue) throw new InvoiceInvariantError("amountPaid is outside 0..amountDue");
  if (inv.status === "paid" && inv.amountPaid !== inv.amountDue) throw new InvoiceInvariantError("a paid invoice must be fully paid");
}

export function amountRemaining(inv: Invoice): number {
  return inv.amountDue - inv.amountPaid;
}

export function formatInvoiceNumber(prefix: string, year: number, sequence: number): string {
  return `${prefix}-${year}-${String(sequence).padStart(6, "0")}`;
}

export function finalize(inv: Invoice, number: string, now: number): Invoice {
  if (inv.number !== null) return inv;
  return { ...inv, number, finalizedAt: now };
}

export function applyPayment(inv: Invoice, amount: number, now: number): Invoice {
  if (inv.status === "void") throw new ValidationError("a void invoice cannot be paid");
  if (!Number.isInteger(amount) || amount <= 0) throw new ValidationError("a payment must be a positive whole number of minor units");
  const paid = inv.amountPaid + amount;
  if (paid > inv.amountDue) throw new ValidationError("payment is more than the amount due", { due: amountRemaining(inv), amount });
  const full = paid === inv.amountDue;
  return { ...inv, amountPaid: paid, status: full ? "paid" : inv.status, paidAt: full ? now : inv.paidAt, nextAttemptAt: full ? null : inv.nextAttemptAt, lastError: full ? null : inv.lastError };
}

export function recordFailedAttempt(inv: Invoice, nextAttemptAt: number | null, error: string): Invoice {
  return { ...inv, attemptCount: inv.attemptCount + 1, nextAttemptAt, lastError: error };
}

export function markUncollectible(inv: Invoice): Invoice {
  // The wrong state is a conflict (409 invalid_state), like paying an invoice twice (BUG-57).
  if (inv.status !== "open") throw new StateError("only an open invoice can be marked uncollectible", { status: inv.status });
  return { ...inv, status: "uncollectible", nextAttemptAt: null };
}

export function voidInvoice(inv: Invoice, now: number): Invoice {
  if (inv.status !== "open" && inv.status !== "draft") throw new StateError("only an open or draft invoice can be voided", { status: inv.status }); // BUG-57
  if (inv.amountPaid > 0) throw new ValidationError("an invoice with payments on it cannot be voided; refund it instead");
  return { ...inv, status: "void", voidedAt: now, nextAttemptAt: null };
}

export function isOverdue(inv: Invoice, now: number): boolean {
  return inv.status === "open" && inv.dueAt !== null && inv.dueAt < now;
}
