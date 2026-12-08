/**
 * Billing.runDue: renewals, usage billing, collection, retries and dunning (docs/architecture.md "Charging a customer"
 * and "Dunning"; engine.runDue: "Safe to run as often as you like").
 */
import { describe, expect, it } from "vitest";
import type { Invoice } from "../../src/core/invoice.js";
import { StateError } from "../../src/util/errors.js";
import { ControlledGateway, DAY, STALE_PAYMENT_REASON, expectBooksBalance, isoOf, useBilling, utc } from "../helpers/index.js";

const START = "2026-03-01T00:00:00Z";
const day = (t: number) => isoOf(t).slice(0, 10);

describe("renewals", () => {
  it("renews at the period end: new period, new invoice with the next number, charged in the same run", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe({ plan: { pricing: { model: "flat", amount: 2500 } } });
    t.at("2026-04-01T00:00:00Z");
    const report = await t.run();
    expect(report).toMatchObject({ processed: 1, invoices: 1, errors: [] });
    expect(report.collected.map((c) => [c.outcome, c.invoice.number])).toEqual([["paid", "INV-2026-000002"]]);
    expect(t.store.requireSubscription(subscription.id)).toMatchObject({ currentPeriodStart: utc("2026-04-01T00:00:00Z"), currentPeriodEnd: utc("2026-05-01T00:00:00Z"), billingCycles: 2 });
    expect(t.gateway.totalCharged(customer.id)).toBe(5000);
    expect(t.eventTypes().slice(-5)).toEqual(["subscription.renewed", "invoice.created", "invoice.finalized", "payment.succeeded", "invoice.paid"]);
    expectBooksBalance(t);
  });

  it("does nothing the second time it runs at the same instant", async () => {
    const t = useBilling({ start: START });
    await t.subscribe();
    t.at("2026-04-01T00:00:00Z");
    await t.run();
    const events = t.store.lastEventSeq();
    expect(await t.run()).toEqual({ processed: 0, invoices: 0, collected: [], errors: [] });
    expect(t.store.lastEventSeq()).toBe(events);
  });

  it("catches up every missed period in one run, each invoiced and charged once", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe();
    t.at("2026-06-15T00:00:00Z");
    const report = await t.run();
    expect(report).toMatchObject({ processed: 3, invoices: 3 });
    expect(t.store.listInvoicesForSubscription(subscription.id).map((i) => day(i.periodStart as number)).sort()).toEqual(["2026-03-01", "2026-04-01", "2026-05-01", "2026-06-01"]);
    expect(t.gateway.totalCharged(customer.id)).toBe(4000);
    expectBooksBalance(t);
  });

  it("keeps going when one subscription fails, and reports it", async () => {
    const t = useBilling({ start: START });
    const good = await t.subscribe();
    const bad = await t.subscribe();
    t.store.putSubscription({ ...bad.subscription, planId: "plan_deleted" });
    t.at("2026-04-01T00:00:00Z");
    const report = await t.run({ allowErrors: true });
    expect(report.errors).toEqual([{ subscriptionId: bad.subscription.id, message: "plan plan_deleted does not exist" }]);
    expect(report.invoices).toBe(1);
    expect(t.store.listInvoicesForSubscription(good.subscription.id)).toHaveLength(2);
  });

  it("bills the usage of the period that ended on the renewal invoice, after the recurring line", async () => {
    const t = useBilling({ start: START });
    const { subscription } = await t.subscribe({ plan: { usage: { meter: "api_calls", pricing: { model: "per_unit", unitAmount: 5 } } } });
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 30, idempotencyKey: "a" });
    t.at("2026-04-01T00:00:00Z");
    await t.run();
    const inv = t.store.listInvoicesForSubscription(subscription.id)[1];
    expect(inv?.lines.map((l) => [l.kind, l.amount, day(l.periodStart as number), day(l.periodEnd as number)])).toEqual([
      ["subscription", 1000, "2026-04-01", "2026-05-01"], ["usage", 150, "2026-03-01", "2026-04-01"],
    ]);
    expectBooksBalance(t);
  });
});

