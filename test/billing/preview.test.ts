import { describe, expect, it } from "vitest";
import type { Invoice } from "../../src/core/invoice.js";
import { StateError } from "../../src/util/errors.js";
import { at } from "../fixtures.js";
import { type Engine, invoicesOf, money, newEngine, runAt, stateOf } from "./helpers.js";

const MONTH = { unit: "month", count: 1 } as const;

/** 31 January 2025 09:00: Basic 30.00 flat, Pro 60.00 a seat, Yearly 600.00 flat, Metered 10.00 + 0.02 a call. */
function setup(customer: Record<string, unknown> = {}) {
  const t = newEngine(at(2025, 1, 31));
  const basic = t.billing.createPlan({ name: "Basic", currency: "EUR", interval: MONTH, pricing: { model: "flat", amount: 3000 } });
  const pro = t.billing.createPlan({ name: "Pro", currency: "EUR", interval: MONTH, pricing: { model: "per_unit", unitAmount: 6000 } });
  const yearly = t.billing.createPlan({ name: "Yearly", currency: "EUR", interval: { unit: "year", count: 1 }, pricing: { model: "flat", amount: 60000 } });
  const metered = t.billing.createPlan({
    name: "Metered", currency: "EUR", interval: MONTH, pricing: { model: "flat", amount: 1000 },
    usage: { meter: "calls", aggregation: "sum", includedUnits: 100, pricing: { model: "per_unit", unitAmount: 2 } },
  });
  const c = t.billing.createCustomer({ email: "preview@example.com", name: "Preview", ...customer });
  const subscribe = async (planId: string, extra: Record<string, unknown> = {}) =>
    (await t.billing.createSubscription({ customerId: c.id, planId, ...extra })).subscription.id;
  return { ...t, basic, pro, yearly, metered, customer: c, subscribe };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/**
 * Take the preview, check it changed nothing, then let the run do the real thing at each date in `runs` and return
 * the real next invoice: the first new invoice that bills a period, or else the last new one (a final usage invoice).
 */
async function previewThenRun(t: Setup, subId: string, runs: number[]): Promise<{ preview: Invoice; real: Invoice }> {
  const before = stateOf(t as Engine, subId, t.customer.id);
  const preview = t.billing.previewNextInvoice(subId);
  expect(stateOf(t as Engine, subId, t.customer.id)).toEqual(before);
  const known = new Set(invoicesOf(t, subId).map((i) => i.id));
  for (const when of runs) await runAt(t, when);
  const fresh = invoicesOf(t, subId).filter((i) => !known.has(i.id));
  const real = fresh.find((i) => i.periodStart !== null) ?? fresh.at(-1);
  if (!real) throw new Error("the run issued no invoice");
  return { preview, real };
}

async function expectAgreement(t: Setup, subId: string, runs: number[]) {
  const { preview, real } = await previewThenRun(t, subId, runs);
  expect(money(preview)).toEqual(money(real));
  expect(preview).toMatchObject({ id: "preview", number: null });
  return { preview, real };
}

describe("the preview is the invoice the run will issue", () => {
  it("a plain renewal, with the same dates", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic.id);
    const { preview, real } = await expectAgreement(t, id, [at(2025, 2, 28)]);
    expect(preview.lines.map((l) => [l.amount, l.periodStart, l.periodEnd])).toEqual([[3000, at(2025, 2, 28), at(2025, 3, 31)]]);
    expect([preview.createdAt, preview.dueAt]).toEqual([real.createdAt, real.dueAt]);
  });

  it("a plan and quantity change on the renewal date", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic.id);
    t.billing.scheduleChange(id, { atPeriodEnd: true, planId: t.pro.id, quantity: 2 });
    const { preview } = await expectAgreement(t, id, [at(2025, 2, 28)]);
    expect(preview.total).toBe(12000);
  });

  it("a coupon attached on the renewal date", async () => {
    const t = setup();
    t.billing.createCoupon({ code: "SAVE20", kind: "percent", percentOff: "20", duration: "forever" });
    const id = await t.subscribe(t.basic.id);
    t.billing.scheduleChange(id, { atPeriodEnd: true, couponCode: "SAVE20" });
    const { preview } = await expectAgreement(t, id, [at(2025, 2, 28)]);
    expect([preview.discountTotal, preview.total]).toEqual([600, 2400]);
  });

  it("a mid-period downgrade whose credit pays the renewal", async () => {
    const t = setup();
    const id = await t.subscribe(t.pro.id, { quantity: 3 });
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), quantity: 1 });
    // 14 of 28 days left: credit 9000, charge 3000, so 6000 goes to the balance and pays the 6000 renewal.
    const { preview } = await expectAgreement(t, id, [at(2025, 2, 14), at(2025, 2, 28)]);
    expect([preview.total, preview.creditApplied, preview.amountDue]).toEqual([6000, 6000, 0]);
  });

  it("an interval change on the renewal date", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic.id);
    t.billing.scheduleChange(id, { atPeriodEnd: true, planId: t.yearly.id });
    const { preview } = await expectAgreement(t, id, [at(2025, 2, 28)]);
    expect([preview.periodStart, preview.periodEnd, preview.total]).toEqual([at(2025, 2, 28), at(2026, 2, 28), 60000]);
  });

  it("an interval change mid-period: the next period invoice is the one that change issues", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic.id);
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), planId: t.yearly.id });
    const { preview } = await expectAgreement(t, id, [at(2025, 2, 14)]);
    expect(preview.lines.map((l) => [l.kind, l.amount])).toEqual([["proration_credit", -1500], ["subscription", 60000]]);
  });

  it("the end of a trial, with a change on that date", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic.id, { trialDays: 14 });
    t.billing.scheduleChange(id, { atPeriodEnd: true, planId: t.pro.id });
    await expectAgreement(t, id, [at(2025, 2, 14)]);
  });

  it("tax, with a change on the renewal date", async () => {
    const t = setup({ country: "DE" });
    t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
    const id = await t.subscribe(t.basic.id);
    t.billing.scheduleChange(id, { atPeriodEnd: true, planId: t.pro.id });
    const { preview } = await expectAgreement(t, id, [at(2025, 2, 28)]);
    expect([preview.taxExclusive, preview.total]).toEqual([1140, 7140]);
  });

  it("credit the customer already has", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic.id);
    t.billing.adjustBalance(t.customer.id, 1000, "goodwill");
    const { preview } = await expectAgreement(t, id, [at(2025, 2, 28)]);
    expect([preview.creditApplied, preview.amountDue]).toEqual([1000, 2000]);
  });

  it("a coupon that was used up on the first invoice", async () => {
    const t = setup();
    t.billing.createCoupon({ code: "FIRST50", kind: "percent", percentOff: "50", duration: "once" });
    const id = await t.subscribe(t.basic.id, { couponCode: "FIRST50" });
    const { preview } = await expectAgreement(t, id, [at(2025, 2, 28)]);
    expect(preview.discountTotal).toBe(0);
  });

  it("metered usage recorded so far", async () => {
    const t = setup();
    const id = await t.subscribe(t.metered.id);
    t.billing.recordUsage(id, { meter: "calls", quantity: 350, idempotencyKey: "u1" });
    const { preview } = await expectAgreement(t, id, [at(2025, 2, 28)]);
    expect(preview.lines.map((l) => [l.kind, l.amount])).toEqual([["subscription", 1000], ["usage", 500]]);
  });

  it("a subscription that ends at the period end: only the last usage is invoiced", async () => {
    const t = setup();
    const id = await t.subscribe(t.metered.id);
    t.billing.recordUsage(id, { meter: "calls", quantity: 350, idempotencyKey: "u1" });
    t.billing.cancelSubscription(id, { atPeriodEnd: true });
    const { preview } = await expectAgreement(t, id, [at(2025, 2, 28)]);
    expect(preview.lines.map((l) => l.kind)).toEqual(["usage"]);
  });

  it("a subscription that ends at the period end with nothing to bill has no next invoice", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic.id);
    t.billing.cancelSubscription(id, { atPeriodEnd: true });
    expect(() => t.billing.previewNextInvoice(id)).toThrow(StateError);
    await runAt(t, at(2025, 2, 28));
    expect(invoicesOf(t, id)).toHaveLength(1);
  });

  it("a paused subscription with a resume date, and a change held during the pause", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic.id);
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 2, 14), planId: t.pro.id });
    t.clock.set(at(2025, 2, 10));
    t.billing.pauseSubscription(id, { resumesAt: "2025-03-10T09:00:00Z" });
    const { preview } = await expectAgreement(t, id, [at(2025, 2, 14), at(2025, 3, 10)]);
    expect([preview.periodStart, preview.periodEnd, preview.total]).toEqual([at(2025, 3, 10), at(2025, 4, 10), 6000]);
  });

  it("a past-due subscription: the renewal it gets once paid, after the change that was held", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic.id);
    t.gateway.decline(t.customer.id, "insufficient_funds");
    await runAt(t, at(2025, 2, 28));
    expect(t.store.requireSubscription(id).status).toBe("past_due");
    t.billing.scheduleChange(id, { effectiveAt: at(2025, 3, 14), planId: t.pro.id });
    const before = stateOf(t as Engine, id, t.customer.id);
    const preview = t.billing.previewNextInvoice(id);
    expect(stateOf(t as Engine, id, t.customer.id)).toEqual(before);
    t.gateway.accept(t.customer.id);
    t.billing.payManually(invoicesOf(t, id).find((i) => i.status === "open")!.id, "wire-1");
    await runAt(t, at(2025, 3, 14));
    await runAt(t, at(2025, 3, 31));
    const real = invoicesOf(t, id).find((i) => i.periodStart === at(2025, 3, 31))!;
    expect(money(preview)).toEqual(money(real));
    expect(preview.total).toBe(6000);
  });

  it("a late run: the preview is the renewal the next run will issue", async () => {
    const t = setup();
    const id = await t.subscribe(t.basic.id);
    t.billing.scheduleChange(id, { atPeriodEnd: true, planId: t.pro.id });
    t.clock.set(at(2025, 3, 5)); // the run has not happened since 28 February
    await expectAgreement(t, id, [at(2025, 3, 5)]);
  });
});
