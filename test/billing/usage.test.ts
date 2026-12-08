/**
 * Billing.recordUsage and usage billing at renewal (README: "optional metered usage (sum, max or last value) above an
 * included allowance"; plans.ts: "Usage that is billed in arrears at the end of each period").
 */
import { describe, expect, it } from "vitest";
import { StateError, ValidationError } from "../../src/util/errors.js";
import { MINUTE, type TestBilling, expectBooksBalance, useBilling, utc } from "../helpers/index.js";

const START = "2026-03-01T00:00:00Z";
const END = utc("2026-04-01T00:00:00Z");

async function metered(usage: Record<string, unknown>, extra: { customer?: Record<string, unknown>; couponCode?: string } = {}) {
  const t = useBilling({ start: START });
  const plan = t.plan({ pricing: { model: "flat", amount: 1000 }, usage: { meter: "api_calls", pricing: { model: "per_unit", unitAmount: 1 }, ...usage } });
  const made = await t.subscribe({ plan, ...(extra.customer ? { customer: extra.customer } : {}), body: extra.couponCode ? { couponCode: extra.couponCode } : {} });
  return { t, ...made }; // `made.plan` is the metered plan
}
const record = (t: TestBilling, subId: string, quantity: number, key: string, timestamp?: number) =>
  t.billing.recordUsage(subId, { meter: "api_calls", quantity, idempotencyKey: key, ...(timestamp === undefined ? {} : { timestamp }) });
const usageLines = (t: TestBilling, subId: string) => t.store.listInvoicesForSubscription(subId).flatMap((i) => i.lines.filter((l) => l.kind === "usage").map((l) => [l.quantity, l.amount, l.periodStart, l.periodEnd]));

describe("windows", () => {
  it("bills usage from the first to the last millisecond of a period in that period, and the end instant in the next", async () => {
    const { t, subscription } = await metered({});
    record(t, subscription.id, 1, "at-start", utc(START));
    t.at(END - 1);
    record(t, subscription.id, 10, "last-ms", END - 1);
    t.at(END);
    record(t, subscription.id, 100, "at-end", END); // recorded before the run, belongs to April
    await t.run();
    t.at("2026-05-01T00:00:00Z");
    await t.run();
    expect(usageLines(t, subscription.id)).toEqual([[11, 11, utc(START), END], [100, 100, END, utc("2026-05-01T00:00:00Z")]]);
    expectBooksBalance(t);
  });

  it("accepts a late record for a period that has ended but not been invoiced yet, and bills it in that period", async () => {
    const { t, subscription } = await metered({});
    t.at(END + 3 * 3_600_000); // the run has not happened yet
    record(t, subscription.id, 7, "late", END - 1);
    await t.run();
    expect(usageLines(t, subscription.id)).toEqual([[7, 7, utc(START), END]]);
  });

  it("refuses a record for a period that has already been invoiced", async () => {
    const { t, subscription } = await metered({});
    t.at(END);
    await t.run();
    expect(() => record(t, subscription.id, 7, "too-late", END - 1)).toThrow(StateError);
    expect(() => record(t, subscription.id, 7, "too-late", END - 1)).toThrow(/already been invoiced/);
  });

  it("accepts timestamps up to five minutes in the future, and no further", async () => {
    const { t, subscription } = await metered({});
    expect(record(t, subscription.id, 1, "skew", t.now() + 5 * MINUTE).duplicate).toBe(false);
    expect(() => record(t, subscription.id, 1, "future", t.now() + 5 * MINUTE + 1)).toThrow(ValidationError);
  });
});

describe("replayed keys", () => {
  it("return the first record, bill it once and emit one event, even with a different quantity", async () => {
    const { t, subscription } = await metered({});
    const first = record(t, subscription.id, 40, "batch-1");
    const again = record(t, subscription.id, 999, "batch-1");
    expect(again).toEqual({ record: first.record, duplicate: true });
    expect(t.events("usage.recorded")).toHaveLength(1);
    expect(t.events("usage.recorded")[0]?.data).toEqual({ subscriptionId: subscription.id, meter: "api_calls", quantity: 40 });
    t.at(END);
    await t.run();
    expect(usageLines(t, subscription.id)).toEqual([[40, 40, utc(START), END]]);
    expectBooksBalance(t);
  });

  it("are per subscription: the same key on another subscription is a new record", async () => {
    const { t, subscription, customer, plan } = await metered({});
    const other = await t.subscribe({ customer, plan });
    expect(record(t, subscription.id, 1, "k").duplicate).toBe(false);
    expect(record(t, other.subscription.id, 1, "k").duplicate).toBe(false);
  });
});

