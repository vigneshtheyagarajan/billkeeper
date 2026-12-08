/**
 * Billing.createSubscription end to end (README "Subscriptions"; docs/money-and-time.md: a trial is its own period;
 * periods are computed from the anchor). Every test ends with the books reconciled (test/helpers/books.ts).
 */
import { describe, expect, it } from "vitest";
import { daysInMonth } from "../../src/core/time.js";
import { NotFoundError, StateError, ValidationError } from "../../src/util/errors.js";
import { DAY, expectBooksBalance, isoOf, useBilling, utc } from "../helpers/index.js";

const day = (t: number) => isoOf(t).slice(0, 10);

describe("a paid start", () => {
  it("activates now, invoices the first period, charges it and numbers the invoice", async () => {
    const t = useBilling({ start: "2026-03-10T09:00:00Z" });
    const plan = t.plan({ name: "Pro", pricing: { model: "per_unit", unitAmount: 1500 } });
    const { subscription, invoice, customer, collection } = await t.subscribe({ plan, body: { quantity: 3 } });
    expect(subscription).toMatchObject({ status: "active", quantity: 3, anchor: t.now(), currentPeriodStart: t.now(), currentPeriodEnd: utc("2026-04-10T09:00:00Z"), billingCycles: 1 });
    expect(collection?.outcome).toBe("paid");
    expect(invoice).toMatchObject({
      number: "INV-2026-000001", status: "paid", subtotal: 4500, total: 4500, amountDue: 4500, amountPaid: 4500,
      periodStart: t.now(), periodEnd: utc("2026-04-10T09:00:00Z"), dueAt: t.now() + 14 * DAY,
    });
    expect(invoice?.lines).toEqual([expect.objectContaining({ kind: "subscription", description: "Pro x 3 (10 Mar 2026 to 10 Apr 2026)", quantity: 3, unitAmount: 1500, amount: 4500, planId: plan.id })]);
    expect(t.gateway.totalCharged(customer.id)).toBe(4500);
    expect(customer.currency).toBe("USD");
    expectBooksBalance(t);
  });

  it("settles the first invoice from account credit without charging the card", async () => {
    const t = useBilling();
    const customer = t.customer();
    await t.subscribe({ customer, plan: { currency: "USD", pricing: { model: "flat", amount: 100 } } }); // sets the currency
    t.billing.adjustBalance(customer.id, 5000, "goodwill");
    const charged = t.gateway.totalCharged(customer.id);
    const { invoice } = await t.subscribe({ customer, plan: { pricing: { model: "flat", amount: 1200 } } });
    expect(invoice).toMatchObject({ total: 1200, creditApplied: 1200, amountDue: 0, status: "paid" });
    expect(t.gateway.totalCharged(customer.id)).toBe(charged);
    expect(t.store.requireCustomer(customer.id).balance).toBe(3800);
    expectBooksBalance(t);
  });

  it("leaves the subscription past due with a retry scheduled when the first charge is declined", async () => {
    const t = useBilling();
    const customer = t.customer();
    t.gateway.decline(customer.id, "insufficient_funds");
    const { subscription, invoice, collection } = await t.subscribe({ customer });
    expect(collection?.outcome).toBe("retry_scheduled");
    expect(subscription.status).toBe("past_due");
    expect(invoice).toMatchObject({ status: "open", attemptCount: 1, nextAttemptAt: t.now() + DAY, lastError: "the payment was declined (insufficient_funds)" });
    expectBooksBalance(t);
  });

  it("leaves the invoice untouched when the gateway does not answer, and charges it once on the next run", async () => {
    const t = useBilling();
    const customer = t.customer();
    t.gateway.throwNext(customer.id);
    const { invoice, collection, subscription } = await t.subscribe({ customer });
    expect(collection?.outcome).toBe("error");
    expect(invoice).toMatchObject({ status: "open", attemptCount: 0, nextAttemptAt: null });
    expect(subscription.status).toBe("active");
    const report = await t.run();
    expect(report.collected.map((c) => c.outcome)).toEqual(["paid"]);
    expect(t.gateway.charges.map((c) => c.idempotencyKey)).toEqual([`${invoice?.id}:1`]);
    expectBooksBalance(t);
  });
});

