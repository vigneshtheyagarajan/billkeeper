/**
 * Billing.cancelSubscription and undoCancel (README: "cancel at period end or immediately (with optional credit)").
 * Usage is billed in arrears, so a cancellation always settles the usage of the last, shortened period.
 */
import { describe, expect, it } from "vitest";
import { StateError, ValidationError } from "../../src/util/errors.js";
import { DAY, expectBooksBalance, useBilling, utc } from "../helpers/index.js";

const START = "2026-03-01T00:00:00Z";
const HALF_WAY = "2026-03-16T12:00:00Z";
const PERIOD_END = utc("2026-04-01T00:00:00Z");
const usagePlan = { pricing: { model: "flat", amount: 1000 }, usage: { meter: "api_calls", includedUnits: 10, pricing: { model: "per_unit", unitAmount: 2 } } };

describe("cancel at period end", () => {
  it("keeps the subscription active until the period ends, then ends it exactly there with a final usage invoice", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe({ plan: usagePlan });
    t.advanceDays(5);
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 110, idempotencyKey: "u1" });
    const out = t.billing.cancelSubscription(subscription.id, { reason: "too expensive" });
    expect(out).toMatchObject({ invoice: null, credited: 0 });
    expect(out.subscription).toMatchObject({ status: "active", cancelAtPeriodEnd: true, canceledAt: t.now(), cancelReason: "too expensive", endedAt: null });
    expect(t.events("subscription.cancel_scheduled").at(-1)?.data).toEqual({ at: PERIOD_END });

    t.at(PERIOD_END - 1);
    expect((await t.run()).processed).toBe(0);
    t.at(PERIOD_END);
    const report = await t.run();
    expect(report).toMatchObject({ processed: 1, invoices: 1 });
    expect(t.store.requireSubscription(subscription.id)).toMatchObject({ status: "canceled", endedAt: PERIOD_END, canceledAt: utc("2026-03-06T00:00:00Z") });
    const final = t.store.listInvoicesForCustomer(customer.id).at(-1);
    // 110 used, 10 included: 100 x 0.02 = 2.00, for the period that just ended, collected in the same run.
    expect(final).toMatchObject({ periodStart: null, total: 200, status: "paid" });
    expect(final?.lines).toEqual([expect.objectContaining({ kind: "usage", quantity: 100, amount: 200, periodStart: utc(START), periodEnd: PERIOD_END })]);
    expect(t.events("subscription.canceled").at(-1)?.data).toEqual({ reason: "scheduled" });

    t.advanceDays(60);
    expect((await t.run()).invoices).toBe(0); // nothing more, ever
    expectBooksBalance(t);
  });

  it("ends without any invoice when there is no usage to bill", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe();
    t.billing.cancelSubscription(subscription.id, {});
    t.at(PERIOD_END);
    await t.run();
    expect(t.store.requireSubscription(subscription.id).status).toBe("canceled");
    expect(t.store.listInvoicesForCustomer(customer.id)).toHaveLength(1);
    expectBooksBalance(t);
  });

  it("can be undone before the period ends, and the subscription renews normally", async () => {
    const t = useBilling({ start: START });
    const { subscription } = await t.subscribe();
    t.billing.cancelSubscription(subscription.id, {});
    const undone = t.billing.undoCancel(subscription.id);
    expect(undone).toMatchObject({ cancelAtPeriodEnd: false, canceledAt: null, cancelReason: null });
    expect(t.billing.undoCancel(subscription.id)).toEqual(undone); // a second undo changes nothing
    t.at(PERIOD_END);
    await t.run();
    expect(t.store.requireSubscription(subscription.id).status).toBe("active");
    expect(t.store.listInvoicesForSubscription(subscription.id)).toHaveLength(2);
    expect(t.eventTypes().filter((e) => e.startsWith("subscription.cancel"))).toEqual(["subscription.cancel_scheduled", "subscription.cancel_unscheduled"]);
    expectBooksBalance(t);
  });

  it("is idempotent: asking twice keeps the first request's time and reason", async () => {
    const t = useBilling({ start: START });
    const { subscription } = await t.subscribe();
    t.billing.cancelSubscription(subscription.id, { reason: "first" });
    t.advanceDays(1);
    const again = t.billing.cancelSubscription(subscription.id, { reason: "second" });
    expect(again.subscription).toMatchObject({ cancelReason: "first", canceledAt: utc(START) });
    expect(t.events("subscription.cancel_scheduled")).toHaveLength(1);
  });

  it("ends a trial at its end without ever invoicing", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe({ plan: { ...usagePlan, trialDays: 14 } });
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 500, idempotencyKey: "trial-use" });
    t.billing.cancelSubscription(subscription.id, {});
    expect(t.events("subscription.cancel_scheduled").at(-1)?.data).toEqual({ at: subscription.trialEnd });
    t.advanceDays(14);
    await t.run();
    expect(t.store.requireSubscription(subscription.id)).toMatchObject({ status: "canceled", endedAt: subscription.trialEnd });
    expect(t.store.listInvoicesForCustomer(customer.id)).toEqual([]);
    expectBooksBalance(t);
  });
});

