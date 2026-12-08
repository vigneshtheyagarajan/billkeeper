/**
 * Billing.refundPayment (README "Payments": refunded to the card or to the customer's balance, with credit notes).
 */
import { describe, expect, it } from "vitest";
import { FakeGateway } from "../../src/gateway/fake.js";
import type { PaymentGateway } from "../../src/gateway/gateway.js";
import { StateError, ValidationError } from "../../src/util/errors.js";
import { DelayedGateway, type TestBilling, expectBooksBalance, useBilling } from "../helpers/index.js";

async function paid<G extends PaymentGateway>(t: TestBilling<G>, amount = 1000) {
  const { invoice, customer } = await t.subscribe({ plan: { pricing: { model: "flat", amount } } });
  const payment = t.store.listPaymentsForInvoice(invoice?.id as string)[0];
  return { invoice: invoice as NonNullable<typeof invoice>, customer, payment: payment as NonNullable<typeof payment> };
}

describe("refunds to the card", () => {
  it("refund part of a payment through the gateway and issue a credit note; the invoice stays paid", async () => {
    const t = useBilling({ start: "2026-03-01T00:00:00Z" });
    const { invoice, customer, payment } = await paid(t);
    const out = await t.billing.refundPayment({ paymentId: payment.id, amount: 300, reason: "goodwill" });
    expect(out.payment.refunded).toBe(300);
    expect(out.refund).toMatchObject({ paymentId: payment.id, invoiceId: invoice.id, amount: 300, currency: "USD", reason: "goodwill" });
    expect(out.refund.gatewayRef).toMatch(/^refund_/);
    expect(out.creditNote).toMatchObject({ number: "CN-2026-000001", kind: "refund", amount: 300, invoiceId: invoice.id });
    expect(t.gateway.refunds.map((r) => [r.chargeRef, r.amount, r.result.ok])).toEqual([[payment.gatewayRef, 300, true]]);
    expect(t.store.requireInvoice(invoice.id).status).toBe("paid");
    expect(t.store.requireCustomer(customer.id).balance).toBe(0);
    expectBooksBalance(t);
  });

  it("refund what is left when no amount is given, in several steps up to the payment", async () => {
    const t = useBilling();
    const { payment } = await paid(t);
    await t.billing.refundPayment({ paymentId: payment.id, amount: 250 });
    await t.billing.refundPayment({ paymentId: payment.id, amount: 250 }); // the same amount again is a new refund
    const rest = await t.billing.refundPayment({ paymentId: payment.id });
    expect(rest.refund.amount).toBe(500);
    expect(rest.payment.refunded).toBe(1000);
    await expect(t.billing.refundPayment({ paymentId: payment.id })).rejects.toThrow(/nothing is left/);
    // Sorted: the three notes share a timestamp, so their list order is not defined (D25).
    expect(t.store.listCreditNotesForCustomer(payment.customerId).map((n) => n.number).sort()).toEqual(["CN-2026-000001", "CN-2026-000002", "CN-2026-000003"]);
    expectBooksBalance(t);
  });

  it("refuse more than is left, a failed payment and an unknown payment, without calling the gateway", async () => {
    const t = useBilling();
    const { payment, customer } = await paid(t);
    await expect(t.billing.refundPayment({ paymentId: payment.id, amount: 1001 })).rejects.toThrow(ValidationError);
    t.gateway.decline(customer.id);
    const failed = (await t.subscribe({ customer })).invoice;
    const failedPayment = t.store.listPaymentsForInvoice(failed?.id as string)[0];
    await expect(t.billing.refundPayment({ paymentId: failedPayment?.id, amount: 1 })).rejects.toThrow(ValidationError);
    await expect(t.billing.refundPayment({ paymentId: "pay_missing" })).rejects.toThrow(/does not exist/);
    expect(t.gateway.refunds).toEqual([]);
    expectBooksBalance(t);
  });

  it("record nothing, and use up no credit note number, when the gateway refuses", async () => {
    const t = useBilling();
    const { invoice } = await t.subscribe();
    t.gateway.decline((invoice as NonNullable<typeof invoice>).customerId);
    const { customer } = { customer: t.store.requireCustomer((invoice as NonNullable<typeof invoice>).customerId) };
    const open = (await t.subscribe({ customer })).invoice as NonNullable<typeof invoice>;
    t.billing.payManually(open.id, "bank transfer");
    const manual = t.store.listPaymentsForInvoice(open.id).find((p) => p.gatewayRef.startsWith("manual:"));
    // A manual payment never went through the gateway, so the gateway cannot refund it to a card.
    await expect(t.billing.refundPayment({ paymentId: manual?.id, amount: 100 })).rejects.toThrow(StateError);
    expect(t.store.listRefundsForInvoice(open.id)).toEqual([]);
    const ok = await t.billing.refundPayment({ paymentId: manual?.id, amount: 100, toBalance: true });
    expect(ok.creditNote.number).toBe("CN-2026-000001");
    expectBooksBalance(t);
  });

  it("number credit notes per calendar year", async () => {
    const t = useBilling({ start: "2026-12-31T12:00:00Z" });
    const { payment } = await paid(t);
    expect((await t.billing.refundPayment({ paymentId: payment.id, amount: 100 })).creditNote.number).toBe("CN-2026-000001");
    t.at("2027-01-01T00:00:00Z");
    expect((await t.billing.refundPayment({ paymentId: payment.id, amount: 100 })).creditNote.number).toBe("CN-2027-000001");
  });
});

