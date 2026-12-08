/**
 * Events and webhook deliveries written by each engine action (docs/architecture.md "Events and webhooks": every change
 * writes an event in the same transaction; active webhooks that match an event pattern get a delivery row in the same
 * transaction). For every action this checks the kinds, their order, their payload fields, and the deliveries queued.
 */
import { describe, expect, it } from "vitest";
import type { DomainEvent } from "../../src/core/events.js";
import { matchesPattern } from "../../src/core/events.js";
import type { Webhook } from "../../src/core/webhooks.js";
import { DAY, type TestBilling, useBilling, utc, webhookFixture } from "../helpers/index.js";

const START = "2026-03-01T00:00:00Z";

/** Four endpoints: everything, the invoice family, one exact type, and an inactive one that must get nothing. */
function withHooks(t: TestBilling): Webhook[] {
  const hooks = [
    webhookFixture({ id: "whk_all", events: ["*"] }),
    webhookFixture({ id: "whk_invoices", events: ["invoice.*"] }),
    webhookFixture({ id: "whk_cancel", events: ["subscription.canceled"] }),
    webhookFixture({ id: "whk_off", events: ["*"], active: false }),
  ];
  t.store.tx(() => hooks.forEach((h) => t.store.putWebhook(h)));
  return hooks;
}

/** Runs `action` and returns the events it wrote, after checking the deliveries queued for them. */
async function observe(t: TestBilling, hooks: Webhook[], action: () => unknown): Promise<Array<{ type: string; subject: string; customerId: string | null; data: Record<string, unknown> }>> {
  const before = t.store.lastEventSeq();
  await action();
  const events: DomainEvent[] = t.store.listEvents(before, 10_000);
  const seqs = events.map((e) => e.seq);
  expect(seqs, "event numbers strictly increase").toEqual([...seqs].sort((a, b) => a - b));
  for (const e of events) expect(e.createdAt).toBe(t.now());
  for (const h of hooks) {
    const got = t.store.listDeliveries(h.id, 100_000).filter((d) => d.eventSeq > before).sort((a, b) => a.eventSeq - b.eventSeq);
    const want = h.active ? events.filter((e) => h.events.some((p) => matchesPattern(e.type, p))) : [];
    expect(got.map((d) => d.eventSeq), `deliveries for ${h.id}`).toEqual(want.map((e) => e.seq));
    for (const d of got) expect(d).toMatchObject({ status: "pending", attempts: 0, nextAttemptAt: t.now(), lastError: null, deliveredAt: null });
  }
  return events.map((e) => ({ type: e.type, subject: e.subject, customerId: e.customerId, data: e.data }));
}

