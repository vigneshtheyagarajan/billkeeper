/**
 * Billing.pauseSubscription and resumeSubscription (core/subscription.ts: "Resume a paused subscription. Billing is
 * re-anchored at now: a new period starts today and the customer is invoiced for it. Trial time left when it was paused
 * is not given back.").
 */
import { describe, expect, it } from "vitest";
import { StateError, ValidationError } from "../../src/util/errors.js";
import { DAY, expectBooksBalance, isoOf, useBilling, utc } from "../helpers/index.js";

const START = "2026-03-01T00:00:00Z";

describe("pause without a resume date", () => {
  it("stops renewals and usage until resumed by hand, then starts a new period and charges it at once", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe({ plan: { usage: { meter: "api_calls", pricing: { model: "per_unit", unitAmount: 1 } } } });
    t.at("2026-03-10T00:00:00Z");
    const paused = t.billing.pauseSubscription(subscription.id, {});
    expect(paused).toMatchObject({ status: "paused", pausedAt: utc("2026-03-10T00:00:00Z"), resumesAt: null });
    expect(t.events("subscription.paused").at(-1)?.data).toEqual({ resumesAt: null });
    expect(() => t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 1, idempotencyKey: "p" })).toThrow(StateError);

    t.at("2026-05-20T00:00:00Z"); // two period ends pass while paused
    expect((await t.run()).processed).toBe(0);
    expect(t.store.listInvoicesForCustomer(customer.id)).toHaveLength(1);

    const { subscription: resumed, invoice } = await t.billing.resumeSubscription(subscription.id);
    expect(resumed).toMatchObject({
      status: "active", anchor: t.now(), currentPeriodStart: t.now(), currentPeriodEnd: utc("2026-06-20T00:00:00Z"), pausedAt: null, resumesAt: null, billingCycles: 2,
    });
    expect(invoice).toMatchObject({ status: "paid", total: 1000, periodStart: t.now(), periodEnd: utc("2026-06-20T00:00:00Z") });
    t.at("2026-06-20T00:00:00Z");
    await t.run();
    expect(t.store.listInvoicesForSubscription(subscription.id).map((i) => isoOf(i.periodStart as number).slice(0, 10))).toEqual(["2026-03-01", "2026-05-20", "2026-06-20"]);
    expectBooksBalance(t);
  });

  // Pinned as documented ("a new period starts today and the customer is invoiced for it"), but see Q5 in
  // docs/testing.md: the unpaid-for rest of the period paid before the pause is not credited.
  it("invoices a full new period on resume, even when the paid period had time left (Q5)", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe();
    t.at("2026-03-05T00:00:00Z");
    t.billing.pauseSubscription(subscription.id, {});
    t.at("2026-03-07T00:00:00Z");
    const { invoice } = await t.billing.resumeSubscription(subscription.id);
    expect(invoice?.total).toBe(1000);
    expect(t.store.requireCustomer(customer.id).balance).toBe(0);
    expect(t.gateway.totalCharged(customer.id)).toBe(2000); // March paid twice over for 6 used days
  });
});

describe("pause with a resume date", () => {
  it("resumes in the billing run at that time, invoicing and collecting the new period in the same run", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe();
    t.at("2026-03-10T00:00:00Z");
    t.billing.pauseSubscription(subscription.id, { resumesAt: "2026-04-10T00:00:00Z" });
    expect(t.store.requireSubscription(subscription.id).resumesAt).toBe(utc("2026-04-10T00:00:00Z"));
    t.at(utc("2026-04-10T00:00:00Z") - 1);
    expect((await t.run()).processed).toBe(0);
    t.at("2026-04-10T00:00:00Z");
    const report = await t.run();
    expect(report).toMatchObject({ processed: 1, invoices: 1 });
    expect(report.collected.map((c) => c.outcome)).toEqual(["paid"]);
    expect(t.store.requireSubscription(subscription.id)).toMatchObject({ status: "active", anchor: utc("2026-04-10T00:00:00Z"), currentPeriodEnd: utc("2026-05-10T00:00:00Z") });
    expect(t.eventTypes().slice(-5)).toEqual(["subscription.resumed", "invoice.created", "invoice.finalized", "payment.succeeded", "invoice.paid"]);
    expect(t.gateway.totalCharged(customer.id)).toBe(2000);
    expectBooksBalance(t);
  });

  it("can also be resumed by hand before the date", async () => {
    const t = useBilling({ start: START });
    const { subscription } = await t.subscribe();
    t.billing.pauseSubscription(subscription.id, { resumesAt: "2026-06-01T00:00:00Z" });
    t.at("2026-03-20T00:00:00Z");
    await t.billing.resumeSubscription(subscription.id);
    t.at("2026-06-01T00:00:00Z");
    await t.run();
    expect(t.store.requireSubscription(subscription.id)).toMatchObject({ status: "active", anchor: utc("2026-03-20T00:00:00Z") });
    expect(t.events("subscription.resumed")).toHaveLength(1);
    expectBooksBalance(t);
  });

  it("refuses a resume date that is not in the future", async () => {
    const t = useBilling({ start: START });
    const { subscription } = await t.subscribe();
    expect(() => t.billing.pauseSubscription(subscription.id, { resumesAt: START })).toThrow(ValidationError);
    expect(t.store.requireSubscription(subscription.id).status).toBe("active");
  });
});

