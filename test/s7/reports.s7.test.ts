/**
 * Slice 7, item 1: the reports in src/billing/reports.ts with hand-computed numbers.
 *
 * What exists: mrrReport (MRR, ARR, by plan), revenueReport (one [from, to) range), agingReport and overview. There is
 * no churn report, no per-month breakdown, no tax summary by rate and no usage report; "revenue by month" below is
 * one revenueReport per UTC month, and "tax summary" is the revenue report's tax total per currency.
 *
 * Every expected number is written out with its arithmetic. The suite runs in Pacific/Chatham (UTC+13:45 in January),
 * so a report that used local months would put the boundary invoices in the wrong month.
 */
import { describe, expect, it } from "vitest";
import { agingReport, mrrReport, overview, revenueReport } from "../../src/billing/reports.js";
import type { Subscription } from "../../src/core/subscription.js";
import { DAY, HOUR, type TestBilling, invoiceFixture, serveApi, subscriptionIn, useBilling, utc } from "../helpers/index.js";
import { scratchAging, scratchMrr, scratchRevenue, utcMonth } from "./helpers.s7.js";

const START = "2026-01-15T09:30:00Z";

describe("MRR and ARR", () => {
  /**
   * Ten paying subscriptions in four currencies, every interval unit and every price model, plus one subscription in
   * each state that must not count (trialing, paused, canceled, unpaid).
   */
  async function catalogue(t: TestBilling) {
    t.billing.setDunningPolicy({ retryDays: [1], finalAction: "mark_unpaid" });
    // Unpaid first: a declined card, one retry a day later, then unpaid. Nothing else exists yet to be retried.
    const unpaidCustomer = t.customer();
    t.gateway.decline(unpaidCustomer.id, "insufficient_funds");
    const monthlyEur = t.plan({ name: "A monthly", currency: "EUR", pricing: { model: "flat", amount: 2900 } });
    const unpaid = await t.subscribe({ customer: unpaidCustomer, plan: monthlyEur });
    t.advanceDays(1);
    await t.run();
    expect(t.store.requireSubscription(unpaid.subscription.id).status).toBe("unpaid");

    const plans = {
      A: monthlyEur,
      B: t.plan({ name: "B yearly", currency: "EUR", interval: { unit: "year" }, pricing: { model: "flat", amount: 29900 } }),
      C: t.plan({ name: "C seats", currency: "USD", pricing: { model: "per_unit", unitAmount: 1500 } }),
      D: t.plan({ name: "D quarterly", currency: "USD", interval: { unit: "month", count: 3 }, pricing: { model: "flat", amount: 10000 } }),
      E: t.plan({ name: "E weekly yen", currency: "JPY", interval: { unit: "week" }, pricing: { model: "flat", amount: 1000 } }),
      F: t.plan({ name: "F fortnightly dinar", currency: "KWD", interval: { unit: "day", count: 14 }, pricing: { model: "flat", amount: 7000 } }),
      G: t.plan({ name: "G graduated", currency: "USD", pricing: { model: "tiered_graduated", tiers: [{ upTo: 5, unitAmount: 1000 }, { upTo: null, unitAmount: 800 }] } }),
      H: t.plan({ name: "H volume", currency: "EUR", pricing: { model: "tiered_volume", tiers: [{ upTo: 10, unitAmount: 500 }, { upTo: null, unitAmount: 400, flatAmount: 1000 }] } }),
      I: t.plan({ name: "I package", currency: "EUR", pricing: { model: "package", packageSize: 5, packageAmount: 2000 } }),
    };
    await t.subscribe({ plan: plans.A });
    const declined = t.customer();
    t.gateway.decline(declined.id, "insufficient_funds");
    const pastDue = await t.subscribe({ customer: declined, plan: plans.A });
    expect(pastDue.subscription.status).toBe("past_due");
    await t.subscribe({ plan: plans.B });
    await t.subscribe({ plan: plans.C, body: { quantity: 3 } });
    await t.subscribe({ plan: plans.D });
    await t.subscribe({ plan: plans.E });
    await t.subscribe({ plan: plans.F });
    await t.subscribe({ plan: plans.G, body: { quantity: 7 } });
    await t.subscribe({ plan: plans.H, body: { quantity: 13 } });
    await t.subscribe({ plan: plans.I, body: { quantity: 11 } });
    const scheduled = await t.subscribe({ plan: plans.A });
    t.billing.cancelSubscription(scheduled.subscription.id, { atPeriodEnd: true }); // still paying until the period ends

    // Not paying: a trial, a paused and a canceled subscription (and the unpaid one above).
    await t.subscribe({ plan: plans.A, body: { trialDays: 14 } });
    const paused = await t.subscribe({ plan: plans.A });
    t.billing.pauseSubscription(paused.subscription.id, {});
    const canceled = await t.subscribe({ plan: plans.C, body: { quantity: 2 } });
    t.billing.cancelSubscription(canceled.subscription.id, { atPeriodEnd: false });
    return plans;
  }

  it("normalizes every interval to a month, rounding half-up once per subscription, per currency", async () => {
    const t = useBilling({ start: START });
    const plans = await catalogue(t);
    const r = mrrReport(t.ctx);
    // EUR: A 2900 (active) + A 2900 (past due) + A 2900 (canceling at period end) + B 29900/12 = 2491.67 -> 2492
    //      + H 13 units at 400 + 1000 flat = 6200 + I ceil(11/5) = 3 packages x 2000 = 6000          = 23392
    // USD: C 3 x 1500 = 4500 + D 10000/3 = 3333.33 -> 3333 + G 5 x 1000 + 2 x 800 = 6600             = 14433
    // JPY: E 1000 x 52/12 = 4333.33 -> 4333
    // KWD: F 7000 x 365/(12 x 14) = 15208.33 -> 15208
    expect(r.mrr).toEqual({ EUR: 23392, USD: 14433, JPY: 4333, KWD: 15208 });
    // ARR (since the BUG-38 fix, each price made yearly and rounded once; before it, 12 x the rounded MRR):
    // EUR: 3 x 2900 x 12 = 104400 + B 29900 + H 6200 x 12 = 74400 + I 6000 x 12 = 72000            = 280700
    // USD: C 4500 x 12 = 54000 + D 10000 x 12/3 = 40000 + G 6600 x 12 = 79200                        = 173200
    // JPY: E 1000 x 52 = 52000. KWD: F 7000 x 365/14 = 182500.
    expect(r.arr).toEqual({ EUR: 280700, USD: 173200, JPY: 52000, KWD: 182500 });
    expect(r.subscriptions).toBe(11);
    const row = (id: string) => r.byPlan.find((p) => p.planId === id);
    expect(row(plans.A.id)).toEqual({ planId: plans.A.id, name: "A monthly", currency: "EUR", subscriptions: 3, mrr: 8700 });
    expect(row(plans.C.id)).toMatchObject({ subscriptions: 1, mrr: 4500 }); // the canceled 2-seat subscription is not counted
    expect(row(plans.F.id)).toMatchObject({ currency: "KWD", subscriptions: 1, mrr: 15208 });
    expect(r.byPlan).toHaveLength(9);
    // Sorted by MRR in minor units, whatever the currency (D37): 15.208 KWD sorts above 87.00 EUR.
    expect(r.byPlan.map((p) => p.name)).toEqual(["F fortnightly dinar", "A monthly", "G graduated", "H volume", "I package", "C seats", "E weekly yen", "D quarterly", "B yearly"]);
    expect(r.mrr).toEqual(scratchMrr(t).mrr);
  });

  it("leaves out trialing, paused, canceled and unpaid subscriptions, and counts past-due ones", async () => {
    const t = useBilling({ start: START });
    const plan = t.plan({ currency: "EUR", pricing: { model: "flat", amount: 1000 } });
    const subs: Subscription[] = [];
    for (const status of ["trialing", "active", "past_due", "unpaid", "paused", "canceled"] as const) {
      // The state is written straight into the row: this test is about which states count, not how they are reached.
      const customer = t.customer();
      const sub = subscriptionIn(status, { id: `sub_state_${status}`, customerId: customer.id, planId: plan.id });
      t.store.putSubscription(sub);
      subs.push(sub);
    }
    expect(mrrReport(t.ctx)).toMatchObject({ mrr: { EUR: 2000 }, subscriptions: 2 });
  });

  it("uses the list price: coupons and quantity changes in the middle of a period show up as they are billed (D38)", async () => {
    const t = useBilling({ start: START });
    t.billing.createCoupon({ code: "HALF", kind: "percent", percentOff: "50", duration: "forever" });
    const plan = t.plan({ currency: "USD", pricing: { model: "per_unit", unitAmount: 1000 } });
    const { subscription } = await t.subscribe({ plan, body: { quantity: 2, couponCode: "HALF" } });
    expect(mrrReport(t.ctx).mrr).toEqual({ USD: 2000 }); // not 1000: the forever coupon is ignored
    await t.billing.changeSubscription(subscription.id, { quantity: 5, prorationBehavior: "none" });
    expect(mrrReport(t.ctx).mrr).toEqual({ USD: 5000 }); // the new quantity counts at once
  });

  it("rounds each subscription on its own, so three weekly 0.01 subscriptions make 0.12, not 0.13 (D38)", async () => {
    const t = useBilling({ start: START });
    const plan = t.plan({ currency: "USD", interval: { unit: "week" }, pricing: { model: "flat", amount: 1 } });
    for (let i = 0; i < 3; i++) await t.subscribe({ plan });
    // 1 x 52/12 = 4.33 -> 4, three times; the exact sum 13 is never reported.
    expect(mrrReport(t.ctx).mrr).toEqual({ USD: 12 });
  });

  it("BUG-38: ARR of a yearly plan is its yearly price (today 12 x the rounded MRR: 996 for a 1000 plan)", async () => {
    const t = useBilling({ start: START });
    await t.subscribe({ plan: { currency: "USD", interval: { unit: "year" }, pricing: { model: "flat", amount: 1000 } } });
    await t.subscribe({ plan: { currency: "EUR", interval: { unit: "year" }, pricing: { model: "flat", amount: 9999 } } });
    expect(mrrReport(t.ctx).arr).toEqual({ USD: 1000, EUR: 9999 });
  });

  it("BUG-38 fixed: three weekly 0.01 plans make 1.56 of ARR (52 weeks each), no longer 12 x 0.12 = 1.44", async () => {
    const t = useBilling({ start: START });
    const plan = t.plan({ currency: "USD", interval: { unit: "week" }, pricing: { model: "flat", amount: 1 } });
    for (let i = 0; i < 3; i++) await t.subscribe({ plan });
    expect(mrrReport(t.ctx)).toMatchObject({ mrr: { USD: 12 }, arr: { USD: 156 } });
  });

  it("is empty for an empty database", () => {
    const t = useBilling({ start: START });
    expect(mrrReport(t.ctx)).toEqual({ mrr: {}, arr: {}, subscriptions: 0, byPlan: [] });
  });

  it("leaves usage out of MRR while revenue includes it (there is no separate usage report)", async () => {
    const t = useBilling({ start: START });
    const plan = t.plan({ currency: "EUR", pricing: { model: "flat", amount: 500 }, usage: { meter: "api_calls", includedUnits: 100, pricing: { model: "per_unit", unitAmount: 3 } } });
    const { subscription } = await t.subscribe({ plan });
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 350, idempotencyKey: "u1" });
    t.at("2026-02-15T09:30:00Z");
    await t.run();
    expect(mrrReport(t.ctx).mrr).toEqual({ EUR: 500 });
    // February's invoice: 500 for the new period + (350 - 100 included) x 3 = 750 for January's usage.
    expect(revenueReport(t.ctx, ...utcMonth(2026, 2))).toMatchObject({ invoiced: { EUR: 1250 }, collected: { EUR: 1250 }, invoices: 1 });
  });
});

