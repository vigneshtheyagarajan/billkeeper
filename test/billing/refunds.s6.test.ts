/**
 * Refunds, second pass (slice 4 covered the basics in refunds.test.ts): full, partial and over the charge, to the card
 * and to the balance, two at once, and after the customer was deleted.
 */
import { describe, expect, it } from "vitest";
import { FakeGateway } from "../../src/gateway/fake.js";
import type { PaymentGateway } from "../../src/gateway/gateway.js";
import { NotFoundError, ValidationError } from "../../src/util/errors.js";
import { DelayedGateway, type TestBilling, expectBooksBalance, useBilling } from "../helpers/index.js";

async function paid<G extends PaymentGateway>(t: TestBilling<G>, amount = 1000) {
  const made = await t.subscribe({ plan: { pricing: { model: "flat", amount } } });
  const payment = t.store.listPaymentsForInvoice(made.invoice?.id as string)[0];
  return { ...made, payment: payment as NonNullable<typeof payment> };
}

describe("amounts", () => {
  it("refunds the whole payment when no amount is given, and nothing more afterwards", async () => {
    const t = useBilling();
    const { payment } = await paid(t, 4900);
    expect((await t.billing.refundPayment({ paymentId: payment.id })).refund.amount).toBe(4900);
    await expect(t.billing.refundPayment({ paymentId: payment.id, amount: 1 })).rejects.toThrow(ValidationError);
    expectBooksBalance(t);
  });

  it("refunds part, then the rest, to card and balance mixed, never more than the payment", async () => {
    const t = useBilling();
    const { payment, customer } = await paid(t, 1000);
    await t.billing.refundPayment({ paymentId: payment.id, amount: 600 });
    await t.billing.refundPayment({ paymentId: payment.id, amount: 300, toBalance: true });
    await expect(t.billing.refundPayment({ paymentId: payment.id, amount: 101, toBalance: true })).rejects.toThrow(/more than what is left/);
    await t.billing.refundPayment({ paymentId: payment.id, amount: 100 });
    expect(t.store.requirePayment(payment.id).refunded).toBe(1000);
    expect(t.store.requireCustomer(customer.id).balance).toBe(300);
    expect(t.gateway.refunds.filter((r) => r.result.ok).map((r) => r.amount)).toEqual([600, 100]);
    expectBooksBalance(t);
  });

  it("refunds only what this payment brought in, when credit paid the rest of the invoice", async () => {
    const t = useBilling();
    const { customer, plan } = await paid(t, 1000);
    t.billing.adjustBalance(customer.id, 400, "goodwill");
    const { invoice } = await t.subscribe({ customer, plan });
    expect(invoice).toMatchObject({ creditApplied: 400, amountPaid: 600 });
    const payment = t.store.listPaymentsForInvoice(invoice?.id as string)[0];
    expect(payment?.amount).toBe(600);
    await expect(t.billing.refundPayment({ paymentId: payment?.id, amount: 601 })).rejects.toThrow(ValidationError);
    expect((await t.billing.refundPayment({ paymentId: payment?.id })).refund.amount).toBe(600);
    expectBooksBalance(t);
  });

  it.each([0, -100, 1.5, "100"])("refuses an amount of %j before anything happens", async (amount) => {
    const t = useBilling();
    const { payment } = await paid(t);
    // refundPayment throws synchronously for bad input, where the other async methods reject (D29); accept either.
    await expect(Promise.resolve().then(() => t.billing.refundPayment({ paymentId: payment.id, amount }))).rejects.toThrow(ValidationError);
    expect(t.gateway.refunds).toEqual([]);
  });
});

describe("two refunds at once", () => {
  it("never refund more than the payment in the books, whatever the amounts", async () => {
    const gateway = new DelayedGateway(new FakeGateway(), 15);
    const t = useBilling({ gateway });
    const { payment } = await paid(t, 1000);
    await Promise.allSettled([600, 600, 300].map((amount) => t.billing.refundPayment({ paymentId: payment.id, amount })));
    const recorded = t.store.listRefundsForInvoice(payment.invoiceId).reduce((s, r) => s + r.amount, 0);
    expect(recorded).toBeLessThanOrEqual(1000);
    expect(t.store.requirePayment(payment.id).refunded).toBe(recorded);
    // What the gateway paid out may be more (BUG-31, pinned in refunds.test.ts).
  });

  it("to the balance never lose one: both are booked or one is refused", async () => {
    const t = useBilling();
    const { payment, customer } = await paid(t, 1000);
    const results = await Promise.allSettled([t.billing.refundPayment({ paymentId: payment.id, amount: 400, toBalance: true }), t.billing.refundPayment({ paymentId: payment.id, amount: 400, toBalance: true })]);
    const ok = results.filter((r) => r.status === "fulfilled").length;
    expect(t.store.requireCustomer(customer.id).balance).toBe(400 * ok);
    expectBooksBalance(t);
  });
});

describe("after the customer was deleted", () => {
  async function deletedCustomer() {
    const t = useBilling();
    const made = await paid(t);
    t.billing.cancelSubscription(made.subscription.id, { atPeriodEnd: false });
    t.billing.deleteCustomer(made.customer.id);
    return { t, ...made };
  }

  it("still refunds to the card, with a credit note", async () => {
    const { t, payment } = await deletedCustomer();
    const out = await t.billing.refundPayment({ paymentId: payment.id, amount: 250, reason: "account closed" });
    expect(out.creditNote).toMatchObject({ number: "CN-2026-000001", kind: "refund", amount: 250 });
    expect(t.gateway.refunds.filter((r) => r.result.ok)).toHaveLength(1);
    expectBooksBalance(t);
  });

  it("refuses a refund to the balance, recording nothing and using no credit note number", async () => {
    const { t, payment } = await deletedCustomer();
    await expect(t.billing.refundPayment({ paymentId: payment.id, amount: 250, toBalance: true })).rejects.toThrow(NotFoundError);
    expect(t.store.requirePayment(payment.id).refunded).toBe(0);
    expect(t.store.listRefundsForInvoice(payment.invoiceId)).toEqual([]);
    expect((await t.billing.refundPayment({ paymentId: payment.id, amount: 250 })).creditNote.number).toBe("CN-2026-000001");
    expectBooksBalance(t);
  });
});
