import { idFor } from "../util/ids.js";
import { StateError } from "../util/errors.js";
import { type Coupon, consume, isExhausted } from "../core/discounts.js";
import type { Customer } from "../core/customer.js";
import {
  type Invoice,
  type LineInput,
  buildInvoice,
  finalize,
  formatInvoiceNumber,
} from "../core/invoice.js";
import { divRound, money } from "../core/money.js";
import { chargeFor, usageCharge } from "../core/pricing.js";
import type { Plan } from "../core/plans.js";
import { chargeDescription, creditDescription } from "../core/proration.js";
import type { Subscription } from "../core/subscription.js";
import { isReverseCharge, selectRates } from "../core/tax.js";
import { aggregate } from "../core/usage.js";
import { shortDate } from "../core/proration.js";
import { type Ctx, dueInMs, emit } from "./context.js";

export interface IssueArgs {
  readonly customer: Customer;
  readonly subscription: Subscription | null;
  readonly currency: string;
  readonly lines: readonly LineInput[];
  readonly periodStart: number | null;
  readonly periodEnd: number | null;
  /** Apply the subscription's coupon to this invoice (and use up one of its invoices). */
  readonly applyCoupon: boolean;
}

export interface Built {
  readonly invoice: Invoice;
  readonly coupon: Coupon | null;
}

function couponFor(ctx: Ctx, sub: Subscription | null, apply: boolean): { coupon: Coupon | null; redemptionLeft: boolean } {
  if (!apply || !sub || sub.couponId === null) return { coupon: null, redemptionLeft: false };
  const redemption = ctx.store.getRedemption(sub.id);
  if (!redemption || isExhausted(redemption)) return { coupon: null, redemptionLeft: false };
  const coupon = ctx.store.getCoupon(redemption.couponId);
  return { coupon: coupon ?? null, redemptionLeft: coupon !== undefined };
}

/** Build (but do not store) the invoice for these lines: discount, tax, credit balance and totals all computed. */
export function buildFor(ctx: Ctx, a: IssueArgs, id: string): Built {
  const config = ctx.store.taxConfig();
  const taxCtx = { country: a.customer.country, region: a.customer.region, business: a.customer.business, taxId: a.customer.taxId };
  const reverse = isReverseCharge(taxCtx, config);
  const rates = reverse ? [] : selectRates(ctx.store.listTaxRates(true), taxCtx, config);
  const { coupon } = couponFor(ctx, a.subscription, a.applyCoupon);
  const invoice = buildInvoice({
    id,
    customerId: a.customer.id,
    subscriptionId: a.subscription?.id ?? null,
    currency: a.currency,
    lines: a.lines.map((l) => ({ ...l, id: idFor("line") })),
    coupon,
    taxRates: rates,
    reverseCharge: reverse,
    taxRounding: config.rounding,
    periodStart: a.periodStart,
    periodEnd: a.periodEnd,
    now: ctx.clock.now(),
    dueInMs: dueInMs(ctx),
    creditAvailable: a.customer.currency === a.currency ? a.customer.balance : 0,
  });
  return { invoice, coupon };
}

/**
 * Create, number and store an invoice, move the customer's credit, use up a coupon invoice and record the events.
 * Must run inside a transaction: the number sequence, the balance ledger and the invoice commit together or not at all.
 */
export function issue(ctx: Ctx, a: IssueArgs): Invoice {
  if (!ctx.store.db.inTransaction) throw new StateError("invoices must be issued inside a transaction");
  const { invoice: built, coupon } = buildFor(ctx, a, idFor("invoice"));
  const now = ctx.clock.now();
  const year = new Date(now).getUTCFullYear();
  const number = formatInvoiceNumber(ctx.options.invoicePrefix, year, ctx.store.nextSequence(`invoice:${year}`));
  const invoice = finalize(built, number, now);
  ctx.store.putInvoice(invoice);
  emit(ctx, "invoice.created", invoice.id, invoice.customerId, { number, total: invoice.total, currency: invoice.currency });
  emit(ctx, "invoice.finalized", invoice.id, invoice.customerId, { number, amountDue: invoice.amountDue });
  if (invoice.creditApplied > 0) ctx.store.adjustBalance(invoice.customerId, -invoice.creditApplied, "applied to invoice", invoice.id, now);
  if (invoice.balanceCredited > 0) ctx.store.adjustBalance(invoice.customerId, invoice.balanceCredited, "credit from invoice", invoice.id, now);
  if (coupon && invoice.discountTotal > 0 && a.subscription) {
    const r = ctx.store.getRedemption(a.subscription.id);
    if (r) ctx.store.putRedemption(consume(r));
  }
  if (invoice.status === "paid") {
    emit(ctx, "invoice.paid", invoice.id, invoice.customerId, { number, settledBy: "credit" });
  }
  return invoice;
}