describe("collection", () => {
  it("charges each invoice with the key <invoice>:<attempt>", async () => {
    const t = useBilling({ start: START });
    const { customer, invoice } = await t.subscribe();
    t.gateway.failNext(customer.id, "insufficient_funds");
    t.at("2026-04-01T00:00:00Z");
    await t.run();
    const renewal = t.store.listInvoicesForCustomer(customer.id)[1];
    t.advanceDays(1);
    await t.run();
    expect(t.gateway.charges.map((c) => c.idempotencyKey)).toEqual([`${invoice?.id}:1`, `${renewal?.id}:1`, `${renewal?.id}:2`]);
    expectBooksBalance(t);
  });

  it("leaves an invoice untouched when the gateway does not answer, and charges it once on the next run", async () => {
    const t = useBilling({ start: START });
    const { customer } = await t.subscribe();
    t.gateway.throwNext(customer.id);
    t.at("2026-04-01T00:00:00Z");
    const report = await t.run();
    expect(report.collected.map((c) => c.outcome)).toEqual(["error"]);
    const renewal = t.store.listInvoicesForCustomer(customer.id)[1];
    expect(renewal).toMatchObject({ status: "open", attemptCount: 0 });
    expect(t.store.requireSubscription(renewal?.subscriptionId as string).status).toBe("active");
    expect((await t.run()).collected.map((c) => c.outcome)).toEqual(["paid"]);
    expect(t.gateway.totalCharged(customer.id)).toBe(2000);
    expectBooksBalance(t);
  });

  it("never charges twice when the process died after the gateway answered (the retry reuses the key)", async () => {
    const t = useBilling({ start: START });
    const { customer } = await t.subscribe();
    t.gateway.throwNext(customer.id); // keep the renewal invoice open and unattempted
    t.at("2026-04-01T00:00:00Z");
    await t.run();
    const renewal = t.store.listInvoicesForCustomer(customer.id)[1];
    // The "crashed" attempt: the gateway charged, but nothing was recorded.
    await t.gateway.charge({ customerId: customer.id, amount: 1000, currency: "USD", description: "crashed", idempotencyKey: `${renewal?.id}:1` });
    await t.run();
    expect(t.gateway.charges).toHaveLength(2); // the first invoice and this one: no second charge
    expect(t.store.requireInvoice(renewal?.id as string).status).toBe("paid");
    expectBooksBalance(t);
  });

  it("puts money taken for an invoice voided during the charge on the customer's balance", async () => {
    const gateway = new ControlledGateway();
    const t = useBilling({ start: START, gateway });
    const { customer } = await t.subscribe();
    t.at("2026-04-01T00:00:00Z");
    const held = gateway.holdNextCharge();
    const running = t.billing.runDue();
    const req = await held.reached;
    const invoiceId = req.idempotencyKey.split(":")[0] as string;
    t.billing.voidInvoice(invoiceId); // an operator voids it while the charge is in flight
    held.release();
    const report = await running;
    expect(report.collected.map((c) => [c.outcome, c.message])).toEqual([["skipped", "the invoice changed during the charge"]]);
    expect(t.store.requireInvoice(invoiceId)).toMatchObject({ status: "void", amountPaid: 0 });
    expect(t.store.requireCustomer(customer.id).balance).toBe(1000);
    expect(t.store.listBalanceEntries(customer.id).at(-1)).toMatchObject({ amount: 1000, reason: STALE_PAYMENT_REASON });
    expect(t.events("payment.succeeded").at(-1)?.data).toMatchObject({ invoiceId, amount: 1000, creditedToBalance: true });
    expectBooksBalance(t);
  });
});