describe("a trial", () => {
  it("starts trialing with no invoice, then invoices the first period at the end of the trial", async () => {
    const t = useBilling({ start: "2026-03-10T09:00:00Z" });
    const plan = t.plan({ trialDays: 14, pricing: { model: "flat", amount: 2500 } });
    const { subscription, invoice, customer } = await t.subscribe({ plan });
    expect(invoice).toBeNull();
    expect(subscription).toMatchObject({ status: "trialing", trialEnd: utc("2026-03-24T09:00:00Z"), anchor: utc("2026-03-24T09:00:00Z"), billingCycles: 0 });
    t.advance(14 * DAY - 1);
    expect((await t.run()).processed).toBe(0);
    t.advance(1);
    await t.run();
    const s = t.store.requireSubscription(subscription.id);
    expect(s).toMatchObject({ status: "active", currentPeriodStart: utc("2026-03-24T09:00:00Z"), currentPeriodEnd: utc("2026-04-24T09:00:00Z"), billingCycles: 1 });
    expect(t.store.listInvoicesForCustomer(customer.id)).toEqual([
      expect.objectContaining({ number: "INV-2026-000001", status: "paid", total: 2500, periodStart: utc("2026-03-24T09:00:00Z") }),
    ]);
    expectBooksBalance(t);
  });

  it("lets the request override the plan's trial, including with no trial at all", async () => {
    const t = useBilling();
    const plan = t.plan({ trialDays: 14 });
    expect((await t.subscribe({ plan, body: { trialDays: 0 } })).subscription.status).toBe("active");
    expect((await t.subscribe({ plan, body: { trialDays: 3 } })).subscription.trialEnd).toBe(t.now() + 3 * DAY);
    expectBooksBalance(t);
  });
});

describe("anchor days", () => {
  // Starting on each day of January, 13 monthly periods must end on that day, or the last day of shorter months.
  it.each(Array.from({ length: 31 }, (_, i) => i + 1))("bills a subscription started on day %i on that day, or the month's last day", async (d) => {
    const start = Date.UTC(2026, 0, d, 10, 0, 0);
    const t = useBilling({ start });
    const { subscription, customer } = await t.subscribe();
    const ends: string[] = [];
    for (let k = 0; k < 13; k++) {
      const s = t.store.requireSubscription(subscription.id);
      ends.push(day(s.currentPeriodEnd));
      t.at(s.currentPeriodEnd);
      await t.run();
    }
    const expected = Array.from({ length: 13 }, (_, k) => {
      const y = 2026 + Math.floor((k + 1) / 12);
      const m0 = (k + 1) % 12;
      return day(Date.UTC(y, m0, Math.min(d, daysInMonth(y, m0))));
    });
    expect(ends).toEqual(expected);
    const invoices = t.store.listInvoicesForCustomer(customer.id);
    expect(invoices).toHaveLength(14);
    expect(invoices.every((i) => i.status === "paid" && i.total === 1000)).toBe(true);
    expectBooksBalance(t);
  });

  it("bills a 29th anchor on 29 February in a leap year and 28 February otherwise", async () => {
    const t = useBilling({ start: "2027-01-29T00:00:00Z" });
    const { subscription } = await t.subscribe();
    const ends: string[] = [];
    for (let k = 0; k < 14; k++) {
      const s = t.store.requireSubscription(subscription.id);
      ends.push(day(s.currentPeriodEnd));
      t.at(s.currentPeriodEnd);
      await t.run();
    }
    expect(ends).toContain("2027-02-28");
    expect(ends).toContain("2028-02-29");
    expect(ends.at(-1)).toBe("2028-03-29");
  });

  it("keeps a yearly subscription started on 29 February on the 28th in common years", async () => {
    const t = useBilling({ start: "2028-02-29T12:00:00Z" });
    const { subscription } = await t.subscribe({ plan: { interval: { unit: "year" } } });
    expect(day(subscription.currentPeriodEnd)).toBe("2029-02-28");
    t.at(subscription.currentPeriodEnd);
    await t.run();
    expect(day(t.store.requireSubscription(subscription.id).currentPeriodEnd)).toBe("2030-02-28");
    expectBooksBalance(t);
  });

  it("back-dates a start and catches up every missed period in one run, in order", async () => {
    const t = useBilling({ start: "2026-04-15T00:00:00Z" });
    const { subscription, customer } = await t.subscribe({ body: { startAt: "2026-01-31T00:00:00Z" } });
    expect(subscription.currentPeriodStart).toBe(utc("2026-01-31T00:00:00Z"));
    const report = await t.run();
    expect(report.invoices).toBe(2);
    // All three are issued at the same instant, so sort by period (the listing orders by creation time, then id).
    const periods = t.store.listInvoicesForCustomer(customer.id).map((i) => day(i.periodStart as number)).sort();
    expect(periods).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
    expect(day(t.store.requireSubscription(subscription.id).currentPeriodEnd)).toBe("2026-04-30");
    expectBooksBalance(t);
  });

  it("refuses a start in the future", async () => {
    const t = useBilling({ start: "2026-04-15T00:00:00Z" });
    await expect(t.subscribe({ body: { startAt: "2026-04-15T00:00:01Z" } })).rejects.toThrow(ValidationError);
  });
});

