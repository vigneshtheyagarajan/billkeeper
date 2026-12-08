/**
 * Slice 10, item 2: BUG-11, BUG-21, BUG-22 and BUG-25 fixed, one worked invoice each. The scenario of the engine
 * cases: a monthly EUR subscription started 2026-03-01 00:00 UTC (period of 31 days, paid at once), changed at
 * 2026-03-16 12:00 UTC, exactly half-way, so every prorated amount is half of a price. No tax, so the numbers stay
 * readable; the tax side of prorations is pinned in test/billing/change.test.ts.
 */
import { describe, expect, it } from "vitest";
import { buildInvoice } from "../../src/core/invoice.js";
import { buildArgs, couponFixture, expectBooksBalance, lineFixture, useBilling, utc } from "../helpers/index.js";

const START = "2026-03-01T00:00:00Z";
const HALF_WAY = "2026-03-16T12:00:00Z";

const rows = (inv: { lines: readonly { kind: string; amount: number; discountAmount: number }[] } | null | undefined) =>
  inv?.lines.map((l) => [l.kind, l.amount, l.discountAmount]);

async function monthly(opts: { price: number; coupon?: boolean; usage?: boolean }) {
  const t = useBilling({ start: START });
  if (opts.coupon) t.billing.createCoupon({ code: "TWENTY", kind: "percent", percentOff: "20", duration: "forever" });
  const plan = t.plan({
    name: "Monthly", currency: "EUR", pricing: { model: "flat", amount: opts.price },
    ...(opts.usage ? { usage: { meter: "api_calls", aggregation: "sum", pricing: { model: "per_unit", unitAmount: 10 } } } : {}),
  });
  const made = await t.subscribe({ plan, body: opts.coupon ? { couponCode: "TWENTY" } : {} });
  expect(made.invoice?.status).toBe("paid");
  return { t, ...made };
}

describe("BUG-11: only subscription and usage lines take a coupon unless a line says otherwise", () => {
  it("discounts 100.00 of subscription and 20.00 of usage by 20%, but not the 50.00 proration charge or the 10.00 adjustment", () => {
    const inv = buildInvoice(buildArgs({
      currency: "EUR",
      coupon: couponFixture({ duration: "forever" }),
      lines: [
        lineFixture({ kind: "subscription", amount: 10_000, unitAmount: 10_000 }),
        lineFixture({ kind: "proration_charge", amount: 5000, unitAmount: 5000 }),
        lineFixture({ kind: "adjustment", amount: 1000, unitAmount: 1000 }),
        lineFixture({ kind: "usage", amount: 2000, unitAmount: 2000 }),
      ],
    }));
    // discount = 20% of (100.00 + 20.00) = 24.00, split 20.00 / 4.00; subtotal 180.00; total 180.00 - 24.00 = 156.00
    expect(rows(inv)).toEqual([["subscription", 10_000, 2000], ["proration_charge", 5000, 0], ["adjustment", 1000, 0], ["usage", 2000, 400]]);
    expect([inv.subtotal, inv.discountTotal, inv.total]).toEqual([18_000, 2400, 15_600]);
  });

  it("still lets a line opt in or out explicitly", () => {
    const inv = buildInvoice(buildArgs({
      coupon: couponFixture({ duration: "forever" }),
      lines: [lineFixture({ kind: "adjustment", amount: 1000, discountable: true }), lineFixture({ kind: "subscription", amount: 1000, discountable: false })],
    }));
    expect(rows(inv)).toEqual([["adjustment", 1000, 200], ["subscription", 1000, 0]]);
  });
});