describe("dunning with the default policy (retries after 1, 3, 5 and 7 days, then unpaid)", () => {
  it("retries on schedule, keeps the subscription past due and unrenewed, then gives up and marks it unpaid", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe();
    t.gateway.decline(customer.id, "insufficient_funds");
    const failedAt = utc("2026-04-01T00:00:00Z");
    t.at(failedAt);
    const steps: Array<[string, string, number | null]> = [];
    const snap = async () => {
      const report = await t.run();
      const inv = t.store.listInvoicesForCustomer(customer.id)[1];
      steps.push([report.collected.map((c) => c.outcome).join(","), t.store.requireSubscription(subscription.id).status, inv?.nextAttemptAt ?? null]);
    };
    await snap();
    for (const wait of [1, 3, 5, 7]) {
      t.advance(wait * DAY - 1);
      await snap(); // one millisecond early: nothing happens
      t.advance(1);
      await snap();
    }
    expect(steps).toEqual([
      ["retry_scheduled", "past_due", failedAt + 1 * DAY],
      ["", "past_due", failedAt + 1 * DAY], ["retry_scheduled", "past_due", failedAt + 4 * DAY],
      ["", "past_due", failedAt + 4 * DAY], ["retry_scheduled", "past_due", failedAt + 9 * DAY],
      ["", "past_due", failedAt + 9 * DAY], ["retry_scheduled", "past_due", failedAt + 16 * DAY],
      ["", "past_due", failedAt + 16 * DAY], ["gave_up", "unpaid", null],
    ]);
    expect(t.store.listInvoicesForCustomer(customer.id)[1]).toMatchObject({ status: "uncollectible", attemptCount: 5, lastError: "the payment was declined (insufficient_funds)" });
    expect(t.events("invoice.payment_failed").map((e) => [e.data["attempt"], e.data["nextAttemptAt"]])).toEqual([
      [1, failedAt + DAY], [2, failedAt + 4 * DAY], [3, failedAt + 9 * DAY], [4, failedAt + 16 * DAY], [5, null],
    ]);
    expect(t.eventTypes().slice(-4)).toEqual(["payment.failed", "invoice.payment_failed", "invoice.uncollectible", "subscription.unpaid"]);
    t.at("2026-06-01T00:00:00Z");
    expect((await t.run()).invoices).toBe(0); // an unpaid subscription is not renewed
    expectBooksBalance(t);
  });

  it.each([
    ["cancel", "canceled"],
    ["pause", "paused"],
    ["mark_unpaid", "unpaid"],
  ] as const)("applies the final action %s after the last retry", async (finalAction, status) => {
    const t = useBilling({ start: START });
    t.billing.setDunningPolicy({ retryDays: [2], finalAction });
    const { subscription, customer } = await t.subscribe();
    t.gateway.decline(customer.id);
    t.at("2026-04-01T00:00:00Z");
    await t.run();
    t.advanceDays(2);
    await t.run();
    const s = t.store.requireSubscription(subscription.id);
    expect(s.status).toBe(status);
    if (status === "canceled") expect(s).toMatchObject({ endedAt: t.now(), cancelReason: "payment failed" });
    if (status === "paused") expect(s).toMatchObject({ pausedAt: t.now(), resumesAt: null });
    expect(t.events(`subscription.${status === "unpaid" ? "unpaid" : status}` as "subscription.unpaid").at(-1)?.subject).toBe(subscription.id);
    expectBooksBalance(t);
  });

  it("gives up at once on a hard decline", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe();
    t.gateway.decline(customer.id, "card_stolen");
    t.at("2026-04-01T00:00:00Z");
    const report = await t.run();
    expect(report.collected.map((c) => [c.outcome, c.message])).toEqual([["gave_up", "the payment method was rejected permanently"]]);
    expect(t.store.requireSubscription(subscription.id).status).toBe("unpaid");
    expect(t.store.listInvoicesForCustomer(customer.id)[1]).toMatchObject({ status: "uncollectible", attemptCount: 1 });
    expectBooksBalance(t);
  });

  it("recovers when a retry succeeds: invoice paid, subscription active again, missed renewals caught up", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe();
    t.gateway.failNext(customer.id, "insufficient_funds", "insufficient_funds");
    t.at("2026-04-01T00:00:00Z");
    await t.run(); // attempt 1 fails
    t.advanceDays(1);
    await t.run(); // attempt 2 fails
    t.at("2026-05-05T00:00:00Z"); // attempt 3 is due on 5 April; the May renewal waited while past due
    const report = await t.run();
    expect(report.collected.map((c) => c.outcome)).toEqual(["paid"]);
    expect(t.events("subscription.reactivated")).toHaveLength(1);
    expect(t.store.requireSubscription(subscription.id).status).toBe("active");
    const next = await t.run();
    expect(next.invoices).toBe(1); // the May period, now that the subscription is active again
    expect(t.store.listInvoicesForSubscription(subscription.id).map((i) => i.status)).toEqual(["paid", "paid", "paid"]);
    expectBooksBalance(t);
  });

  it("reactivates a past-due subscription only once none of its invoices is open any more", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe({ plan: { pricing: { model: "per_unit", unitAmount: 1000 } } });
    t.gateway.decline(customer.id, "insufficient_funds");
    t.at("2026-04-01T00:00:00Z");
    await t.run(); // the renewal fails: past due, invoice A open
    t.advance(3_600_000);
    const { invoice: proration } = await t.billing.changeSubscription(subscription.id, { quantity: 2 }); // invoice B, open
    const renewal = t.store.listInvoicesForCustomer(customer.id).find((i) => i.status === "open" && i.id !== proration?.id);
    t.gateway.accept(customer.id);
    await t.billing.collectInvoice(proration?.id as string);
    expect(t.store.requireInvoice(proration?.id as string).status).toBe("paid");
    expect(t.store.requireSubscription(subscription.id).status).toBe("past_due"); // A is still open
    await t.billing.collectInvoice(renewal?.id as string);
    expect(t.store.requireSubscription(subscription.id).status).toBe("active");
    expect(t.events("subscription.reactivated")).toHaveLength(1);
    expectBooksBalance(t);
  });

  it("brings an unpaid subscription back when the customer pays the last invoice by hand", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe();
    t.gateway.decline(customer.id, "card_stolen");
    t.at("2026-04-01T00:00:00Z");
    await t.run();
    const inv = t.store.listInvoicesForCustomer(customer.id)[1];
    const paid = t.billing.payManually(inv?.id as string, "bank transfer 42");
    expect(paid).toMatchObject({ status: "paid", amountPaid: 1000 });
    // Found by reference: the failed charge and the manual payment share a timestamp, so list order is not defined.
    expect(t.store.listPaymentsForInvoice(inv?.id as string).find((p) => p.gatewayRef.startsWith("manual:"))).toMatchObject({ status: "succeeded", amount: 1000, gatewayRef: "manual:bank transfer 42" });
    expect(t.store.requireSubscription(subscription.id).status).toBe("active");
    expectBooksBalance(t);
  });

  // Q6 (docs/testing.md): pinned as the code behaves today, pending a decision. Once the last invoice is paid, the
  // next run bills every period the subscription spent "unpaid", although an unpaid subscription has no access.
  it("bills the months an unpaid subscription had no access once it is paid again (Q6, current behaviour)", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe();
    t.gateway.decline(customer.id, "card_stolen");
    t.at("2026-04-01T00:00:00Z");
    await t.run();
    t.at("2026-07-15T00:00:00Z");
    await t.run();
    t.billing.payManually(t.store.listInvoicesForCustomer(customer.id)[1]?.id as string, "bank");
    t.gateway.accept(customer.id);
    await t.run();
    expect(t.store.listInvoicesForSubscription(subscription.id).map((i) => day(i.periodStart as number)).sort()).toEqual(["2026-03-01", "2026-04-01", "2026-05-01", "2026-06-01", "2026-07-01"]);
    expectBooksBalance(t);
  });

  it("stops retrying an invoice that is voided, and returns the credit it had used", async () => {
    const t = useBilling({ start: START });
    const { customer } = await t.subscribe();
    t.billing.adjustBalance(customer.id, 300, "goodwill");
    t.gateway.decline(customer.id);
    t.at("2026-04-01T00:00:00Z");
    await t.run();
    const inv = t.store.listInvoicesForCustomer(customer.id)[1];
    expect(inv).toMatchObject({ creditApplied: 300, amountDue: 700, status: "open" });
    expect(t.store.requireCustomer(customer.id).balance).toBe(0);
    t.billing.voidInvoice(inv?.id as string);
    expect(t.store.requireCustomer(customer.id).balance).toBe(300);
    t.advanceDays(30);
    expect((await t.run()).collected).toEqual([]);
    expectBooksBalance(t);
  });
});

