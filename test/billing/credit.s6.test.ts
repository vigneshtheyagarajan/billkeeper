/**
 * Credit notes and the customer's credit balance (docs/architecture.md "Invoice arithmetic", step 5: customer credit is
 * applied to the total; what remains is the amount due).
 */
import { describe, expect, it } from "vitest";
import { StateError } from "../../src/util/errors.js";
import { expectBooksBalance, useBilling } from "../helpers/index.js";

describe("credit notes", () => {
  it("are issued for every refund, numbered per year, with kind, amount, reason and invoice", async () => {
    const t = useBilling({ start: "2026-06-01T00:00:00Z" });
    const { invoice, customer } = await t.subscribe({ plan: { pricing: { model: "flat", amount: 5000 } } });
    const payment = t.store.listPaymentsForInvoice(invoice?.id as string)[0];
    await t.billing.refundPayment({ paymentId: payment?.id, amount: 1000, reason: "outage" });
    t.advance(60_000);
    await t.billing.refundPayment({ paymentId: payment?.id, amount: 500, toBalance: true });
    const notes = t.store.listCreditNotesForCustomer(customer.id);
    expect(notes.map((n) => [n.number, n.kind, n.amount, n.reason, n.invoiceId, n.currency])).toEqual([
      ["CN-2026-000001", "refund", 1000, "outage", invoice?.id, "USD"],
      ["CN-2026-000002", "balance", 500, null, invoice?.id, "USD"],
    ]);
    expectBooksBalance(t);
  });
});

describe("the balance on the next invoices", () => {
  it("settles an invoice completely when it covers it, with no charge", async () => {
    const t = useBilling();
    const { customer, plan } = await t.subscribe();
    t.billing.adjustBalance(customer.id, 2500, "goodwill");
    const charged = t.gateway.totalCharged(customer.id);
    const { invoice } = await t.subscribe({ customer, plan });
    expect(invoice).toMatchObject({ total: 1000, creditApplied: 1000, amountDue: 0, amountPaid: 0, status: "paid" });
    expect(t.gateway.totalCharged(customer.id)).toBe(charged);
    expect(t.store.requireCustomer(customer.id).balance).toBe(1500);
    expectBooksBalance(t);
  });

  it("covers an invoice partly and charges the rest", async () => {
    const t = useBilling();
    const { customer, plan } = await t.subscribe();
    t.billing.adjustBalance(customer.id, 350, "goodwill");
    const { invoice } = await t.subscribe({ customer, plan });
    expect(invoice).toMatchObject({ total: 1000, creditApplied: 350, amountDue: 650, amountPaid: 650, status: "paid" });
    expect(t.gateway.charges.at(-1)?.amount).toBe(650);
    expect(t.store.requireCustomer(customer.id).balance).toBe(0);
    expectBooksBalance(t);
  });

  it("is used up invoice by invoice, in the order they are issued", async () => {
    const t = useBilling({ start: "2026-03-01T00:00:00Z" });
    const { customer, subscription } = await t.subscribe();
    t.billing.adjustBalance(customer.id, 1500, "goodwill");
    t.at("2026-04-01T00:00:00Z");
    await t.run();
    t.at("2026-05-01T00:00:00Z");
    await t.run();
    expect(t.store.listInvoicesForSubscription(subscription.id).slice(1).map((i) => [i.creditApplied, i.amountDue])).toEqual([[1000, 0], [500, 500]]);
    expectBooksBalance(t);
  });

  it("comes off the total after the coupon and the tax", async () => {
    const t = useBilling();
    t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
    t.billing.createCoupon({ code: "HALF", kind: "percent", percentOff: "50", duration: "forever" });
    const { customer, plan } = await t.subscribe({ customer: { country: "DE" }, plan: { currency: "EUR", pricing: { model: "flat", amount: 10_000 } } });
    t.billing.adjustBalance(customer.id, 2000, "goodwill");
    const { invoice } = await t.subscribe({ customer, plan, body: { couponCode: "HALF" } });
    // 100.00 - 50% = 50.00; + 19% = 59.50; - 20.00 credit = 39.50 due
    expect(invoice).toMatchObject({ subtotal: 10_000, discountTotal: 5000, taxExclusive: 950, total: 5950, creditApplied: 2000, amountDue: 3950 });
    expectBooksBalance(t);
  });

  it("uses credit from a downgrade on the next renewal", async () => {
    const t = useBilling({ start: "2026-03-01T00:00:00Z" });
    const big = t.plan({ pricing: { model: "flat", amount: 10_000 } });
    const small = t.plan({ pricing: { model: "flat", amount: 2000 } });
    const { subscription, customer } = await t.subscribe({ plan: big });
    t.at("2026-03-16T12:00:00Z");
    await t.billing.changeSubscription(subscription.id, { planId: small.id });
    expect(t.store.requireCustomer(customer.id).balance).toBe(4000);
    t.at("2026-04-01T00:00:00Z");
    await t.run();
    expect(t.store.listInvoicesForSubscription(subscription.id).at(-1)).toMatchObject({ total: 2000, creditApplied: 2000, amountDue: 0, status: "paid" });
    expect(t.store.requireCustomer(customer.id).balance).toBe(2000);
    expectBooksBalance(t);
  });

  it("is given back when the invoice that used it is voided", async () => {
    const t = useBilling();
    const { customer, plan } = await t.subscribe();
    t.billing.adjustBalance(customer.id, 300, "goodwill");
    t.gateway.decline(customer.id);
    const { invoice } = await t.subscribe({ customer, plan });
    expect(invoice).toMatchObject({ creditApplied: 300, status: "open" });
    t.billing.voidInvoice(invoice?.id as string);
    expect(t.store.requireCustomer(customer.id).balance).toBe(300);
    expect(t.store.listBalanceEntries(customer.id).map((e) => [e.amount, e.reason])).toEqual([[300, "goodwill"], [-300, "applied to invoice"], [300, "invoice voided: credit returned"]]);
    expectBooksBalance(t);
  });

  it("stays used when the invoice is written off as uncollectible (it paid part of that invoice)", async () => {
    const t = useBilling();
    const { customer, plan } = await t.subscribe();
    t.billing.adjustBalance(customer.id, 300, "goodwill");
    t.gateway.decline(customer.id, "card_stolen");
    const { invoice } = await t.subscribe({ customer, plan });
    expect(t.store.requireInvoice(invoice?.id as string)).toMatchObject({ status: "uncollectible", creditApplied: 300 });
    expect(t.store.requireCustomer(customer.id).balance).toBe(0);
    expectBooksBalance(t);
  });

  it("can be adjusted by hand in both directions but never below zero, and needs a currency first", async () => {
    const t = useBilling();
    const fresh = t.customer();
    expect(() => t.billing.adjustBalance(fresh.id, 100, "x")).toThrow(/no currency yet/);
    const { customer } = await t.subscribe();
    t.billing.adjustBalance(customer.id, 500, "goodwill");
    t.billing.adjustBalance(customer.id, -200, "correction");
    expect(() => t.billing.adjustBalance(customer.id, -301, "too much")).toThrow(StateError);
    expect(() => t.billing.adjustBalance(customer.id, 0, "nothing")).toThrow(/non-zero/);
    expect(() => t.billing.adjustBalance(customer.id, 10, "   ")).toThrow(/reason/);
    expect(t.store.requireCustomer(customer.id).balance).toBe(300);
    expectBooksBalance(t);
  });
});