export function subscriptionLine(plan: Plan, quantity: number, start: number, end: number): LineInput {
  const priced = chargeFor(plan.pricing, quantity, plan.currency);
  return {
    kind: "subscription",
    description: `${plan.name} x ${quantity} (${shortDate(start)} to ${shortDate(end)})`,
    quantity,
    unitAmount: quantity > 0 ? Math.round(priced.amount.amount / quantity) : 0,
    amount: priced.amount.amount,
    planId: plan.id,
    periodStart: start,
    periodEnd: end,
  };
}

/** The usage charge for a finished period, or null when the plan has no usage price or nothing is billable. */
export function usageLine(ctx: Ctx, sub: Subscription, plan: Plan, start: number, end: number): LineInput | null {
  if (!plan.usage) return null;
  const records = ctx.store.usageInWindow(sub.id, plan.usage.meter, start, end);
  const used = aggregate(records, plan.usage.aggregation);
  const priced = usageCharge(plan.usage, used, plan.currency);
  if (priced.amount.amount === 0) return null;
  const billable = Math.max(0, used - plan.usage.includedUnits);
  return {
    kind: "usage",
    description: `${plan.usage.meter}: ${used} used, ${plan.usage.includedUnits} included (${shortDate(start)} to ${shortDate(end)})`,
    quantity: billable,
    unitAmount: billable > 0 ? Math.round(priced.amount.amount / billable) : 0,
    amount: priced.amount.amount,
    planId: plan.id,
    periodStart: start,
    periodEnd: end,
  };
}

export function prorationLines(plan: Plan, oldPlan: Plan, credit: number, charge: number, at: number, periodEnd: number): LineInput[] {
  const lines: LineInput[] = [];
  if (credit > 0) {
    lines.push({ kind: "proration_credit", description: creditDescription(oldPlan.name, at), quantity: 1, unitAmount: -credit, amount: -credit, planId: oldPlan.id, discountable: false });
  }
  if (charge > 0) {
    lines.push({ kind: "proration_charge", description: chargeDescription(plan.name, at, periodEnd), quantity: 1, unitAmount: charge, amount: charge, planId: plan.id });
  }
  return lines;
}

/**
 * What the customer has paid for the subscription's current period: the subscription lines after discounts, plus the
 * exclusive tax on them when `withTax` (what a cancellation gives back, BUG-29). Nothing unless the period's invoice is
 * paid: there is no credit for time that was never paid for (BUG-26).
 */
export function paidForPeriod(ctx: Ctx, sub: Subscription, opts: { withTax?: boolean } = {}): number {
  const inv = ctx.store.findInvoiceForPeriod(sub.id, sub.currentPeriodStart);
  if (!inv || inv.status !== "paid") return 0;
  const lines = inv.lines.filter((l) => l.kind === "subscription");
  const net = lines.reduce((s, l) => s + l.amount - l.discountAmount, 0);
  if (!opts.withTax) return net;
  const tax = lines.reduce((s, l) => s + l.taxAmount, 0);
  const allTax = inv.taxExclusive + inv.taxInclusive;
  // Inclusive tax is already inside the line amounts; only the exclusive part was paid on top.
  const exclusive = allTax === 0 ? 0 : Number(divRound(BigInt(tax) * BigInt(inv.taxExclusive), BigInt(allTax), "half_up"));
  return net + exclusive;
}

/**
 * The credit base for a same-interval change: the current list price, scaled by what was really paid for the period
 * (the coupon ratio of the period's subscription lines), or nothing when the period is unpaid (BUG-22, BUG-26).
 */
export function paidPriceForChange(ctx: Ctx, sub: Subscription, listPrice: number): number {
  const inv = ctx.store.findInvoiceForPeriod(sub.id, sub.currentPeriodStart);
  if (!inv || inv.status !== "paid") return 0;
  const lines = inv.lines.filter((l) => l.kind === "subscription");
  const listed = lines.reduce((s, l) => s + l.amount, 0);
  const net = lines.reduce((s, l) => s + l.amount - l.discountAmount, 0);
  if (listed <= 0) return 0;
  if (listed === listPrice) return net;
  return Number(divRound(BigInt(listPrice) * BigInt(net), BigInt(listed), "half_up"));
}

/**
 * Usage of a subscription that is ending now: everything recorded since the period start, including records stamped
 * a little ahead of the clock (recordUsage accepts up to 5 minutes of skew), so nothing recorded is lost (BUG-30).
 */
export function finalUsageLine(ctx: Ctx, sub: Subscription, plan: Plan, start: number, now: number): LineInput | null {
  if (!plan.usage) return null;
  const latest = ctx.store.usageInWindow(sub.id, plan.usage.meter, start, now + 5 * 60_000 + 1).reduce((m, r) => Math.max(m, r.timestamp + 1), now);
  return usageLine(ctx, sub, plan, start, Math.max(now, latest));
}

export function zeroMoney(currency: string) {
  return money(0, currency);
}
