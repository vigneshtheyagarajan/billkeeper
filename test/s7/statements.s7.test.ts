/**
 * Slice 7, item 4: customer statements (src/billing/statements.ts) in every customer state, and the convention for
 * credits and refunds.
 *
 * The convention (D36 in docs/testing.md; the usual one for an account statement, where a credit memo and a refund are
 * separate documents):
 *   1. an invoice adds its total, at finalization; void invoices are left out;
 *   2. a payment subtracts what it paid on that invoice; account credit used on an invoice subtracts as "credit_used";
 *   3. every refund appears twice: its credit note subtracts the refunded amount (kind "credit", the credit note's
 *      number as reference), and the refund adds it back as money returned, to the card or to the account credit.
 *      A refund therefore never changes what is owed;
 *   4. money that went to account credit instead of paying an invoice (a charge that landed on an invoice closed
 *      meanwhile) is not a payment of that invoice;
 *   5. taken after the last activity, the closing balance equals what the customer still owes on open and
 *      uncollectible invoices, and creditBalance equals their account credit;
 *   6. opening = owed just before `from`; closing = opening + the lines in [from, to).
 * Rules 3 and 4 were not met before slice 9 (BUG-37, now fixed); the tests named "BUG-37 fixed" show the difference.
 * Q2 is settled by this: the code is wrong, and so is its doc comment ("a refund to the card raises what is owed").
 */
import { describe, expect, it, vi } from "vitest";
import { customerStatement } from "../../src/billing/statements.js";
import type { Payment } from "../../src/core/payments.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import type { PaymentGateway } from "../../src/gateway/gateway.js";
import { ControlledGateway, DAY, HOUR, type TestBilling, errorOf, serveApi, useBilling, utc } from "../helpers/index.js";
import { outstanding, refundsOf, rows } from "./helpers.s7.js";

const START = "2026-01-15T09:30:00Z";
const ALL = [0, utc("2100-01-01T00:00:00Z")] as const;
type T = TestBilling<PaymentGateway>;

const statementOf = (t: T, customerId: string) => customerStatement(t.ctx, customerId, ...ALL);
const shape = (t: T, customerId: string) => statementOf(t, customerId).lines.map((l) => [l.kind, l.amount, l.balanceOwed]);

/** Rule 5 and rule 6 together; what every state below must satisfy. */
function expectConsistent(t: T, customerId: string): void {
  const s = statementOf(t, customerId);
  expect(s.closingOwed, "closing = what is still owed on open and uncollectible invoices").toBe(outstanding(t, customerId));
  expect(s.creditBalance).toBe(t.store.requireCustomer(customerId).balance);
  expect(s.openingOwed + s.lines.reduce((sum, l) => sum + l.amount, 0)).toBe(s.closingOwed);
}

function paymentOf(t: T, invoiceId: string): Payment {
  return t.store.listPaymentsForInvoice(invoiceId).find((p) => p.status === "succeeded") as Payment;
}

