/**
 * Billing.changeSubscription: immediate plan and quantity changes (README: "plan changes with proration";
 * docs/money-and-time.md: "Proration is by milliseconds: credit = paid amount x remaining time / period length").
 *
 * The standard scenario: a monthly subscription started 2026-03-01 00:00 UTC (period ends 2026-04-01 00:00, 31 days) is
 * changed at 2026-03-16 12:00 UTC, exactly half-way, so every prorated amount is half of a price.
 */
import { describe, expect, it } from "vitest";
import type { ProrationBehavior } from "../../src/core/proration.js";
import { StateError, ValidationError } from "../../src/util/errors.js";
import { type TestBilling, expectBooksBalance, isoOf, useBilling, utc } from "../helpers/index.js";

const START = "2026-03-01T00:00:00Z";
const HALF_WAY = "2026-03-16T12:00:00Z";
const PERIOD_END = utc("2026-04-01T00:00:00Z");

interface Setup {
  readonly from: Record<string, unknown>;
  readonly to?: Record<string, unknown>;
  readonly quantity?: number;
  readonly rounding?: "per_line" | "per_invoice";
  readonly vat?: boolean;
  readonly coupon?: string;
}

async function subscribed(s: Setup) {
  const t = useBilling({ start: START });
  if (s.vat !== false) t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
  t.billing.setTaxConfig({ sellerCountry: null, reverseChargeCountries: [], rounding: s.rounding ?? "per_invoice" });
  if (s.coupon) t.billing.createCoupon({ code: s.coupon, kind: "percent", percentOff: "20", duration: "forever" });
  const from = t.plan({ name: "Basic", currency: "EUR", ...s.from });
  const to = s.to ? t.plan({ name: "Pro", currency: "EUR", ...s.to }) : from;
  const made = await t.subscribe({ plan: from, customer: { country: "DE" }, body: { quantity: s.quantity ?? 1, ...(s.coupon ? { couponCode: s.coupon } : {}) } });
  t.at(HALF_WAY);
  return { t, from, to, ...made };
}

const lines = (inv: { lines: readonly { kind: string; amount: number; taxAmount: number; discountAmount: number }[] } | null | undefined) =>
  inv?.lines.map((l) => [l.kind, l.amount, l.taxAmount]) ?? null;

// ---------------------------------------------------------------- the matrix

interface Case {
  readonly name: string;
  readonly setup: Setup;
  readonly change: (to: string) => Record<string, unknown>;
  /** [credit, charge] before tax, and the correct tax on each line. */
  readonly credit: number;
  readonly charge: number;
  readonly creditTax: number;
  readonly chargeTax: number;
}

const CASES: Case[] = [
  { name: "upgrade 10.00 -> 30.00", setup: { from: { pricing: { model: "flat", amount: 1000 } }, to: { pricing: { model: "flat", amount: 3000 } } }, change: (to) => ({ planId: to }), credit: 500, charge: 1500, creditTax: -95, chargeTax: 285 },
  { name: "downgrade 30.00 -> 10.00", setup: { from: { pricing: { model: "flat", amount: 3000 } }, to: { pricing: { model: "flat", amount: 1000 } } }, change: (to) => ({ planId: to }), credit: 1500, charge: 500, creditTax: -285, chargeTax: 95 },
  { name: "seats 2 -> 5 at 5.00", setup: { from: { pricing: { model: "per_unit", unitAmount: 500 } }, quantity: 2 }, change: () => ({ quantity: 5 }), credit: 500, charge: 1250, creditTax: -95, chargeTax: 238 },
  { name: "seats 5 -> 2 at 5.00", setup: { from: { pricing: { model: "per_unit", unitAmount: 500 } }, quantity: 5 }, change: () => ({ quantity: 2 }), credit: 1250, charge: 500, creditTax: -238, chargeTax: 95 },
];