describe("with a coupon", () => {
  it("discounts once, for N invoices or forever, and counts the redemption", async () => {
    const t = useBilling({ start: "2026-03-01T00:00:00Z" });
    t.billing.createCoupon({ code: "ONCE50", kind: "percent", percentOff: "50", duration: "once" });
    t.billing.createCoupon({ code: "TWICE10", kind: "fixed", amountOff: 100, currency: "USD", duration: "repeating", durationInvoices: 2 });
    t.billing.createCoupon({ code: "ALWAYS20", kind: "percent", percentOff: "20", duration: "forever" });
    const totals: Record<string, number[]> = {};
    const subs: Array<[string, string]> = [];
    for (const code of ["ONCE50", "TWICE10", "ALWAYS20"]) {
      const { subscription } = await t.subscribe({ body: { couponCode: code.toLowerCase() } }); // codes are case-insensitive
      subs.push([code, subscription.id]);
    }
    for (let m = 0; m < 3; m++) {
      t.advanceDays(31);
      await t.run();
    }
    for (const [code, id] of subs) totals[code] = t.store.listInvoicesForSubscription(id).map((i) => i.total);
    expect(totals).toEqual({ ONCE50: [500, 1000, 1000, 1000], TWICE10: [900, 900, 1000, 1000], ALWAYS20: [800, 800, 800, 800] });
    for (const code of ["ONCE50", "TWICE10", "ALWAYS20"]) expect(t.store.findCouponByCode(code)?.redeemedCount).toBe(1);
    expectBooksBalance(t);
  });

  it("keeps a coupon through a trial and uses it on the first paid invoice", async () => {
    const t = useBilling();
    t.billing.createCoupon({ code: "ONCE50", kind: "percent", percentOff: "50", duration: "once" });
    const { subscription } = await t.subscribe({ plan: { trialDays: 7 }, body: { couponCode: "ONCE50" } });
    t.advanceDays(7);
    await t.run();
    expect(t.store.listInvoicesForSubscription(subscription.id).map((i) => [i.total, i.discountTotal])).toEqual([[500, 500]]);
    expect(t.store.getRedemption(subscription.id)).toMatchObject({ remaining: 0, appliedCount: 1 });
  });

  it.each([
    ["an unknown code", { code: "NOPE123" }, NotFoundError],
    ["an expired coupon", { expiresAt: "2026-01-01T00:00:00Z" }, ValidationError],
    ["a coupon redeemed to its limit", { maxRedemptions: 1, redeemTwice: true }, ValidationError],
    ["a coupon for another plan", { appliesToPlans: ["plan_other"] }, ValidationError],
    ["a fixed coupon in another currency", { kind: "fixed", amountOff: 100, currency: "EUR" }, ValidationError],
  ] as const)("refuses %s and leaves nothing behind", async (_what, spec, error) => {
    const t = useBilling({ start: "2026-03-01T00:00:00Z" });
    const { code = "LIMITED1", redeemTwice, ...rest } = spec as { code?: string; redeemTwice?: boolean; [k: string]: unknown };
    if (code === "LIMITED1") t.billing.createCoupon({ code, kind: "percent", percentOff: "10", duration: "once", ...rest });
    if (redeemTwice) await t.subscribe({ body: { couponCode: code } });
    const customer = t.customer({ email: "late@example.test" });
    await expect(t.subscribe({ customer, body: { couponCode: code } })).rejects.toThrow(error);
    expect(t.store.listSubscriptionsForCustomer(customer.id)).toEqual([]);
    expect(t.store.requireCustomer(customer.id).currency).toBeNull();
    expectBooksBalance(t);
  });
});