/**
 * The revenue scenario: seller in Germany, 19% VAT on top for German customers, 20% TVA included in French prices,
 * reverse charge for a French business, a US customer with a 50%-once coupon, and a German customer whose card is
 * declined. All start on 15 January 2026 and renew on 15 February.
 */
async function revenueScenario() {
  const t = useBilling({ start: START });
  t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
  t.billing.createTaxRate({ name: "TVA", country: "FR", percent: "20", inclusive: true });
  t.billing.setTaxConfig({ sellerCountry: "DE", reverseChargeCountries: ["DE", "FR"], rounding: "per_line" });
  t.billing.createCoupon({ code: "HALFOFF", kind: "percent", percentOff: "50", duration: "once" });
  const eur100 = t.plan({ name: "Pro EUR", currency: "EUR", pricing: { model: "flat", amount: 10000 } });
  const eur120 = t.plan({ name: "Pro FR", currency: "EUR", pricing: { model: "flat", amount: 12000 } });
  const usd50 = t.plan({ name: "Pro USD", currency: "USD", pricing: { model: "flat", amount: 5000 } });

  const de = await t.subscribe({ customer: { country: "DE" }, plan: eur100 }); //          10000 + 1900 VAT = 11900
  const fr = await t.subscribe({ customer: { country: "FR" }, plan: eur120 }); //          12000, of which 2000 TVA
  const frBiz = await t.subscribe({ customer: { country: "FR", business: true, taxId: "FR12345678901" }, plan: eur100 }); // 10000, no tax
  const us = await t.subscribe({ customer: { country: "US" }, plan: usd50, body: { couponCode: "HALFOFF" } }); // 5000 - 2500 = 2500
  const late = t.customer({ country: "DE" });
  t.gateway.decline(late.id, "insufficient_funds");
  const declined = await t.subscribe({ customer: late, plan: eur100 }); //                  11900, open
  return { t, de, fr, frBiz, us, declined };
}