describe.each(["per_line", "per_invoice"] as const)("with 19%% VAT rounded %s", (rounding) => {
  for (const c of CASES) {
    const net = c.charge - c.credit;
    const tax = c.creditTax + c.chargeTax; // per_line: each line rounded; per_invoice: rounded once on the net (same here)
    const total = net + tax;
    // BUG-6: a credit-heavy invoice gets tax of the wrong sign with per_invoice rounding.
    const broken = rounding === "per_invoice" && net < 0;
    const test = it; // BUG-6 is fixed: these cases used to run as it.fails

    for (const behavior of ["create_prorations", "always_invoice"] as const) {
      test(`${broken ? "BUG-6: " : ""}${c.name}, ${behavior}: credits the unused time, charges the rest, taxes both`, async () => {
        const { t, to, subscription, customer } = await subscribed({ ...c.setup, rounding });
        const balanceBefore = t.store.requireCustomer(customer.id).balance;
        const out = await t.billing.changeSubscription(subscription.id, { ...c.change(to.id), prorationBehavior: behavior });
        const inv = out.invoice;
        expect(inv?.lines.map((l) => [l.kind, l.amount])).toEqual([["proration_credit", -c.credit], ["proration_charge", c.charge]]);
        expect(inv?.taxExclusive).toBe(tax);
        expect(inv?.total).toBe(Math.max(0, total));
        expect(inv?.balanceCredited).toBe(Math.max(0, -total));
        expect(t.store.requireCustomer(customer.id).balance - balanceBefore).toBe(Math.max(0, -total));
        if (total > 0) {
          // always_invoice collects now; create_prorations leaves the invoice for the next run.
          expect(inv?.status).toBe(behavior === "always_invoice" ? "paid" : "open");
          await t.run();
          expect(t.store.requireInvoice(inv?.id as string).status).toBe("paid");
        } else {
          expect(inv?.status).toBe("paid");
        }
        expect(out.subscription.currentPeriodEnd).toBe(PERIOD_END);
        expectBooksBalance(t);
      });
    }

    if (!broken) {
      it(`${c.name}, create_prorations: taxes each line the same way under either rounding here`, async () => {
        const { t, to, subscription } = await subscribed({ ...c.setup, rounding });
        const out = await t.billing.changeSubscription(subscription.id, c.change(to.id));
        expect(lines(out.invoice)).toEqual([["proration_credit", -c.credit, c.creditTax], ["proration_charge", c.charge, c.chargeTax]]);
      });
    }

    it(`${c.name}, none: switches without an invoice, and the next renewal is at the new price`, async () => {
      const { t, to, subscription, customer } = await subscribed({ ...c.setup, rounding });
      const out = await t.billing.changeSubscription(subscription.id, { ...c.change(to.id), prorationBehavior: "none" });
      expect(out.invoice).toBeNull();
      expect(t.store.listInvoicesForCustomer(customer.id)).toHaveLength(1);
      t.at(PERIOD_END);
      await t.run();
      const renewal = t.store.listInvoicesForSubscription(subscription.id)[1];
      expect(renewal?.subtotal).toBe(2 * c.charge); // the whole new price for a whole period
      expectBooksBalance(t);
    });
  }
});

describe("descriptions and events of a change", () => {
  it("names the old and new plans and the dates on the lines, and records what changed", async () => {
    const { t, to, subscription } = await subscribed({ from: { pricing: { model: "flat", amount: 1000 } }, to: { pricing: { model: "flat", amount: 3000 } }, quantity: 1 });
    const out = await t.billing.changeSubscription(subscription.id, { planId: to.id, quantity: 2 });
    expect(out.invoice?.lines.map((l) => l.description)).toEqual(["Unused time on Basic after 16 Mar 2026", "Remaining time on Pro (16 Mar 2026 to 1 Apr 2026)"]);
    expect(out.invoice?.lines[1]?.amount).toBe(1500); // a flat price ignores the quantity (D1): half of 30.00
    expect(t.eventTypes().slice(-4)).toEqual(["subscription.plan_changed", "subscription.quantity_changed", "invoice.created", "invoice.finalized"]);
    expect(out.subscription).toMatchObject({ planId: to.id, quantity: 2 });
    expectBooksBalance(t);
  });
});