describe("with tax", () => {
  it("adds exclusive VAT for the customer's country", async () => {
    const t = useBilling();
    t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
    const { invoice } = await t.subscribe({ customer: { country: "de" }, plan: { currency: "EUR", pricing: { model: "flat", amount: 10_000 } } });
    expect(invoice).toMatchObject({ subtotal: 10_000, taxExclusive: 1900, total: 11_900, amountPaid: 11_900 });
    expect(invoice?.taxBreakdown).toEqual([expect.objectContaining({ name: "VAT", percentPpm: 190_000, taxableAmount: 10_000, taxAmount: 1900 })]);
    expectBooksBalance(t);
  });

  it("reports inclusive tax without adding it", async () => {
    const t = useBilling();
    t.billing.createTaxRate({ name: "GST", country: "AU", percent: "10", inclusive: true });
    const { invoice } = await t.subscribe({ customer: { country: "AU" }, plan: { currency: "AUD", pricing: { model: "flat", amount: 11_000 } } });
    expect(invoice).toMatchObject({ total: 11_000, taxExclusive: 0, taxInclusive: 1000 });
    expectBooksBalance(t);
  });

  it("charges no VAT to an EU business with a tax id in another EU country (reverse charge)", async () => {
    const t = useBilling();
    t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
    t.billing.setTaxConfig({ sellerCountry: "FR", reverseChargeCountries: ["DE", "FR"], rounding: "per_invoice" });
    const { invoice } = await t.subscribe({ customer: { country: "DE", business: true, taxId: "DE123456789" }, plan: { currency: "EUR" } });
    expect(invoice).toMatchObject({ reverseCharge: true, taxExclusive: 0, taxBreakdown: [], total: 1000 });
    expectBooksBalance(t);
  });

  it("uses regional rates for a customer in that region", async () => {
    const t = useBilling();
    t.billing.createTaxRate({ name: "State", country: "US", region: "NY", percent: "4" });
    t.billing.createTaxRate({ name: "City", country: "US", region: "NY", percent: "4.875" });
    t.billing.createTaxRate({ name: "State", country: "US", region: "CA", percent: "7.25" });
    const { invoice } = await t.subscribe({ customer: { country: "US", region: "NY" }, plan: { pricing: { model: "flat", amount: 10_000 } } });
    expect(invoice?.taxBreakdown.map((b) => [b.name, b.taxAmount])).toEqual([["City", 488], ["State", 400]]);
    expect(invoice?.total).toBe(10_888);
    expectBooksBalance(t);
  });
});