describe("previewNextInvoice", () => {
  const comparable = (i: { subtotal: number; discountTotal: number; taxExclusive: number; total: number; creditApplied: number; amountDue: number; periodStart: number | null; periodEnd: number | null; lines: readonly { kind: string; description: string; amount: number; discountAmount: number; taxAmount: number }[] }) => ({
    subtotal: i.subtotal, discountTotal: i.discountTotal, taxExclusive: i.taxExclusive, total: i.total, creditApplied: i.creditApplied, amountDue: i.amountDue,
    periodStart: i.periodStart, periodEnd: i.periodEnd, lines: i.lines.map((l) => [l.kind, l.description, l.amount, l.discountAmount, l.taxAmount]),
  });

  it("equals the real renewal invoice: usage, coupon, VAT and account credit, on a 31st anchor, three months running", async () => {
    const t = useBilling({ start: "2026-01-31T10:00:00Z" });
    t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
    t.billing.createCoupon({ code: "F10", kind: "percent", percentOff: "10", duration: "forever" });
    const plan = t.plan({ currency: "EUR", pricing: { model: "per_unit", unitAmount: 1500 }, usage: { meter: "api", includedUnits: 10, pricing: { model: "tiered_graduated", tiers: [{ upTo: 100, unitAmount: 5 }, { unitAmount: 2 }] } } });
    const { subscription, customer } = await t.subscribe({ plan, customer: { country: "DE" }, body: { quantity: 3, couponCode: "F10" } });
    t.billing.adjustBalance(customer.id, 700, "goodwill");
    for (let m = 0; m < 3; m++) {
      t.advanceDays(3);
      t.billing.recordUsage(subscription.id, { meter: "api", quantity: 250, idempotencyKey: `m${m}` });
      t.at(t.store.requireSubscription(subscription.id).currentPeriodEnd);
      const preview = t.billing.previewNextInvoice(subscription.id);
      await t.run();
      expect(comparable(t.store.listInvoicesForSubscription(subscription.id).at(-1) as Invoice)).toEqual(comparable(preview));
    }
    expectBooksBalance(t);
  });

  it("equals the first invoice after a trial", async () => {
    const t = useBilling({ start: START });
    const { subscription } = await t.subscribe({ plan: { trialDays: 14, pricing: { model: "flat", amount: 2500 } } });
    t.at(subscription.trialEnd as number);
    const preview = t.billing.previewNextInvoice(subscription.id);
    await t.run();
    expect(comparable(t.store.listInvoicesForSubscription(subscription.id)[0] as Invoice)).toEqual(comparable(preview));
  });

  it("stores nothing: no invoice, no number, no event, no credit used", async () => {
    const t = useBilling({ start: START });
    const { subscription, customer } = await t.subscribe();
    t.billing.adjustBalance(customer.id, 300, "goodwill");
    const events = t.store.lastEventSeq();
    const preview = t.billing.previewNextInvoice(subscription.id);
    expect(preview).toMatchObject({ id: "preview", number: null, creditApplied: 300 });
    expect(t.store.lastEventSeq()).toBe(events);
    expect(t.store.listInvoicesForCustomer(customer.id)).toHaveLength(1);
    expect(t.store.requireCustomer(customer.id).balance).toBe(300);
    t.at(subscription.currentPeriodEnd);
    await t.run();
    expect(t.store.listInvoicesForCustomer(customer.id)[1]?.number).toBe("INV-2026-000002");
  });

  it("refuses a canceled subscription", async () => {
    const t = useBilling({ start: START });
    const { subscription } = await t.subscribe();
    t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false });
    expect(() => t.billing.previewNextInvoice(subscription.id)).toThrow(/no next invoice/);
  });

  // BUG-28 (docs/testing.md): for a subscription scheduled to cancel, the preview still shows a full subscription charge
  // for an empty period, though no such invoice will ever be issued (only the final usage, if any).
  it("BUG-28: does not show a subscription charge for a subscription that ends at the period end", async () => {
    const t = useBilling({ start: START });
    const { subscription } = await t.subscribe();
    t.billing.cancelSubscription(subscription.id, {});
    let preview: Invoice | null = null;
    try {
      preview = t.billing.previewNextInvoice(subscription.id);
    } catch (e) {
      expect(e).toBeInstanceOf(StateError); // refusing to preview would be a fix too (since the fix: no usage, so a 409)
      return;
    }
    expect(preview?.lines.filter((l) => l.kind === "subscription")).toEqual([]);
  });
});