describe("cancel now", () => {
  it("ends now, invoices the usage so far, and collects it on the next run", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe({ plan: usagePlan });
    t.advanceDays(3);
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 60, idempotencyKey: "u1" });
    t.at(HALF_WAY);
    const out = t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false, reason: "closing down" });
    expect(out.subscription).toMatchObject({ status: "canceled", endedAt: utc(HALF_WAY), canceledAt: utc(HALF_WAY), cancelReason: "closing down", cancelAtPeriodEnd: false });
    expect(out.credited).toBe(0);
    expect(out.invoice).toMatchObject({ status: "open", total: 100, periodStart: null }); // 50 billable x 0.02
    expect(out.invoice?.lines).toEqual([expect.objectContaining({ kind: "usage", quantity: 50, amount: 100, periodStart: utc(START), periodEnd: utc(HALF_WAY) })]);
    expect(t.events("subscription.canceled").at(-1)?.data).toEqual({ reason: "closing down", credited: 0 });
    await t.run();
    expect(t.store.requireInvoice(out.invoice?.id as string).status).toBe("paid");
    expect(() => t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 1, idempotencyKey: "after" })).toThrow(StateError);
    t.advanceDays(60);
    expect((await t.run()).invoices).toBe(0);
    expect(t.gateway.totalCharged(customer.id)).toBe(1000 + 100);
    expectBooksBalance(t);
  });

  it("credits the unused part of what was paid when asked to: half a month of 10.00 is 5.00", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe();
    t.at(HALF_WAY);
    const out = t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false, creditUnused: true });
    expect(out.credited).toBe(500);
    expect(t.store.requireCustomer(customer.id).balance).toBe(500);
    expect(t.store.listBalanceEntries(customer.id)).toEqual([expect.objectContaining({ amount: 500, reason: "unused time after cancellation", ref: subscription.id })]);
    expect(t.events("subscription.canceled").at(-1)?.data).toEqual({ reason: null, credited: 500 });
    expectBooksBalance(t);
  });

  it("credits the discounted price the customer actually paid", async () => {
    const t = useBilling({ start: START });
    t.billing.createCoupon({ code: "ALWAYS20", kind: "percent", percentOff: "20", duration: "forever" });
    const { subscription } = await t.subscribe({ body: { couponCode: "ALWAYS20" } });
    t.at(HALF_WAY);
    expect(t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false, creditUnused: true }).credited).toBe(400);
    expect(t.store.getRedemption(subscription.id)).toBeUndefined();
    expectBooksBalance(t);
  });

  // BUG-29 (docs/testing.md): the credit is computed from the subscription lines after discount but before tax. A VAT
  // customer paid 119.00 for the month; half of it unused is 59.50, but only 50.00 comes back, and the 9.50 of VAT they
  // paid for time they will not get is kept. (A plan change gets this right: its credit line is taxed.)
  it("BUG-29: credits the VAT paid on the unused time as well: 59.50 of 119.00", async () => {
    const t = useBilling({ start: START });
    t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
    const { subscription, invoice } = await t.subscribe({ customer: { country: "DE" }, plan: { currency: "EUR", pricing: { model: "flat", amount: 10_000 } } });
    expect(invoice?.amountPaid).toBe(11_900);
    t.at(HALF_WAY);
    expect(t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false, creditUnused: true }).credited).toBe(5950);
  });

  // BUG-26 (docs/testing.md): paidForPeriod counts the period's invoice unless it is void or uncollectible, so an open,
  // unpaid invoice earns a credit for money that was never received.
  it("BUG-26: gives no credit for unused time of a period that was never paid", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe();
    t.gateway.decline(customer.id);
    t.at(PERIOD_END);
    await t.run();
    expect(t.store.requireSubscription(subscription.id).status).toBe("past_due");
    t.at("2026-04-16T00:00:00Z");
    const out = t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false, creditUnused: true });
    expect(out.credited).toBe(0);
  });

  // BUG-30 (docs/testing.md): recordUsage accepts timestamps up to five minutes ahead and only checks the status, but
  // the final usage window is [period start, cancel time). Usage stamped at or after that instant is accepted and then
  // never billed. The same happens at the end of a period that is scheduled to cancel.
  it("BUG-30: bills (or refuses) usage stamped at the instant of an immediate cancellation", async () => {
    const t = useBilling({ start: START });
    const { subscription } = await t.subscribe({ plan: usagePlan });
    t.at(HALF_WAY);
    let accepted = true;
    try {
      t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 110, idempotencyKey: "now", timestamp: utc(HALF_WAY) + 60_000 });
    } catch {
      accepted = false; // refusing it is a fix too
    }
    const out = t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false });
    const billed = out.invoice?.lines.find((l) => l.kind === "usage")?.quantity ?? 0;
    expect(accepted ? billed : 100).toBe(100);
  });

  it("BUG-30: bills (or refuses) usage stamped at the end of a period that is scheduled to cancel", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe({ plan: usagePlan });
    t.billing.cancelSubscription(subscription.id, {});
    t.at(PERIOD_END + 30_000); // the client reports usage before the billing run has ended the subscription
    const accepted = (() => {
      try {
        t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 110, idempotencyKey: "late" });
        return true;
      } catch {
        return false;
      }
    })();
    await t.run();
    const billed = t.store.listInvoicesForCustomer(customer.id).flatMap((i) => i.lines).filter((l) => l.kind === "usage").reduce((s, l) => s + l.quantity, 0);
    expect(accepted ? billed : 100).toBe(100);
  });

  it.each(["trialing", "paused"] as const)("invoices nothing and credits nothing for a %s subscription", async (status) => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe({ plan: { ...usagePlan, trialDays: status === "trialing" ? 14 : 0 } });
    t.advanceDays(2);
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 500, idempotencyKey: "u" });
    if (status === "paused") t.billing.pauseSubscription(subscription.id, {});
    t.advanceDays(2);
    const out = t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false, creditUnused: true });
    expect(out).toMatchObject({ invoice: null, credited: 0 });
    expect(t.store.requireCustomer(customer.id).balance).toBe(0);
    expectBooksBalance(t);
  });

  it("refuses to cancel twice, and refuses creditUnused at period end", async () => {
    const t = useBilling({ start: START });
    const { subscription } = await t.subscribe();
    expect(() => t.billing.cancelSubscription(subscription.id, { creditUnused: true })).toThrow(ValidationError);
    t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false });
    expect(() => t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false })).toThrow(StateError);
    expect(() => t.billing.cancelSubscription(subscription.id, {})).toThrow(StateError);
    expect(() => t.billing.undoCancel(subscription.id)).toThrow(StateError);
  });

  it("lets the customer be deleted once nothing is live or open", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe({ plan: usagePlan });
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 100, idempotencyKey: "u" });
    expect(() => t.billing.deleteCustomer(customer.id)).toThrow(StateError);
    t.advance(DAY);
    t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false });
    expect(() => t.billing.deleteCustomer(customer.id)).toThrow(/open invoices/);
    await t.run();
    expect(t.billing.deleteCustomer(customer.id).deletedAt).toBe(t.now());
    expectBooksBalance(t);
  });
});