describe("with a usage-based price", () => {
  it("invoices only the recurring charge up front and the usage in arrears at renewal", async () => {
    const t = useBilling({ start: "2026-03-01T00:00:00Z" });
    const plan = t.plan({
      pricing: { model: "flat", amount: 2000 },
      usage: { meter: "api_calls", includedUnits: 1000, pricing: { model: "tiered_graduated", tiers: [{ upTo: 1000, unitAmount: 2 }, { unitAmount: 1 }] } },
    });
    const { subscription, invoice } = await t.subscribe({ plan });
    expect(invoice?.lines.map((l) => l.kind)).toEqual(["subscription"]);
    t.advanceDays(10);
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 2500, idempotencyKey: "day-10" });
    t.advanceDays(21);
    await t.run();
    const renewal = t.store.listInvoicesForSubscription(subscription.id)[1];
    // 2500 used, 1000 included: 1500 billable = 1000 x 0.02 + 500 x 0.01 = 25.00
    expect(renewal?.lines.map((l) => [l.kind, l.quantity, l.amount])).toEqual([["subscription", 1, 2000], ["usage", 1500, 2500]]);
    expect(renewal?.total).toBe(4500);
    expectBooksBalance(t);
  });
});

describe("in two currencies", () => {
  it("bills each customer in their own currency, with shared gap-free numbering", async () => {
    const t = useBilling();
    const eur = await t.subscribe({ customer: { email: "eu@example.test" }, plan: { currency: "EUR", pricing: { model: "flat", amount: 4900 } } });
    const jpy = await t.subscribe({ customer: { email: "jp@example.test" }, plan: { currency: "JPY", pricing: { model: "flat", amount: 5500 } } });
    expect([eur.customer.currency, eur.invoice?.currency, eur.invoice?.total]).toEqual(["EUR", "EUR", 4900]);
    expect([jpy.customer.currency, jpy.invoice?.currency, jpy.invoice?.total]).toEqual(["JPY", "JPY", 5500]);
    expect([eur.invoice?.number, jpy.invoice?.number]).toEqual(["INV-2026-000001", "INV-2026-000002"]);
    expectBooksBalance(t);
  });

  it("locks a customer to the currency of their first subscription", async () => {
    const t = useBilling();
    const { customer } = await t.subscribe({ plan: { currency: "EUR" } });
    const usd = t.plan({ currency: "USD" });
    await expect(t.subscribe({ customer, plan: usd })).rejects.toThrow(/billed in EUR/);
    expect((await t.subscribe({ customer, plan: { currency: "EUR" } })).invoice?.currency).toBe("EUR");
    expectBooksBalance(t);
  });
});

describe("refusals", () => {
  it("refuses an unknown customer or plan, a deleted customer, an inactive plan and a bad quantity", async () => {
    const t = useBilling();
    const plan = t.plan();
    const customer = t.customer();
    await expect(t.billing.createSubscription({ customerId: "cus_missing", planId: plan.id })).rejects.toThrow(NotFoundError);
    await expect(t.billing.createSubscription({ customerId: customer.id, planId: "plan_missing" })).rejects.toThrow(NotFoundError);
    await expect(t.billing.createSubscription({ customerId: customer.id, planId: plan.id, quantity: 0 })).rejects.toThrow(ValidationError);
    t.billing.updatePlan(plan.id, { active: false });
    await expect(t.billing.createSubscription({ customerId: customer.id, planId: plan.id })).rejects.toThrow(StateError);
    const gone = t.customer();
    t.billing.deleteCustomer(gone.id);
    await expect(t.billing.createSubscription({ customerId: gone.id, planId: t.plan().id })).rejects.toThrow(NotFoundError);
    expect(t.store.listInvoices(null, 10, null).items).toEqual([]);
    expectBooksBalance(t);
  });
});