describe("BUG-21: the new period after an interval change carries the forever coupon", () => {
  it("monthly 100.00 -> yearly 1000.00 half-way: 1000.00 - 20% - 40.00 credit = 760.00", async () => {
    const { t, subscription } = await monthly({ price: 10_000, coupon: true });
    const yearly = t.plan({ name: "Yearly", currency: "EUR", interval: { unit: "year", count: 1 }, pricing: { model: "flat", amount: 100_000 } });
    t.at(HALF_WAY);
    const { invoice } = await t.billing.changeSubscription(subscription.id, { planId: yearly.id });
    // credit: paid 80.00 (100.00 less 20%) x half the month left = 40.00, not discounted again
    // new period: 1000.00 less 20% = 800.00; total 800.00 - 40.00 = 760.00 (before the fix 960.00: no coupon)
    expect(rows(invoice)).toEqual([["proration_credit", -4000, 0], ["subscription", 100_000, 20_000]]);
    expect([invoice?.subtotal, invoice?.discountTotal, invoice?.total, invoice?.status]).toEqual([96_000, 20_000, 76_000, "paid"]);
    expect([invoice?.periodStart, invoice?.periodEnd]).toEqual([utc(HALF_WAY), utc("2027-03-16T12:00:00Z")]);
    expect(t.gateway.totalCharged()).toBe(8000 + 76_000);
    expectBooksBalance(t);
  });
});

describe("BUG-22: a same-interval change credits what was paid, not the list price", () => {
  it("downgrade 100.00 -> 50.00 half-way under a forever 20% coupon: credit 40.00, charge 25.00, 15.00 to the balance", async () => {
    const { t, subscription, customer } = await monthly({ price: 10_000, coupon: true });
    const small = t.plan({ name: "Small", currency: "EUR", pricing: { model: "flat", amount: 5000 } });
    t.at(HALF_WAY);
    const { invoice } = await t.billing.changeSubscription(subscription.id, { planId: small.id });
    // credit: paid 80.00 x 1/2 = 40.00 (before the fix: list price 100.00 x 1/2 = 50.00)
    // charge: 50.00 x 1/2 = 25.00, without the coupon (proration charges are not discountable, BUG-11 / Q7)
    // total: 25.00 - 40.00 = -15.00, floored at 0; the 15.00 goes to the customer's balance
    expect(rows(invoice)).toEqual([["proration_credit", -4000, 0], ["proration_charge", 2500, 0]]);
    expect([invoice?.subtotal, invoice?.total, invoice?.balanceCredited]).toEqual([-1500, 0, 1500]);
    expect(t.store.requireCustomer(customer.id).balance).toBe(1500);
    expectBooksBalance(t);
  });

  it("without a coupon the credit is the list price as before: 100.00 x 1/2 = 50.00", async () => {
    const { t, subscription } = await monthly({ price: 10_000 });
    const small = t.plan({ name: "Small", currency: "EUR", pricing: { model: "flat", amount: 5000 } });
    t.at(HALF_WAY);
    const { invoice } = await t.billing.changeSubscription(subscription.id, { planId: small.id });
    expect(rows(invoice)).toEqual([["proration_credit", -5000, 0], ["proration_charge", 2500, 0]]);
  });
});

describe("BUG-25: prorationBehavior none on an interval change still invoices the new period", () => {
  it("monthly 100.00 -> yearly 1000.00 half-way with none: 1000.00 for the year, no credit, and the month's usage billed", async () => {
    const { t, subscription } = await monthly({ price: 10_000, usage: true });
    t.at("2026-03-10T00:00:00Z");
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 30, idempotencyKey: "u-1" });
    const yearly = t.plan({ name: "Yearly", currency: "EUR", interval: { unit: "year", count: 1 }, pricing: { model: "flat", amount: 100_000 } });
    t.at(HALF_WAY);
    const { invoice, subscription: after } = await t.billing.changeSubscription(subscription.id, { planId: yearly.id, prorationBehavior: "none" });
    // before the fix: no invoice at all, a free year, and the 30 calls never billed
    // now: the year 1000.00, no credit for the unused half month ("none"), and 30 calls x 0.10 = 3.00 of usage
    expect(rows(invoice)).toEqual([["subscription", 100_000, 0], ["usage", 300, 0]]);
    expect([invoice?.total, invoice?.status]).toEqual([100_300, "paid"]);
    expect([after.currentPeriodStart, after.currentPeriodEnd]).toEqual([utc(HALF_WAY), utc("2027-03-16T12:00:00Z")]);
    expectBooksBalance(t);
  });
});