// ---------------------------------------------------------------- coupons

describe("with a coupon", () => {
  // S2 / BUG-22: the upgrade case is in suspects.test.ts; this is the downgrade side of the same bug.
  it("BUG-22: on a downgrade, credits half of what was paid (40.00 of 80.00), not half of the list price (50.00)", async () => {
    const { t, to, subscription, invoice } = await subscribed({ from: { pricing: { model: "flat", amount: 10_000 } }, to: { pricing: { model: "flat", amount: 2000 } }, coupon: "ALWAYS20", vat: false });
    expect(invoice?.amountPaid).toBe(8000);
    const out = await t.billing.changeSubscription(subscription.id, { planId: to.id });
    expect(out.invoice?.lines.find((l) => l.kind === "proration_credit")?.amount).toBe(-4000);
  });

  it("keeps a forever coupon on renewals after a same-interval change", async () => {
    const { t, to, subscription } = await subscribed({ from: { pricing: { model: "flat", amount: 1000 } }, to: { pricing: { model: "flat", amount: 3000 } }, coupon: "ALWAYS20", vat: false });
    await t.billing.changeSubscription(subscription.id, { planId: to.id, prorationBehavior: "none" });
    t.at(PERIOD_END);
    await t.run();
    expect(t.store.listInvoicesForSubscription(subscription.id).at(-1)).toMatchObject({ subtotal: 3000, discountTotal: 600, total: 2400 });
    expectBooksBalance(t);
  });
});

// ---------------------------------------------------------------- unpaid periods

describe("changing a subscription whose period was never paid", () => {
  // BUG-26 (docs/testing.md), the change side: the credit for unused time is given whether or not the period was paid.
  it("BUG-26: gives no credit for unused time of a period that is still unpaid", async () => {
    const t = useBilling({ start: START });
    const big = t.plan({ pricing: { model: "flat", amount: 10_000 } });
    const small = t.plan({ pricing: { model: "flat", amount: 2000 } });
    const customer = t.customer();
    t.gateway.decline(customer.id);
    const { subscription } = await t.subscribe({ customer, plan: big });
    expect(t.store.requireSubscription(subscription.id).status).toBe("past_due");
    t.at(HALF_WAY);
    await t.billing.changeSubscription(subscription.id, { planId: small.id });
    expect(t.store.requireCustomer(customer.id).balance).toBe(0); // nothing was paid, so nothing is owed back
  });
});

// ---------------------------------------------------------------- interval changes