describe("revenue", () => {
  it("January by hand: invoiced, collected, tax, discounts and invoice count per currency", async () => {
    const { t } = await revenueScenario();
    const [jan, feb] = utcMonth(2026, 1);
    // EUR invoiced: 11900 + 12000 + 10000 + 11900 (open) = 45800; collected 33900 (the declined one paid nothing).
    // Tax: 1900 VAT + 2000 TVA (inclusive, reported) + 0 (reverse charge) + 1900 = 5800. USD: 2500 after 2500 discount.
    expect(revenueReport(t.ctx, jan, feb)).toEqual({
      from: jan, to: feb,
      invoiced: { EUR: 45800, USD: 2500 },
      collected: { EUR: 33900, USD: 2500 },
      refunded: {},
      tax: { EUR: 5800, USD: 0 },
      discounts: { EUR: 0, USD: 2500 },
      invoices: 5,
    });
    expect(revenueReport(t.ctx, jan, feb)).toMatchObject(scratchRevenue(t, jan, feb));
  });

  it("February by hand, after a void, two refunds of January money and the renewals", async () => {
    const { t, de, fr, declined } = await revenueScenario();
    t.at("2026-02-03T12:00:00Z");
    t.billing.voidInvoice(declined.invoice!.id);
    const dePayment = t.store.listPaymentsForInvoice(de.invoice!.id)[0]!;
    const frPayment = t.store.listPaymentsForInvoice(fr.invoice!.id)[0]!;
    await t.billing.refundPayment({ paymentId: dePayment.id, amount: 2000, reason: "goodwill" });
    await t.billing.refundPayment({ paymentId: frPayment.id, amount: 500, toBalance: true });
    t.at("2026-02-15T09:30:00Z");
    await t.run();
    const [jan, feb] = utcMonth(2026, 1);
    const [, mar] = utcMonth(2026, 2);
    // January lost the voided invoice; the refunds count against January, the month of the refunded invoices (D39).
    expect(revenueReport(t.ctx, jan, feb)).toMatchObject({
      invoiced: { EUR: 33900, USD: 2500 }, collected: { EUR: 33900, USD: 2500 }, refunded: { EUR: 2000 }, tax: { EUR: 3900, USD: 0 }, invoices: 4, // 2000 to the card; the 500 to the balance no longer counts (BUG-39 fixed)
    });
    // February renewals: 11900 + 12000 (500 of it paid from the balance refund) + 10000 EUR; 5000 USD (the coupon was once).
    // The voided subscription's customer is past due and is not renewed.
    expect(revenueReport(t.ctx, feb, mar)).toEqual({
      from: feb, to: mar,
      invoiced: { EUR: 33900, USD: 5000 },
      collected: { EUR: 33400, USD: 5000 },
      refunded: {},
      tax: { EUR: 3900, USD: 0 },
      discounts: { EUR: 0, USD: 0 },
      invoices: 4,
    });
    // Months add up to the quarter, field by field.
    const both = revenueReport(t.ctx, jan, mar);
    expect(both).toMatchObject({ invoiced: { EUR: 67800, USD: 7500 }, collected: { EUR: 67300, USD: 7500 }, refunded: { EUR: 2000 }, tax: { EUR: 7800, USD: 0 }, invoices: 8 });
    expect(both).toMatchObject(scratchRevenue(t, jan, mar));
  });

  it("BUG-39: refunded counts money paid back; a refund to the balance is not (it is spent again as credit)", async () => {
    const { t, de, fr } = await revenueScenario();
    t.at("2026-02-03T12:00:00Z");
    await t.billing.refundPayment({ paymentId: t.store.listPaymentsForInvoice(de.invoice!.id)[0]!.id, amount: 2000 });
    await t.billing.refundPayment({ paymentId: t.store.listPaymentsForInvoice(fr.invoice!.id)[0]!.id, amount: 500, toBalance: true });
    t.at("2026-02-15T09:30:00Z");
    await t.run();
    const [jan] = utcMonth(2026, 1);
    const [, mar] = utcMonth(2026, 2);
    const r = revenueReport(t.ctx, jan, mar);
    // Cash in: every card payment. Cash out: the 2000 card refund only. collected - refunded must equal cash in - cash out.
    const cashIn = t.gateway.charges.filter((c) => c.result.ok && c.currency === "EUR").reduce((s, c) => s + c.amount, 0);
    expect(cashIn).toBe(33900 + 33400); // January's three paid invoices, February's three renewals (500 came from credit)
    expect(r.collected.EUR! - r.refunded.EUR!).toBe(cashIn - 2000);
  });

  it("counts an invoice in the UTC month it was issued, not the local one (Chatham is 13:45 ahead)", async () => {
    const t = useBilling({ start: "2026-01-31T11:00:00Z" }); // already 1 February 00:45 in Chatham
    await t.subscribe({ plan: { currency: "EUR", pricing: { model: "flat", amount: 100 } } });
    t.at("2026-01-31T23:59:59.999Z");
    await t.subscribe({ plan: { currency: "EUR", pricing: { model: "flat", amount: 200 } } });
    t.at("2026-02-01T00:00:00.000Z");
    await t.subscribe({ plan: { currency: "EUR", pricing: { model: "flat", amount: 400 } } });
    const [jan, feb] = utcMonth(2026, 1);
    const [, mar] = utcMonth(2026, 2);
    expect(revenueReport(t.ctx, jan, feb)).toMatchObject({ invoiced: { EUR: 300 }, invoices: 2 });
    expect(revenueReport(t.ctx, feb, mar)).toMatchObject({ invoiced: { EUR: 400 }, invoices: 1 });
  });

  it("splits the year end at midnight UTC, where invoice numbering restarts", async () => {
    const t = useBilling({ start: "2026-12-31T23:59:59.999Z" });
    const a = await t.subscribe({ plan: { currency: "USD", pricing: { model: "flat", amount: 700 } } });
    t.advance(1);
    const b = await t.subscribe({ plan: { currency: "USD", pricing: { model: "flat", amount: 900 } } });
    expect([a.invoice!.number, b.invoice!.number]).toEqual(["INV-2026-000001", "INV-2027-000001"]);
    expect(revenueReport(t.ctx, utc("2026-10-01T00:00:00Z"), utc("2027-01-01T00:00:00Z"))).toMatchObject({ invoiced: { USD: 700 }, invoices: 1 });
    expect(revenueReport(t.ctx, utc("2027-01-01T00:00:00Z"), utc("2027-04-01T00:00:00Z"))).toMatchObject({ invoiced: { USD: 900 }, invoices: 1 });
    expect(revenueReport(t.ctx, utc("2026-12-01T00:00:00Z"), utc("2027-02-01T00:00:00Z"))).toMatchObject({ invoiced: { USD: 1600 }, invoices: 2 });
  });

  it("keeps zero- and three-decimal currencies apart and exact (JPY, KWD)", async () => {
    const t = useBilling({ start: START });
    t.billing.createTaxRate({ name: "VAT", country: "JP", percent: "10" });
    t.billing.createTaxRate({ name: "VAT", country: "KW", percent: "5" });
    await t.subscribe({ customer: { country: "JP" }, plan: { currency: "JPY", pricing: { model: "flat", amount: 1999 } } });
    await t.subscribe({ customer: { country: "KW" }, plan: { currency: "KWD", pricing: { model: "flat", amount: 12345 } } });
    // JPY: 1999 x 10% = 199.9 -> 200, total 2199. KWD: 12.345 x 5% = 0.61725 -> 0.617, total 12.962.
    expect(revenueReport(t.ctx, 0, t.now() + 1)).toMatchObject({ invoiced: { JPY: 2199, KWD: 12962 }, tax: { JPY: 200, KWD: 617 }, invoices: 2 });
  });

  it("keeps uncollectible invoices as invoiced but not collected", async () => {
    const { t, declined } = await revenueScenario();
    t.billing.markUncollectible(declined.invoice!.id);
    const r = revenueReport(t.ctx, 0, t.now() + 1);
    expect(r).toMatchObject({ invoiced: { EUR: 45800 }, collected: { EUR: 33900 }, invoices: 5 });
  });
});

