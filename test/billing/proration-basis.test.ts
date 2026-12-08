import { describe, expect, it } from "vitest";
import { at } from "../fixtures.js";
import { invoicesOf, newEngine, runAt } from "./helpers.js";

/**
 * The two proration limits of the immediate-change rule, and how scheduled changes price them instead
 * (docs/money-and-time.md, "Proration"):
 * 1. a discounted period is credited at list price, and the rest of it is charged at list price;
 * 2. an interval change credits the period invoice's subscription line, ignoring an earlier change in the period.
 * Scheduled changes credit what the period actually cost on its current terms and keep that period's discount for
 * the rest of it. Immediate changes keep today's amounts.
 */

const MONTH = { unit: "month", count: 1 } as const;

function setup() {
  const t = newEngine(at(2025, 1, 31));
  const basic = t.billing.createPlan({ name: "Basic", currency: "USD", interval: MONTH, pricing: { model: "flat", amount: 3000 } });
  const pro = t.billing.createPlan({ name: "Pro", currency: "USD", interval: MONTH, pricing: { model: "flat", amount: 6000 } });
  const seats = t.billing.createPlan({ name: "Seats", currency: "USD", interval: MONTH, pricing: { model: "per_unit", unitAmount: 1000 } });
  const yearly = t.billing.createPlan({ name: "Yearly", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "flat", amount: 30000 } });
  t.billing.createCoupon({ code: "SAVE20", kind: "percent", percentOff: "20", duration: "forever" });
  t.billing.createCoupon({ code: "FIVEOFF", kind: "fixed", amountOff: 500, currency: "USD", duration: "forever" });
  const customer = t.billing.createCustomer({ email: "basis@example.com", name: "Basis" });
  const subscribe = async (planId: string, extra: Record<string, unknown> = {}) =>
    (await t.billing.createSubscription({ customerId: customer.id, planId, ...extra })).subscription.id;
  const lines = (subId: string, n: number) => invoicesOf(t, subId)[n]!.lines.map((l) => [l.kind, l.amount]);
  return { ...t, basic, pro, seats, yearly, customer, subscribe, lines };
}

describe("limit 1: a discounted period", () => {
  it("scheduled upgrade mid-period: credits what was paid and keeps the 20% for the rest of the period", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic.id, { couponCode: "SAVE20" }); // paid 2400 for [31 Jan, 28 Feb)
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), planId: t.pro.id });
    await runAt(t, at(2025, 2, 14));
    // 14 of 28 days left: 2400 x 1/2 credited, 6000 x 80% x 1/2 charged.
    expect(t.lines(id, 1)).toEqual([["proration_credit", -1200], ["proration_charge", 2400]]);
    expect(invoicesOf(t, id)[1]!.total).toBe(1200);
  });

  it("scheduled downgrade mid-period: does not credit more than was paid", async () => {
    const t = setup();
    const id = await t.subscribe(t.pro.id, { couponCode: "SAVE20" }); // paid 4800
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), planId: t.basic.id });
    await runAt(t, at(2025, 2, 14));
    expect(t.lines(id, 1)).toEqual([["proration_credit", -2400], ["proration_charge", 1200]]);
    expect(t.store.requireCustomer(t.customer.id).balance).toBe(1200);
  });

  it("a fixed coupon keeps the period's discount in proportion (500 off 3000 is one sixth)", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic.id, { couponCode: "FIVEOFF" }); // paid 2500
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), planId: t.pro.id });
    await runAt(t, at(2025, 2, 14));
    expect(t.lines(id, 1)).toEqual([["proration_credit", -1250], ["proration_charge", 2500]]); // 6000 x 5/6 x 1/2
  });

  it("scheduled interval change mid-period: the new period is discounted like a renewal would be", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic.id, { couponCode: "SAVE20" });
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), planId: t.yearly.id });
    await runAt(t, at(2025, 2, 14));
    const year = invoicesOf(t, id)[1]!;
    expect(year.lines.map((l) => [l.kind, l.amount, l.discountAmount])).toEqual([["proration_credit", -1200, 0], ["subscription", 30000, 6000]]);
    expect(year.total).toBe(22800);
  });

  it("immediate changes credit what was paid (BUG-22), and the new period of an interval change carries the coupon (BUG-21)", async () => {
    const t = setup();
    const up = await t.subscribe(t.basic.id, { couponCode: "SAVE20" });
    const year = await t.subscribe(t.basic.id, { couponCode: "SAVE20" });
    t.clock.set(at(2025, 2, 14));
    await t.billing.changeSubscription(up, { planId: t.pro.id });
    await t.billing.changeSubscription(year, { planId: t.yearly.id });
    expect(t.lines(up, 1)).toEqual([["proration_credit", -1200], ["proration_charge", 3000]]);
    expect(invoicesOf(t, year)[1]!.lines.map((l) => [l.kind, l.amount, l.discountAmount])).toEqual([["proration_credit", -1200, 0], ["subscription", 30000, 6000]]);
  });

  it("without a coupon, scheduled and immediate agree to the unit, descriptions included", async () => {
    const t = setup();
    const a = await t.subscribe(t.basic.id);
    const b = await t.subscribe(t.basic.id);
    t.billing.scheduleChange(a, { effectiveAt: at(2025, 2, 14), planId: t.pro.id });
    await runAt(t, at(2025, 2, 14));
    await t.billing.changeSubscription(b, { planId: t.pro.id });
    const strip = (id: string) => invoicesOf(t, id)[1]!.lines.map((l) => [l.kind, l.description, l.amount]);
    expect(strip(a)).toEqual(strip(b));
  });
});

describe("limit 2: an interval change after an earlier change in the same period", () => {
  it("scheduled: the credit is for the seats the customer has when the interval changes", async () => {
    const t = setup();
    const id = await t.subscribe(t.seats.id, { quantity: 3 }); // 3000 for February
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 7), quantity: 5 });
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 21), planId: t.yearly.id });
    await runAt(t, at(2025, 2, 7));
    await runAt(t, at(2025, 2, 21));
    // 7 Feb: 21 of 28 days left, +2 seats: credit 2250, charge 3750. 21 Feb: 7 days left on 5 seats: credit 5000 x 1/4.
    expect(t.lines(id, 1)).toEqual([["proration_credit", -2250], ["proration_charge", 3750]]);
    expect(t.lines(id, 2)).toEqual([["proration_credit", -1250], ["subscription", 30000]]);
  });

  it("immediate: keeps today's amount (the credit is on the 3 seats of the period invoice)", async () => {
    const t = setup();
    const id = await t.subscribe(t.seats.id, { quantity: 3 });
    t.clock.set(at(2025, 2, 7));
    await t.billing.changeSubscription(id, { quantity: 5 });
    t.clock.set(at(2025, 2, 21));
    await t.billing.changeSubscription(id, { planId: t.yearly.id });
    expect(t.lines(id, 2)).toEqual([["proration_credit", -750], ["subscription", 30000]]);
  });
});