describe("statements in every customer state", () => {
  it("new customer without a currency: no lines, nothing owed, currency null", () => {
    const t = useBilling({ start: START });
    const c = t.customer();
    expect(statementOf(t, c.id)).toEqual({ customerId: c.id, currency: null, from: ALL[0], to: ALL[1], openingOwed: 0, closingOwed: 0, creditBalance: 0, lines: [] });
  });

  it("trialing: the currency is set, nothing is billed yet", async () => {
    const t = useBilling({ start: START });
    const { customer } = await t.subscribe({ plan: { currency: "EUR", trialDays: 14 } });
    expect(statementOf(t, customer.id)).toMatchObject({ currency: "EUR", closingOwed: 0, lines: [] });
    expectConsistent(t, customer.id);
  });

  it("active and paid: the invoice and its payment, then the renewal and its payment", async () => {
    const t = useBilling({ start: START });
    const { customer, invoice } = await t.subscribe({ plan: { currency: "EUR", pricing: { model: "flat", amount: 1000 } } });
    t.at("2026-02-15T09:30:00Z");
    await t.run();
    const s = statementOf(t, customer.id);
    expect(s.lines.map((l) => [l.kind, l.amount, l.balanceOwed])).toEqual([
      ["invoice", 1000, 1000], ["payment", -1000, 0], ["invoice", 1000, 1000], ["payment", -1000, 0],
    ]);
    expect(s.lines[0]).toMatchObject({ at: utc(START), reference: invoice!.number, description: `Invoice ${invoice!.number}` });
    expect(s.lines[1]).toMatchObject({ reference: paymentOf(t, invoice!.id).id, description: `Payment for ${invoice!.number}` });
    expectConsistent(t, customer.id);
  });

  it("past due: the invoice stays owed and failed attempts do not appear", async () => {
    const t = useBilling({ start: START });
    const c = t.customer();
    t.gateway.decline(c.id, "insufficient_funds");
    await t.subscribe({ customer: c, plan: { pricing: { model: "flat", amount: 1000 } } });
    t.advanceDays(3);
    await t.run(); // one more failed retry
    expect(shape(t, c.id)).toEqual([["invoice", 1000, 1000]]);
    expectConsistent(t, c.id);
  });

  it("with account credit: credit used comes off at finalization, the rest is paid", async () => {
    const t = useBilling({ start: START });
    const { customer } = await t.subscribe({ plan: { pricing: { model: "flat", amount: 1000 } } });
    t.billing.adjustBalance(customer.id, 1300, "goodwill");
    t.at("2026-02-15T09:30:00Z");
    await t.run(); // 1000 from credit, nothing charged
    t.at("2026-03-15T09:30:00Z");
    await t.run(); // 300 from credit, 700 charged
    expect(shape(t, customer.id)).toEqual([
      ["invoice", 1000, 1000], ["payment", -1000, 0],
      ["invoice", 1000, 1000], ["credit_used", -1000, 0],
      ["invoice", 1000, 1000], ["credit_used", -300, 700], ["payment", -700, 0],
    ]);
    expect(statementOf(t, customer.id).creditBalance).toBe(0);
    expectConsistent(t, customer.id);
  });

  it("paused and resumed: pausing adds no line; the resume invoice does", async () => {
    const t = useBilling({ start: START });
    const { customer, subscription } = await t.subscribe({ plan: { pricing: { model: "flat", amount: 1000 } } });
    t.advanceDays(5);
    t.billing.pauseSubscription(subscription.id, {});
    expect(shape(t, customer.id)).toHaveLength(2);
    t.advanceDays(5);
    await t.billing.resumeSubscription(subscription.id);
    expect(shape(t, customer.id).map((l) => l[0])).toEqual(["invoice", "payment", "invoice", "payment"]);
    expectConsistent(t, customer.id);
  });

  it("canceled now with credit: the credit goes to the account balance, not onto the statement as a payment", async () => {
    const t = useBilling({ start: START });
    const { customer, subscription } = await t.subscribe({ plan: { pricing: { model: "flat", amount: 3100 } } });
    t.at("2026-01-30T09:30:00Z"); // 16 of 31 days left
    t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false, creditUnused: true });
    expect(shape(t, customer.id)).toEqual([["invoice", 3100, 3100], ["payment", -3100, 0]]);
    expect(statementOf(t, customer.id).creditBalance).toBe(1600);
    expectConsistent(t, customer.id);
  });

  it("unpaid after dunning: the written-off invoice is still owed (D42)", async () => {
    const t = useBilling({ start: START });
    t.billing.setDunningPolicy({ retryDays: [1], finalAction: "mark_unpaid" });
    const c = t.customer();
    t.gateway.decline(c.id, "insufficient_funds");
    const { subscription, invoice } = await t.subscribe({ customer: c, plan: { pricing: { model: "flat", amount: 1000 } } });
    t.advanceDays(1);
    await t.run();
    expect(t.store.requireSubscription(subscription.id).status).toBe("unpaid");
    expect(t.store.requireInvoice(invoice!.id).status).toBe("uncollectible");
    expect(statementOf(t, c.id).closingOwed).toBe(1000);
    expectConsistent(t, c.id);
    // Paying it by hand later settles it.
    t.billing.payManually(invoice!.id, "collections agency");
    expect(shape(t, c.id)).toEqual([["invoice", 1000, 1000], ["payment", -1000, 0]]);
    expectConsistent(t, c.id);
  });

  it("void invoices are left out entirely", async () => {
    const t = useBilling({ start: START });
    const c = t.customer();
    t.gateway.decline(c.id, "insufficient_funds");
    const { invoice } = await t.subscribe({ customer: c, plan: { pricing: { model: "flat", amount: 1000 } } });
    t.billing.voidInvoice(invoice!.id);
    expect(statementOf(t, c.id).lines).toEqual([]);
    expectConsistent(t, c.id);
  });

  it("deleted: the statement is refused with 404, even though card refunds still work (D42)", async () => {
    const t = useBilling({ start: START });
    const { customer, subscription } = await t.subscribe();
    t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false });
    t.billing.deleteCustomer(customer.id);
    expect(() => statementOf(t, customer.id)).toThrow(expect.objectContaining({ code: "not_found" }));
    const api = await serveApi(t);
    const r = await api("GET", `/v1/customers/${customer.id}/statement`);
    expect(r.status).toBe(404);
    expect(errorOf(r.body).code).toBe("not_found");
  });

  it("an unknown customer is a 404", async () => {
    const t = useBilling({ start: START });
    expect(() => statementOf(t, "cus_doesnotexist00")).toThrow(expect.objectContaining({ code: "not_found" }));
  });
});