describe("aging", () => {
  /** Declined invoices issued at chosen times; dunning never runs because the clock is only read, not advanced. */
  async function openInvoices() {
    const t = useBilling({ start: START });
    const make = async (at: string, currency: string, amount: number, credit = 0) => {
      t.at(at);
      const c = t.customer();
      t.gateway.decline(c.id, "insufficient_funds");
      const plan = t.plan({ currency, pricing: { model: "flat", amount } });
      if (credit > 0) {
        // credit needs a currency, which the customer gets with their first subscription; use a trial for that.
        const trial = await t.subscribe({ customer: c, plan, body: { trialDays: 30 } });
        t.billing.adjustBalance(c.id, credit, "goodwill");
        t.billing.cancelSubscription(trial.subscription.id, { atPeriodEnd: false });
      }
      const { invoice } = await t.subscribe({ customer: c, plan });
      return t.store.requireInvoice(invoice!.id);
    };
    const a = await make("2026-01-15T09:30:00Z", "EUR", 1000); //         due 29 Jan 09:30
    const b = await make("2026-02-10T09:30:00Z", "EUR", 2000, 300); //    due 24 Feb 09:30, 300 paid from credit
    const c = await make("2026-02-20T09:30:00Z", "EUR", 4000); //         due  6 Mar 09:30
    const d = await make("2026-01-15T09:30:00Z", "USD", 8000); //         due 29 Jan 09:30
    return { t, a, b, c, d };
  }

  it("buckets open invoices by whole days past due, with the amount still owed per currency", async () => {
    const { t, a, b } = await openInvoices();
    expect(a.dueAt).toBe(utc("2026-01-29T09:30:00Z"));
    expect(b.amountDue).toBe(1700);
    const now = utc("2026-03-01T12:00:00Z");
    // a, d: 31 days 2.5 h past due -> 31-60. b: 5 days 2.5 h -> 1-30, owes 2000 - 300 credit. c: not due yet -> current.
    expect(agingReport(t.ctx, now)).toEqual([
      { label: "current", invoices: 1, amount: { EUR: 4000 } },
      { label: "1-30 days", invoices: 1, amount: { EUR: 1700 } },
      { label: "31-60 days", invoices: 2, amount: { EUR: 1000, USD: 8000 } },
      { label: "61-90 days", invoices: 0, amount: {} },
      { label: "over 90 days", invoices: 0, amount: {} },
    ]);
    expect(agingReport(t.ctx, now)).toEqual(scratchAging(t, now));
  });

  it("moves an invoice at each boundary: 1 day, 31 days and 61 and 91 days past due, to the millisecond", async () => {
    const { t, a, b, c, d } = await openInvoices();
    for (const other of [b, c, d]) t.billing.voidInvoice(other.id); // only `a` is left open
    const due = a.dueAt as number;
    const bucketOf = (now: number) => agingReport(t.ctx, now).find((x) => x.invoices === 1)?.label;
    expect(bucketOf(due)).toBe("current");
    expect(bucketOf(due + DAY - 1)).toBe("current"); // D40: less than a whole day late is still "current"
    expect(bucketOf(due + DAY)).toBe("1-30 days");
    expect(bucketOf(due + 31 * DAY - 1)).toBe("1-30 days");
    expect(bucketOf(due + 31 * DAY)).toBe("31-60 days");
    expect(bucketOf(due + 61 * DAY - 1)).toBe("31-60 days");
    expect(bucketOf(due + 61 * DAY)).toBe("61-90 days");
    expect(bucketOf(due + 91 * DAY - 1)).toBe("61-90 days");
    expect(bucketOf(due + 91 * DAY)).toBe("over 90 days");
    expect(bucketOf(due + 3650 * DAY)).toBe("over 90 days");
  });

  it("leaves out paid, void and uncollectible invoices", async () => {
    const { t, a, b, c } = await openInvoices();
    t.billing.payManually(a.id, "wire");
    t.billing.voidInvoice(b.id);
    t.billing.markUncollectible(c.id);
    const buckets = agingReport(t.ctx, utc("2026-03-01T12:00:00Z"));
    expect(buckets.reduce((s, x) => s + x.invoices, 0)).toBe(1);
    expect(buckets[2]).toEqual({ label: "31-60 days", invoices: 1, amount: { USD: 8000 } });
  });

  it("is five empty buckets for an empty database", () => {
    const t = useBilling({ start: START });
    expect(agingReport(t.ctx, t.now())).toEqual(scratchAging(t, t.now()));
    expect(agingReport(t.ctx, t.now()).map((b) => b.invoices)).toEqual([0, 0, 0, 0, 0]);
  });
});