describe("changing the billing interval", () => {
  async function monthlyToYearly(extra: Setup["coupon"] = undefined, behavior: ProrationBehavior = "create_prorations") {
    const s = await subscribed({ from: { pricing: { model: "flat", amount: 1000 } }, to: { interval: { unit: "year" }, pricing: { model: "flat", amount: 10_000 } }, vat: false, ...(extra ? { coupon: extra } : {}) });
    const out = await s.t.billing.changeSubscription(s.subscription.id, { planId: s.to.id, prorationBehavior: behavior });
    return { ...s, out };
  }

  it("starts a new yearly period now, credits the unused paid time, invoices the year and collects at once", async () => {
    const { t, out, customer } = await monthlyToYearly();
    expect(out.subscription).toMatchObject({ anchor: utc(HALF_WAY), currentPeriodStart: utc(HALF_WAY), currentPeriodEnd: utc("2027-03-16T12:00:00Z") });
    expect(out.invoice?.lines.map((l) => [l.kind, l.amount])).toEqual([["proration_credit", -500], ["subscription", 10_000]]);
    expect(out.invoice).toMatchObject({ total: 9500, status: "paid", periodStart: utc(HALF_WAY), periodEnd: utc("2027-03-16T12:00:00Z") });
    expect(t.gateway.totalCharged(customer.id)).toBe(1000 + 9500);
    expectBooksBalance(t);
  });

  it("bills the usage of the shortened old period on the change invoice", async () => {
    const t = useBilling({ start: START });
    const monthly = t.plan({ pricing: { model: "flat", amount: 1000 }, usage: { meter: "api_calls", pricing: { model: "per_unit", unitAmount: 3 } } });
    const yearly = t.plan({ interval: { unit: "year" }, pricing: { model: "flat", amount: 10_000 }, usage: { meter: "api_calls", pricing: { model: "per_unit", unitAmount: 3 } } });
    const { subscription } = await t.subscribe({ plan: monthly });
    t.advanceDays(3);
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 100, idempotencyKey: "u1" });
    t.at(HALF_WAY);
    const out = await t.billing.changeSubscription(subscription.id, { planId: yearly.id });
    expect(out.invoice?.lines.map((l) => [l.kind, l.amount])).toEqual([["proration_credit", -500], ["subscription", 10_000], ["usage", 300]]);
    expectBooksBalance(t);
  });

  it("credits a yearly-to-monthly downgrade to the balance", async () => {
    const t = useBilling({ start: START });
    const yearly = t.plan({ interval: { unit: "year" }, pricing: { model: "flat", amount: 36_500 } });
    const monthly = t.plan({ pricing: { model: "flat", amount: 1000 } });
    const { subscription, customer } = await t.subscribe({ plan: yearly });
    t.at("2026-09-01T00:00:00Z"); // 184 of 365 days used
    const out = await t.billing.changeSubscription(subscription.id, { planId: monthly.id });
    expect(out.invoice?.lines.map((l) => [l.kind, l.amount])).toEqual([["proration_credit", -18_100], ["subscription", 1000]]);
    expect(out.invoice).toMatchObject({ total: 0, balanceCredited: 17_100, status: "paid" });
    expect(t.store.requireCustomer(customer.id).balance).toBe(17_100);
    expectBooksBalance(t);
  });

  // S1 / BUG-21 (a forever coupon skipped on the new period's invoice) is in suspects.test.ts.

  // BUG-25 (docs/testing.md): with prorationBehavior "none" the change returns before the interval-change branch, so
  // the subscription starts a new one-year period with no invoice at all: a free year.
  it("BUG-25: never starts a new period without invoicing it, even with prorationBehavior none", async () => {
    const { t, out, subscription } = await monthlyToYearly(undefined, "none");
    const newPeriodStart = out.subscription.currentPeriodStart;
    expect(isoOf(out.subscription.currentPeriodEnd)).toBe("2027-03-16T12:00:00.000Z");
    expect(t.store.findInvoiceForPeriod(subscription.id, newPeriodStart)).toBeDefined();
  });
});

// ---------------------------------------------------------------- trials and refusals

describe("changing a trial", () => {
  it("switches plan and quantity without invoicing, and the first invoice uses the new plan", async () => {
    const t = useBilling({ start: START });
    const basic = t.plan({ trialDays: 14, pricing: { model: "flat", amount: 1000 } });
    const pro = t.plan({ interval: { unit: "year" }, pricing: { model: "per_unit", unitAmount: 10_000 } });
    const { subscription } = await t.subscribe({ plan: basic });
    t.advanceDays(5);
    const out = await t.billing.changeSubscription(subscription.id, { planId: pro.id, quantity: 2 });
    expect(out.invoice).toBeNull();
    expect(out.subscription).toMatchObject({ status: "trialing", planId: pro.id, quantity: 2, trialEnd: subscription.trialEnd });
    t.at(subscription.trialEnd as number);
    await t.run();
    expect(t.store.listInvoicesForSubscription(subscription.id)).toEqual([
      expect.objectContaining({ subtotal: 20_000, periodStart: subscription.trialEnd, periodEnd: utc("2027-03-15T00:00:00Z") }),
    ]);
    expectBooksBalance(t);
  });
});