describe("ranges, ordering and the running balance", () => {
  it("orders lines by time, then invoice, credit used, payment, refund at the same instant; the opening balance is carried", async () => {
    const t = useBilling({ start: START });
    const c = t.customer();
    t.gateway.decline(c.id, "insufficient_funds");
    const { invoice, subscription } = await t.subscribe({ customer: c, plan: { pricing: { model: "flat", amount: 1000 } } });
    t.at("2026-01-20T00:00:00Z");
    t.billing.payManually(invoice!.id, "wire");
    t.gateway.accept(c.id);
    t.at("2026-02-15T09:30:00Z");
    await t.run();
    t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false });
    const feb = customerStatement(t.ctx, c.id, utc("2026-02-01T00:00:00Z"), utc("2026-03-01T00:00:00Z"));
    expect(feb.openingOwed).toBe(0);
    expect(feb.lines.map((l) => [l.kind, l.balanceOwed])).toEqual([["invoice", 1000], ["payment", 0]]);
    const jan = customerStatement(t.ctx, c.id, utc("2026-01-01T00:00:00Z"), utc("2026-01-20T00:00:00Z"));
    expect(jan).toMatchObject({ openingOwed: 0, closingOwed: 1000 });
    const late = customerStatement(t.ctx, c.id, utc("2026-01-20T00:00:00Z"), utc("2026-02-01T00:00:00Z"));
    expect(late).toMatchObject({ openingOwed: 1000, closingOwed: 0 });
    expect(late.lines.map((l) => l.kind)).toEqual(["payment"]);
  });

  it("serves the same statement over HTTP", async () => {
    const t = useBilling({ start: START });
    const { customer } = await t.subscribe();
    t.advance(HOUR);
    const api = await serveApi(t);
    const r = await api("GET", `/v1/customers/${customer.id}/statement?from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00Z`);
    expect(r.body).toEqual(customerStatement(t.ctx, customer.id, utc("2026-01-01T00:00:00Z"), utc("2026-02-01T00:00:00Z")));
  });
});