describe("refunds to the balance", () => {
  it("credit the customer's balance instead of the card, with a balance credit note", async () => {
    const t = useBilling();
    const { customer, payment } = await paid(t);
    const out = await t.billing.refundPayment({ paymentId: payment.id, amount: 400, toBalance: true });
    expect(out.refund.gatewayRef).toBe("balance");
    expect(out.creditNote.kind).toBe("balance");
    expect(t.gateway.refunds).toEqual([]);
    expect(t.store.requireCustomer(customer.id).balance).toBe(400);
    expect(t.store.listBalanceEntries(customer.id).at(-1)).toMatchObject({ amount: 400, reason: "refund to balance", ref: out.refund.id });
    const next = await t.subscribe({ customer, plan: t.store.requirePlan(t.store.listSubscriptionsForCustomer(customer.id)[0]?.planId as string) });
    expect(next.invoice).toMatchObject({ creditApplied: 400, amountDue: 600 });
    expectBooksBalance(t);
  });
});

describe("refunds that overlap", () => {
  it("refund once when the same refund is asked for twice at the same time", async () => {
    const gateway = new DelayedGateway(new FakeGateway(), 20);
    const t = useBilling({ gateway });
    const { payment } = await paid(t);
    const results = await Promise.allSettled([t.billing.refundPayment({ paymentId: payment.id, amount: 300 }), t.billing.refundPayment({ paymentId: payment.id, amount: 300 })]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const fake = gateway.inner as FakeGateway;
    expect(fake.refunds.filter((r) => r.result.ok).length).toBe(1); // same key: the gateway answered the second from memory
    expectBooksBalance(t);
  });

  // BUG-31 (docs/testing.md): refund() calls the gateway before it checks, in a transaction, whether the payment was
  // refunded meanwhile. Two overlapping refunds of different amounts use different keys, so the gateway pays out both;
  // the second is then refused ("refunded meanwhile; retry") and never recorded. Probe: 7.00 refunded, 3.00 recorded.
  // Following the advice to retry refunds the 4.00 a second time.
  it("BUG-31: records every refund the gateway made when two different refunds overlap", async () => {
    const gateway = new DelayedGateway(new FakeGateway(), 20);
    const t = useBilling({ gateway });
    const { invoice, payment } = await paid(t);
    await Promise.allSettled([t.billing.refundPayment({ paymentId: payment.id, amount: 300 }), t.billing.refundPayment({ paymentId: payment.id, amount: 400 })]);
    const fake = gateway.inner as FakeGateway;
    const refundedAtGateway = fake.refunds.filter((r) => r.result.ok).reduce((s, r) => s + r.amount, 0);
    const recorded = t.store.listRefundsForInvoice(invoice.id).reduce((s, r) => s + r.amount, 0);
    expect(recorded).toBe(refundedAtGateway);
  });
});