describe("refused changes", () => {
  it("refuses nothing to change, a paused or canceled subscription, another currency and a retired plan", async () => {
    const t = useBilling({ start: START });
    const plan = t.plan();
    const { subscription } = await t.subscribe({ plan });
    await expect(t.billing.changeSubscription(subscription.id, { planId: plan.id })).rejects.toThrow(/nothing to change/);
    await expect(t.billing.changeSubscription(subscription.id, { planId: t.plan({ currency: "EUR" }).id })).rejects.toThrow(ValidationError);
    const retired = t.plan();
    t.billing.updatePlan(retired.id, { active: false });
    await expect(t.billing.changeSubscription(subscription.id, { planId: retired.id })).rejects.toThrow(StateError);
    t.advanceDays(3);
    t.billing.pauseSubscription(subscription.id, {});
    await expect(t.billing.changeSubscription(subscription.id, { quantity: 2 })).rejects.toThrow(StateError);
    t.advanceDays(2);
    await t.billing.resumeSubscription(subscription.id);
    t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false });
    await expect(t.billing.changeSubscription(subscription.id, { quantity: 2 })).rejects.toThrow(StateError);
    expectBooksBalance(t);
  });
});

// ---------------------------------------------------------------- item 10

describe("the EUR 100 -> EUR 20 downgrade with 19% VAT (BUG-6 through the real engine)", () => {
  async function downgrade(rounding: "per_line" | "per_invoice"): Promise<{ t: TestBilling; inv: NonNullable<Awaited<ReturnType<TestBilling["billing"]["changeSubscription"]>>["invoice"]>; customerId: string }> {
    const { t, to, subscription, customer } = await subscribed({ from: { name: "Big", pricing: { model: "flat", amount: 10_000 } }, to: { name: "Small", pricing: { model: "flat", amount: 2000 } }, rounding });
    const out = await t.billing.changeSubscription(subscription.id, { planId: to.id });
    return { t, inv: out.invoice as NonNullable<typeof out.invoice>, customerId: customer.id };
  }

  // What the customer is owed: 50.00 unused minus 10.00 for the rest of the month = 40.00, plus the 19% VAT on that
  // 40.00 (7.60) that they paid up front: 47.60 back to their balance.
  it("refunds the VAT on the net credit with per-line rounding: 47.60 to the balance", async () => {
    const { t, inv, customerId } = await downgrade("per_line");
    expect(lines(inv)).toEqual([["proration_credit", -5000, -950], ["proration_charge", 1000, 190]]);
    expect(inv).toMatchObject({ subtotal: -4000, taxExclusive: -760, total: 0, balanceCredited: 4760, status: "paid" });
    expect(t.store.requireCustomer(customerId).balance).toBe(4760);
    expectBooksBalance(t);
  });

  // BUG-6: with per-invoice rounding (the default) the tax comes out as +7.60, so the customer gets 32.40 instead of
  // 47.60. verifyIntegrity cannot see it: the wrong numbers add up.
  it("BUG-6: refunds the VAT on the net credit with per-invoice rounding (the default): 47.60 to the balance", async () => {
    const { t, inv, customerId } = await downgrade("per_invoice");
    expect(inv).toMatchObject({ subtotal: -4000, taxExclusive: -760, balanceCredited: 4760 });
    expect(t.store.requireCustomer(customerId).balance).toBe(4760);
  });

  it("keeps the integrity check and the books clean with per-invoice rounding too (BUG-6 fixed)", async () => {
    const { t, inv } = await downgrade("per_invoice");
    expect(inv.taxExclusive).toBe(-760); // was +760, the wrong sign, before the fix
    expectBooksBalance(t);
  });
});