describe("credits and refunds (the convention, D36)", () => {
  /** Paid 10.00; 3.00 refunded to the card on day 1, 2.00 to the balance on day 2; the renewal spends the 2.00. */
  async function refunded() {
    const t = useBilling({ start: START });
    const { customer, invoice } = await t.subscribe({ plan: { currency: "EUR", pricing: { model: "flat", amount: 1000 } } });
    const payment = paymentOf(t, invoice!.id);
    t.advanceDays(1);
    await t.billing.refundPayment({ paymentId: payment.id, amount: 300, reason: "late delivery" });
    t.advanceDays(1);
    await t.billing.refundPayment({ paymentId: payment.id, amount: 200, toBalance: true });
    return { t, customer, invoice: invoice!, payment };
  }

  it("BUG-37: a card refund and its credit note cancel out, so a paid invoice still owes nothing", async () => {
    const { t, customer } = await refunded();
    expect(statementOf(t, customer.id).closingOwed).toBe(0);
  });

  it("BUG-37: every credit note appears as a `credit` line with its number", async () => {
    const { t, customer } = await refunded();
    const notes = t.store.listCreditNotesForCustomer(customer.id);
    expect(notes).toHaveLength(2);
    const credits = statementOf(t, customer.id).lines.filter((l) => l.kind === "credit");
    expect(credits.map((l) => [l.reference, l.amount])).toEqual(notes.map((n) => [n.number, -n.amount]));
  });

  it("BUG-37: after the balance refund is spent on the renewal, the statement agrees with the invoices", async () => {
    const { t, customer } = await refunded();
    t.at("2026-02-15T09:30:00Z");
    await t.run();
    expectConsistent(t, customer.id);
  });

  it("BUG-37 fixed: each refund is its credit note and the money given back, so what is owed never moves", async () => {
    const { t, customer } = await refunded();
    expect(shape(t, customer.id)).toEqual([
      ["invoice", 1000, 1000], ["payment", -1000, 0], ["credit", -300, -300], ["refund", 300, 0], ["credit", -200, -200], ["refund", 200, 0],
    ]);
    expect(statementOf(t, customer.id).lines[3]).toMatchObject({ description: "Refund: late delivery" });
    t.at("2026-02-15T09:30:00Z");
    await t.run();
    // Both invoices are paid and the credit is spent: nothing is owed. (Before the fix: 5.00.)
    const s = statementOf(t, customer.id);
    expect([s.closingOwed, s.creditBalance, outstanding(t, customer.id)]).toEqual([0, 0, 0]);
    expect(refundsOf(t, customer.id)).toBe(500); // the refunds no longer add to what is owed
    expect(s.lines.filter((l) => l.kind === "credit")).toHaveLength(2);
  });

  it("BUG-37: a charge credited to the balance because the invoice was closed meanwhile is not a payment of it", async () => {
    const { t, customer } = await staleCharge();
    expectConsistent(t, customer.id);
  });

  it("BUG-37 fixed: that charge is not listed as a payment; it shows only as account credit", async () => {
    const { t, customer } = await staleCharge();
    const s = statementOf(t, customer.id);
    expect(s.lines.map((l) => l.kind)).toEqual(["invoice", "payment", "invoice", "payment"]);
    expect([s.closingOwed, s.creditBalance]).toEqual([0, 1000]); // before the fix: -1000 and 1000
  });

  async function staleCharge() {
    const gateway = new ControlledGateway(new FakeGateway());
    const t = useBilling({ start: START, gateway });
    const { customer } = await t.subscribe({ plan: { pricing: { model: "flat", amount: 1000 } } });
    t.at("2026-02-15T09:30:00Z");
    const held = gateway.holdNextCharge();
    const running = t.billing.runDue();
    const req = await held.reached;
    t.billing.payManually(req.idempotencyKey.split(":")[0] as string, "wire"); // paid by hand while the card charge is in flight
    held.release();
    await running;
    expect(t.store.requireCustomer(customer.id).balance).toBe(1000);
    return { t, customer };
  }

  it("a full refund to the card leaves the invoice paid and its payment fully refunded", async () => {
    const t = useBilling({ start: START });
    const { customer, invoice } = await t.subscribe({ plan: { pricing: { model: "flat", amount: 1000 } } });
    await t.billing.refundPayment({ paymentId: paymentOf(t, invoice!.id).id });
    expect(t.store.requireInvoice(invoice!.id).status).toBe("paid");
    expect(rows<Payment>(t, "payments")[0]).toMatchObject({ amount: 1000, refunded: 1000 });
    // Under the convention this statement closes at 0 (before the BUG-37 fix: 1000).
    expect(statementOf(t, customer.id).closingOwed).toBe(0);
  });

  it("statements never depend on the time zone or the system clock", async () => {
    const { t, customer } = await refunded();
    const before = statementOf(t, customer.id);
    vi.useFakeTimers({ now: utc("2031-07-01T00:00:00Z") });
    try {
      expect(statementOf(t, customer.id)).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
    // Invoice and payment, then each refund's credit note and refund (two lines each since the BUG-37 fix).
    expect(before.lines.map((l) => l.at)).toEqual([utc(START), utc(START), utc(START) + DAY, utc(START) + DAY, utc(START) + 2 * DAY, utc(START) + 2 * DAY]);
  });
});