describe("refusals", () => {
  it("refuses another meter, a plan without usage, and subscriptions that are paused, unpaid or canceled", async () => {
    const { t, subscription, customer } = await metered({});
    expect(() => t.billing.recordUsage(subscription.id, { meter: "storage_gb", quantity: 1, idempotencyKey: "k" })).toThrow(/meters "api_calls"/);
    const flat = await t.subscribe({ customer });
    expect(() => record(t, flat.subscription.id, 1, "k")).toThrow(/no metered price/);
    t.advanceDays(1);
    t.billing.pauseSubscription(subscription.id, {});
    expect(() => record(t, subscription.id, 1, "k")).toThrow(StateError);
    t.advanceDays(1);
    await t.billing.resumeSubscription(subscription.id);
    t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false });
    expect(() => record(t, subscription.id, 1, "k2")).toThrow(StateError);
    expect(() => t.billing.recordUsage("sub_missing", { meter: "api_calls", quantity: 1, idempotencyKey: "k" })).toThrow(/does not exist/);
    expect(() => t.billing.recordUsage(flat.subscription.id, { meter: "api_calls", quantity: -1, idempotencyKey: "k" })).toThrow(ValidationError);
  });

  it("accepts usage during a trial but never bills it (the trial is free)", async () => {
    const t = useBilling({ start: START });
    const plan = t.plan({ trialDays: 14, usage: { meter: "api_calls", pricing: { model: "per_unit", unitAmount: 1 } } });
    const { subscription } = await t.subscribe({ plan });
    record(t, subscription.id, 5000, "trial");
    t.advanceDays(14);
    await t.run();
    t.at(t.store.requireSubscription(subscription.id).currentPeriodEnd);
    await t.run();
    expect(usageLines(t, subscription.id)).toEqual([]);
    expectBooksBalance(t);
  });
});

describe("prices and aggregations", () => {
  it.each([
    ["graduated", { includedUnits: 100, pricing: { model: "tiered_graduated", tiers: [{ upTo: 100, unitAmount: 5 }, { upTo: 1000, unitAmount: 3 }, { unitAmount: 1 }] } }, [600, 700], 1200, 100 * 5 + 900 * 3 + 200 * 1],
    ["volume", { pricing: { model: "tiered_volume", tiers: [{ upTo: 1000, unitAmount: 5 }, { unitAmount: 2, flatAmount: 500 }] } }, [600, 700], 1300, 1300 * 2 + 500],
    ["package", { includedUnits: 50, pricing: { model: "package", packageSize: 100, packageAmount: 250 } }, [120, 31], 101, 2 * 250],
  ] as const)("bills %s usage above the allowance", async (_name, usage, quantities, billable, amount) => {
    const { t, subscription } = await metered(usage);
    quantities.forEach((q, i) => record(t, subscription.id, q, `k${i}`));
    t.at(END);
    await t.run();
    expect(usageLines(t, subscription.id)).toEqual([[billable, amount, utc(START), END]]);
    expectBooksBalance(t);
  });

  it.each([
    ["max", [5, 9, 3], 9],
    ["last", [5, 9, 3], 3],
    ["sum", [5, 9, 3], 17],
  ] as const)("aggregates with %s", async (aggregation, quantities, used) => {
    const { t, subscription } = await metered({ aggregation, pricing: { model: "per_unit", unitAmount: 100 } });
    quantities.forEach((q, i) => {
      t.advance(MINUTE);
      record(t, subscription.id, q, `k${i}`);
    });
    t.at(END);
    await t.run();
    expect(usageLines(t, subscription.id)).toEqual([[used, used * 100, utc(START), END]]);
  });

  it("adds no usage line when nothing is billable", async () => {
    const { t, subscription } = await metered({ includedUnits: 100 });
    record(t, subscription.id, 100, "k");
    t.at(END);
    await t.run();
    expect(t.store.listInvoicesForSubscription(subscription.id)[1]?.lines.map((l) => l.kind)).toEqual(["subscription"]);
  });

  it("discounts and taxes usage like the recurring charge", async () => {
    const { t, subscription } = await metered({ pricing: { model: "per_unit", unitAmount: 10 } }, { customer: { country: "DE" } });
    t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
    t.billing.createCoupon({ code: "ALWAYS20", kind: "percent", percentOff: "20", duration: "forever" });
    // The coupon must be attached at creation; a second subscription carries it.
    const { subscription: withCoupon } = await t.subscribe({ customer: t.store.requireCustomer(t.store.requireSubscription(subscription.id).customerId), plan: t.store.requirePlan(subscription.planId), body: { couponCode: "ALWAYS20" } });
    record(t, withCoupon.id, 50, "k");
    t.at(END);
    await t.run();
    const renewal = t.store.listInvoicesForSubscription(withCoupon.id)[1];
    expect(renewal?.lines.map((l) => [l.kind, l.amount, l.discountAmount, l.taxAmount])).toEqual([["subscription", 1000, 200, 152], ["usage", 500, 100, 76]]);
    expect(renewal?.total).toBe(1428);
    expectBooksBalance(t);
  });
});