describe("events and deliveries per action", () => {
  it("customers, plans, coupons and tax rates", async () => {
    const t = useBilling({ start: START });
    const hooks = withHooks(t);
    let cusId = "";
    expect(await observe(t, hooks, () => (cusId = t.customer({ email: "anna@example.test" }).id))).toEqual([
      { type: "customer.created", subject: cusId, customerId: cusId, data: { email: "anna@example.test" } },
    ]);
    expect(await observe(t, hooks, () => t.billing.updateCustomer(cusId, { name: "Anna B.", country: "DE" }))).toEqual([
      { type: "customer.updated", subject: cusId, customerId: cusId, data: { fields: ["name", "country"] } },
    ]);
    let planId = "";
    expect(await observe(t, hooks, () => (planId = t.plan({ name: "Pro" }).id))).toEqual([{ type: "plan.created", subject: planId, customerId: null, data: { name: "Pro" } }]);
    expect(await observe(t, hooks, () => t.billing.updatePlan(planId, { active: false }))).toEqual([{ type: "plan.updated", subject: planId, customerId: null, data: { fields: ["active"] } }]);
    let couponId = "";
    expect(await observe(t, hooks, () => (couponId = t.billing.createCoupon({ code: "save10", kind: "percent", percentOff: "10", duration: "once" }).id))).toEqual([
      { type: "coupon.created", subject: couponId, customerId: null, data: { code: "SAVE10" } },
    ]);
    expect(await observe(t, hooks, () => t.billing.deactivateCoupon(couponId))).toEqual([{ type: "coupon.deactivated", subject: couponId, customerId: null, data: {} }]);
    let rateId = "";
    expect(await observe(t, hooks, () => (rateId = t.billing.createTaxRate({ name: "VAT", country: "de", percent: "19" }).id))).toEqual([
      { type: "tax_rate.created", subject: rateId, customerId: null, data: { name: "VAT", country: "DE" } },
    ]);
    expect(await observe(t, hooks, () => t.billing.deleteCustomer(cusId))).toEqual([{ type: "customer.deleted", subject: cusId, customerId: cusId, data: {} }]);
  });

  it("a paid start with a coupon, then a renewal", async () => {
    const t = useBilling({ start: START });
    const hooks = withHooks(t);
    const coupon = t.billing.createCoupon({ code: "SAVE10", kind: "percent", percentOff: "10", duration: "forever" });
    const customer = t.customer();
    const plan = t.plan({ pricing: { model: "flat", amount: 2000 } });
    let subId = "";
    const created = await observe(t, hooks, async () => (subId = (await t.billing.createSubscription({ customerId: customer.id, planId: plan.id, quantity: 2, couponCode: "SAVE10" })).subscription.id));
    const [inv] = t.store.listInvoicesForSubscription(subId);
    const [pay] = t.store.listPaymentsForInvoice(inv?.id as string);
    expect(created).toEqual([
      { type: "subscription.coupon_applied", subject: subId, customerId: customer.id, data: { couponId: coupon.id, code: "SAVE10" } },
      { type: "subscription.created", subject: subId, customerId: customer.id, data: { planId: plan.id, quantity: 2, status: "active" } },
      { type: "invoice.created", subject: inv?.id, customerId: customer.id, data: { number: "INV-2026-000001", total: 1800, currency: "USD" } },
      { type: "invoice.finalized", subject: inv?.id, customerId: customer.id, data: { number: "INV-2026-000001", amountDue: 1800 } },
      { type: "payment.succeeded", subject: pay?.id, customerId: customer.id, data: { invoiceId: inv?.id, amount: 1800, attempt: 1 } },
      { type: "invoice.paid", subject: inv?.id, customerId: customer.id, data: { number: "INV-2026-000001", amount: 1800 } },
    ]);
    t.at("2026-04-01T00:00:00Z");
    const renewed = await observe(t, hooks, () => t.billing.runDue());
    expect(renewed.map((e) => e.type)).toEqual(["subscription.renewed", "invoice.created", "invoice.finalized", "payment.succeeded", "invoice.paid"]);
    expect(renewed[0]).toEqual({ type: "subscription.renewed", subject: subId, customerId: customer.id, data: { periodStart: utc("2026-04-01T00:00:00Z") } });
  });

  it("a trial, its usage, and its end", async () => {
    const t = useBilling({ start: START });
    const hooks = withHooks(t);
    const plan = t.plan({ trialDays: 14, usage: { meter: "api_calls", pricing: { model: "per_unit", unitAmount: 1 } } });
    const customer = t.customer();
    let subId = "";
    expect(await observe(t, hooks, async () => (subId = (await t.billing.createSubscription({ customerId: customer.id, planId: plan.id })).subscription.id))).toEqual([
      { type: "subscription.created", subject: subId, customerId: customer.id, data: { planId: plan.id, quantity: 1, status: "trialing" } },
    ]);
    let useId = "";
    expect(await observe(t, hooks, () => (useId = t.billing.recordUsage(subId, { meter: "api_calls", quantity: 7, idempotencyKey: "k" }).record.id))).toEqual([
      { type: "usage.recorded", subject: useId, customerId: customer.id, data: { subscriptionId: subId, meter: "api_calls", quantity: 7 } },
    ]);
    expect(await observe(t, hooks, () => t.billing.recordUsage(subId, { meter: "api_calls", quantity: 7, idempotencyKey: "k" }))).toEqual([]); // a replay writes nothing
    t.advanceDays(14);
    const ended = await observe(t, hooks, () => t.billing.runDue());
    expect(ended.map((e) => e.type)).toEqual(["subscription.trial_ended", "invoice.created", "invoice.finalized", "payment.succeeded", "invoice.paid"]);
    expect(ended[0]?.data).toEqual({});
  });

  it("each dunning step up to the final action, and a reactivation by hand", async () => {
    const t = useBilling({ start: START });
    const hooks = withHooks(t);
    t.billing.setDunningPolicy({ retryDays: [1], finalAction: "mark_unpaid" });
    const { subscription, customer } = await t.subscribe();
    t.gateway.decline(customer.id, "insufficient_funds");
    t.at("2026-04-01T00:00:00Z");
    const first = await observe(t, hooks, () => t.billing.runDue());
    const inv = t.store.listInvoicesForCustomer(customer.id)[1];
    const pays = t.store.listPaymentsForInvoice(inv?.id as string);
    expect(first.slice(-3)).toEqual([
      { type: "payment.failed", subject: pays[0]?.id, customerId: customer.id, data: { invoiceId: inv?.id, code: "insufficient_funds", attempt: 1 } },
      { type: "invoice.payment_failed", subject: inv?.id, customerId: customer.id, data: { attempt: 1, nextAttemptAt: utc("2026-04-02T00:00:00Z"), code: "insufficient_funds" } },
      { type: "subscription.past_due", subject: subscription.id, customerId: customer.id, data: { invoiceId: inv?.id } },
    ]);
    t.advance(DAY);
    const last = await observe(t, hooks, () => t.billing.runDue());
    expect(last).toEqual([
      { type: "payment.failed", subject: t.store.listPaymentsForInvoice(inv?.id as string)[1]?.id, customerId: customer.id, data: { invoiceId: inv?.id, code: "insufficient_funds", attempt: 2 } },
      { type: "invoice.payment_failed", subject: inv?.id, customerId: customer.id, data: { attempt: 2, nextAttemptAt: null, code: "insufficient_funds", final: true } },
      { type: "invoice.uncollectible", subject: inv?.id, customerId: customer.id, data: { reason: "all retries failed" } },
      { type: "subscription.unpaid", subject: subscription.id, customerId: customer.id, data: { invoiceId: inv?.id } },
    ]);
    const manual = await observe(t, hooks, () => t.billing.payManually(inv?.id as string, "bank-1"));
    expect(manual.map((e) => [e.type, e.data])).toEqual([
      ["payment.succeeded", { invoiceId: inv?.id, amount: 1000, manual: true }],
      ["invoice.paid", { number: inv?.number, amount: 1000, manual: true }],
      ["subscription.reactivated", { invoiceId: inv?.id }],
    ]);
  });

  it("a change, a scheduled cancellation and its undo, a pause and a resume, and an immediate cancellation", async () => {
    const t = useBilling({ start: START });
    const hooks = withHooks(t);
    const pro = t.plan({ pricing: { model: "flat", amount: 3000 }, usage: { meter: "api_calls", pricing: { model: "per_unit", unitAmount: 1 } } });
    const { subscription, customer, plan } = await t.subscribe({ plan: { usage: { meter: "api_calls", pricing: { model: "per_unit", unitAmount: 1 } } } });
    t.advanceDays(10);
    const changed = await observe(t, hooks, () => t.billing.changeSubscription(subscription.id, { planId: pro.id, quantity: 3 }));
    expect(changed.map((e) => [e.type, e.data])).toEqual([
      ["subscription.plan_changed", { from: plan.id, to: pro.id }],
      ["subscription.quantity_changed", { from: 1, to: 3 }],
      ["invoice.created", expect.objectContaining({ number: "INV-2026-000002" })],
      ["invoice.finalized", expect.objectContaining({ number: "INV-2026-000002" })],
    ]);
    expect(await observe(t, hooks, () => t.billing.cancelSubscription(subscription.id, { reason: "later" }))).toEqual([
      { type: "subscription.cancel_scheduled", subject: subscription.id, customerId: customer.id, data: { at: subscription.currentPeriodEnd } },
    ]);
    expect(await observe(t, hooks, () => t.billing.undoCancel(subscription.id))).toEqual([
      { type: "subscription.cancel_unscheduled", subject: subscription.id, customerId: customer.id, data: {} },
    ]);
    expect(await observe(t, hooks, () => t.billing.pauseSubscription(subscription.id, { resumesAt: "2026-05-01T00:00:00Z" }))).toEqual([
      { type: "subscription.paused", subject: subscription.id, customerId: customer.id, data: { resumesAt: utc("2026-05-01T00:00:00Z") } },
    ]);
    t.at("2026-05-01T00:00:00Z");
    expect((await observe(t, hooks, () => t.billing.runDue())).map((e) => e.type)).toEqual([
      "subscription.resumed", "invoice.created", "invoice.finalized", "payment.succeeded", "invoice.paid", "payment.succeeded", "invoice.paid",
    ]); // the resume invoice, then the change invoice that was waiting for this run
    t.advanceDays(3);
    t.billing.recordUsage(subscription.id, { meter: "api_calls", quantity: 5, idempotencyKey: "u" });
    t.advance(60_000); // usage at the very instant of cancelling is not billed (BUG-30)
    const canceled = await observe(t, hooks, () => t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false, reason: "moving", creditUnused: true }));
    expect(canceled.map((e) => [e.type, e.data])).toEqual([
      ["invoice.created", expect.objectContaining({ total: 5 })],
      ["invoice.finalized", expect.objectContaining({ amountDue: 5 })],
      ["subscription.canceled", { reason: "moving", credited: expect.any(Number) }],
    ]);
  });

  it("refunds, balance adjustments, invoices settled by credit, voids and operator write-offs", async () => {
    const t = useBilling({ start: START });
    const hooks = withHooks(t);
    const { customer, invoice, plan } = await t.subscribe();
    const payment = t.store.listPaymentsForInvoice(invoice?.id as string)[0];
    const refunded = await observe(t, hooks, () => t.billing.refundPayment({ paymentId: payment?.id, amount: 300, toBalance: true, reason: "sorry" }));
    expect(refunded.map((e) => [e.type, e.data])).toEqual([
      ["refund.created", { paymentId: payment?.id, amount: 300, toBalance: true }],
      ["credit_note.created", { number: "CN-2026-000001", amount: 300 }],
    ]);
    expect(await observe(t, hooks, () => t.billing.adjustBalance(customer.id, 700, "goodwill"))).toEqual([
      { type: "customer.balance_adjusted", subject: customer.id, customerId: customer.id, data: { amount: 700, reason: "goodwill" } },
    ]);
    const byCredit = await observe(t, hooks, () => t.subscribe({ customer, plan }));
    expect(byCredit.map((e) => [e.type, e.data])).toEqual([
      ["subscription.created", expect.any(Object)],
      ["invoice.created", expect.objectContaining({ total: 1000 })],
      ["invoice.finalized", expect.objectContaining({ amountDue: 0 })],
      ["invoice.paid", expect.objectContaining({ settledBy: "credit" })],
    ]);
    t.gateway.decline(customer.id);
    const open = (await t.subscribe({ customer, plan })).invoice;
    expect(await observe(t, hooks, () => t.billing.voidInvoice(open?.id as string))).toEqual([
      { type: "invoice.voided", subject: open?.id, customerId: customer.id, data: { number: open?.number } },
    ]);
    const another = (await t.subscribe({ customer, plan })).invoice;
    expect(await observe(t, hooks, () => t.billing.markUncollectible(another?.id as string))).toEqual([
      { type: "invoice.uncollectible", subject: another?.id, customerId: customer.id, data: { reason: "marked by an operator" } },
    ]);
  });

  it("writes no event and no delivery for an action that fails", async () => {
    const t = useBilling({ start: START });
    const hooks = withHooks(t);
    const { subscription } = await t.subscribe();
    expect(await observe(t, hooks, () => expect(() => t.billing.pauseSubscription(subscription.id, { resumesAt: START })).toThrow())).toEqual([]);
    expect(await observe(t, hooks, () => expect(t.billing.createSubscription({ customerId: "cus_missing", planId: subscription.planId })).rejects.toThrow())).toEqual([]);
    expect(await observe(t, hooks, () => expect(() => t.billing.adjustBalance(subscription.customerId, -1, "x")).toThrow())).toEqual([]);
  });
});