describe("pausing a trial", () => {
  it("does not give the remaining trial back: resuming starts a paid period at once", async () => {
    const t = useBilling({ start: START });
    const { subscription } = await t.subscribe({ plan: { trialDays: 14 } });
    t.advanceDays(3);
    t.billing.pauseSubscription(subscription.id, {});
    t.advanceDays(2);
    const { subscription: s, invoice } = await t.billing.resumeSubscription(subscription.id);
    expect(s).toMatchObject({ status: "active", trialEnd: null, currentPeriodStart: t.now(), billingCycles: 1 });
    expect(invoice).toMatchObject({ total: 1000, status: "paid" });
    expectBooksBalance(t);
  });
});

describe("refusals", () => {
  it("refuses to pause twice, to resume what is not paused, and to pause a canceled or unpaid subscription", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe();
    await expect(t.billing.resumeSubscription(subscription.id)).rejects.toThrow(StateError);
    t.billing.pauseSubscription(subscription.id, {});
    expect(() => t.billing.pauseSubscription(subscription.id, {})).toThrow(/already paused/);
    t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false });
    expect(() => t.billing.pauseSubscription(subscription.id, {})).toThrow(StateError);
    await expect(t.billing.resumeSubscription(subscription.id)).rejects.toThrow(StateError);

    const unpaid = await t.subscribe({ customer });
    t.gateway.decline(customer.id, "card_stolen");
    t.at(unpaid.subscription.currentPeriodEnd);
    await t.run();
    expect(t.store.requireSubscription(unpaid.subscription.id).status).toBe("unpaid");
    expect(() => t.billing.pauseSubscription(unpaid.subscription.id, {})).toThrow(StateError);
    expectBooksBalance(t);
  });
});

describe("usage recorded before a pause", () => {
  // BUG-27 (docs/testing.md): resume invoices only the new period (endedPeriod is null), and nothing else ever bills the
  // usage recorded between the start of the period and the pause. It is lost revenue.
  it("BUG-27: is billed, on resume or at the latest at the next renewal", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe({ plan: { usage: { meter: "api_calls", pricing: { model: "per_unit", unitAmount: 10 } } } });
    t.advanceDays(5);
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 100, idempotencyKey: "u1" });
    t.advanceDays(5);
    t.billing.pauseSubscription(subscription.id, {});
    t.advanceDays(5);
    await t.billing.resumeSubscription(subscription.id);
    t.advanceDays(40);
    await t.run();
    const usage = t.store.listInvoicesForCustomer(customer.id).flatMap((i) => i.lines.filter((l) => l.kind === "usage"));
    expect(usage.reduce((s, l) => s + l.amount, 0)).toBe(1000);
  });

  it("is at least never billed twice (today it is not billed at all)", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe({ plan: { usage: { meter: "api_calls", pricing: { model: "per_unit", unitAmount: 10 } } } });
    t.advanceDays(5);
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 100, idempotencyKey: "u1" });
    t.billing.pauseSubscription(subscription.id, {});
    t.advance(DAY);
    await t.billing.resumeSubscription(subscription.id);
    t.advanceDays(70);
    await t.run();
    const usage = t.store.listInvoicesForCustomer(customer.id).flatMap((i) => i.lines.filter((l) => l.kind === "usage"));
    expect(usage.reduce((s, l) => s + l.amount, 0)).toBeLessThanOrEqual(1000);
    expectBooksBalance(t);
  });
});