describe("overview", () => {
  it("counts subscriptions by status, open invoices, MRR and the last event", async () => {
    const { t } = await revenueScenario();
    const o = overview(t.ctx);
    expect(o).toEqual({
      subscriptionsByStatus: { active: 4, past_due: 1 },
      mrr: mrrReport(t.ctx).mrr,
      openInvoices: 1,
      lastEventSeq: t.events().at(-1)!.seq,
    });
    // EUR: 10000 + 12000 + 10000 + 10000 (past due); USD 5000 (list price, the coupon is ignored).
    expect(o.mrr).toEqual({ EUR: 42000, USD: 5000 });
  });
});

describe("reports read past the store's 500-row pages", () => {
  it("MRR, aging and overview count all 1,201 subscriptions and invoices", async () => {
    const t = useBilling({ start: START });
    const plan = t.plan({ currency: "EUR", pricing: { model: "flat", amount: 100 } });
    const customer = t.customer();
    t.store.tx(() => {
      for (let i = 0; i < 1201; i++) {
        const id = String(i).padStart(5, "0");
        t.store.putSubscription(subscriptionIn("active", { id: `sub_bulk${id}`, customerId: customer.id, planId: plan.id }));
        t.store.putInvoice(invoiceFixture(100, { id: `in_bulk${id}`, number: `INV-2026-${String(i + 1).padStart(6, "0")}`, customerId: customer.id, subscriptionId: null, currency: "EUR", status: "open", dueAt: utc("2026-01-01T00:00:00Z") }));
      }
    });
    expect(mrrReport(t.ctx)).toMatchObject({ mrr: { EUR: 120100 }, subscriptions: 1201 });
    expect(agingReport(t.ctx, utc("2026-01-15T00:00:00Z"))[1]).toEqual({ label: "1-30 days", invoices: 1201, amount: { EUR: 120100 } });
    expect(overview(t.ctx).openInvoices).toBe(1201);
  });
});

describe("the report endpoints", () => {
  it("serve the same numbers as the functions, with the documented defaults", async () => {
    const { t } = await revenueScenario();
    t.advance(2 * HOUR);
    const api = await serveApi(t);
    expect((await api("GET", "/v1/reports/mrr")).body).toEqual(mrrReport(t.ctx));
    expect((await api("GET", "/v1/reports/aging")).body).toEqual({ buckets: agingReport(t.ctx, t.now()) });
    expect((await api("GET", "/v1/reports/overview")).body).toEqual(overview(t.ctx));
    // Revenue without a range: the 31 days up to and including now.
    const to = t.now() + 1;
    expect((await api("GET", "/v1/reports/revenue")).body).toEqual(revenueReport(t.ctx, to - 31 * DAY, to));
    const q = "from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00Z";
    expect((await api("GET", `/v1/reports/revenue?${q}`)).body).toEqual(revenueReport(t.ctx, ...utcMonth(2026, 1)));
  });
});
