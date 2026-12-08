import { DAY } from "../util/clock.js";
import { divRound } from "../core/money.js";
import { chargeFor, monthlyEquivalent } from "../core/pricing.js";
import type { Interval } from "../core/time.js";
import { ValidationError } from "../util/errors.js";
import type { Ctx } from "./context.js";

/** One year's worth of a price, rounded half-up once: a yearly price is its own ARR (not 12 x its rounded MRR). */
function yearlyEquivalent(amount: number, interval: Interval): number {
  const per: Record<Interval["unit"], bigint> = { day: 365n, week: 52n, month: 12n, year: 1n };
  return Number(divRound(BigInt(amount) * per[interval.unit], BigInt(interval.count), "half_up"));
}

/** Report ranges are half-open [from, to); an empty range is allowed, a reversed one is refused. */
export function checkRange(from: number, to: number): void {
  if (from > to) throw new ValidationError("from must not be after to", { from, to });
}

export type ByCurrency = Record<string, number>;

function add(into: ByCurrency, currency: string, amount: number): void {
  into[currency] = (into[currency] ?? 0) + amount;
}

export interface MrrReport {
  readonly mrr: ByCurrency;
  readonly arr: ByCurrency;
  readonly subscriptions: number;
  readonly byPlan: Array<{ planId: string; name: string; currency: string; subscriptions: number; mrr: number }>;
}

/**
 * Monthly recurring revenue: the recurring price of every paying subscription, normalized to one month. Trials,
 * paused and canceled subscriptions do not count; usage charges and one-off lines do not count either. ARR is each
 * price normalized to one year (rounded once per subscription), so a yearly plan adds exactly its price.
 */
export function mrrReport(ctx: Ctx): MrrReport {
  const mrr: ByCurrency = {};
  const arr: ByCurrency = {};
  const byPlan = new Map<string, { planId: string; name: string; currency: string; subscriptions: number; mrr: number }>();
  let n = 0;
  const plans = new Map(ctx.store.listPlans().map((p) => [p.id, p]));
  let after: string | null = null;
  for (;;) {
    const page = ctx.store.listSubscriptions(null, 500, after);
    for (const sub of page.items) {
      if (sub.status !== "active" && sub.status !== "past_due") continue;
      const plan = plans.get(sub.planId);
      if (!plan) continue;
      const price = chargeFor(plan.pricing, sub.quantity, plan.currency).amount.amount;
      const monthly = monthlyEquivalent(price, plan.interval);
      add(mrr, plan.currency, monthly);
      add(arr, plan.currency, yearlyEquivalent(price, plan.interval));
      n += 1;
      const row = byPlan.get(plan.id) ?? { planId: plan.id, name: plan.name, currency: plan.currency, subscriptions: 0, mrr: 0 };
      row.subscriptions += 1;
      row.mrr += monthly;
      byPlan.set(plan.id, row);
    }
    if (page.next === null) break;
    after = page.next;
  }
  return { mrr, arr, subscriptions: n, byPlan: [...byPlan.values()].sort((a, b) => b.mrr - a.mrr) };
}

export interface RevenueReport {
  readonly from: number;
  readonly to: number;
  readonly invoiced: ByCurrency;
  readonly collected: ByCurrency;
  readonly refunded: ByCurrency;
  readonly tax: ByCurrency;
  readonly discounts: ByCurrency;
  readonly invoices: number;
}

/**
 * Money invoiced, tax collected and discounts given for invoices issued in [from, to). Void invoices are left out.
 * `refunded` is money paid back to the card; a refund to the account credit pays nothing back (the credit is spent on
 * later invoices, whose `collected` leaves it out), so it is not counted.
 */
export function revenueReport(ctx: Ctx, from: number, to: number): RevenueReport {
  checkRange(from, to);
  const invoiced: ByCurrency = {};
  const collected: ByCurrency = {};
  const refunded: ByCurrency = {};
  const tax: ByCurrency = {};
  const discounts: ByCurrency = {};
  let count = 0;
  for (const inv of ctx.store.listInvoicesBetween(from, to)) {
    if (inv.status === "void") continue;
    count += 1;
    add(invoiced, inv.currency, inv.total);
    add(collected, inv.currency, inv.amountPaid);
    add(tax, inv.currency, inv.taxExclusive + inv.taxInclusive);
    add(discounts, inv.currency, inv.discountTotal);
    for (const r of ctx.store.listRefundsForInvoice(inv.id)) if (r.gatewayRef !== "balance") add(refunded, r.currency, r.amount);
  }
  return { from, to, invoiced, collected, refunded, tax, discounts, invoices: count };
}

export interface AgingBucket {
  readonly label: string;
  invoices: number;
  readonly amount: ByCurrency;
}

/** Open invoices grouped by how long they have been past their due date. */
export function agingReport(ctx: Ctx, now: number): AgingBucket[] {
  const limits = [0, 30, 60, 90, Infinity];
  const labels = ["current", "1-30 days", "31-60 days", "61-90 days", "over 90 days"];
  const buckets: AgingBucket[] = labels.map((label) => ({ label, invoices: 0, amount: {} }));
  let after: string | null = null;
  for (;;) {
    const page = ctx.store.listInvoices("open", 500, after);
    for (const inv of page.items) {
      const overdueDays = inv.dueAt === null ? 0 : Math.max(0, Math.floor((now - inv.dueAt) / DAY));
      const idx = overdueDays === 0 ? 0 : limits.findIndex((max, i) => i > 0 && overdueDays <= max);
      const b = buckets[idx] as AgingBucket;
      b.invoices += 1;
      add(b.amount, inv.currency, inv.amountDue - inv.amountPaid);
    }
    if (page.next === null) break;
    after = page.next;
  }
  return buckets;
}

export interface Overview {
  readonly subscriptionsByStatus: Record<string, number>;
  readonly mrr: ByCurrency;
  readonly openInvoices: number;
  readonly lastEventSeq: number;
}

export function overview(ctx: Ctx): Overview {
  let open = 0;
  let after: string | null = null;
  for (;;) {
    const page = ctx.store.listInvoices("open", 500, after);
    open += page.items.length;
    if (page.next === null) break;
    after = page.next;
  }
  return { subscriptionsByStatus: ctx.store.countSubscriptionsByStatus(), mrr: mrrReport(ctx).mrr, openInvoices: open, lastEventSeq: ctx.store.lastEventSeq() };
}
