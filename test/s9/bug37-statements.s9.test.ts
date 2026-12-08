/**
 * Slice 9, item 6: BUG-37 fixed. Statements now follow the convention in docs/testing.md (D36): every refund appears as
 * its credit note (minus the amount, kind "credit", the credit note's number) and as the money given back (plus the
 * amount, kind "refund"), so a refund never changes what is owed; a charge that went to the account credit because its
 * invoice was closed meanwhile is not a payment of that invoice; after the last activity the closing balance is what is
 * still owed on open and uncollectible invoices.
 *
 * The customer here paid 100.00, got 30.00 back on the card and 20.00 to the account credit; the renewal used the 20.00
 * of credit and the card was declined for the other 80.00, so 80.00 is still owed.
 */
import { describe, expect, it } from "vitest";
import { customerStatement } from "../../src/billing/statements.js";
import { DAY, type TestBilling, useBilling, utc } from "../helpers/index.js";
import { outstanding } from "../s7/helpers.s7.js";
import { startApi } from "../s8/http.s8.js";

const START = "2026-01-15T09:30:00Z";

async function paidRefundedAndRenewed(): Promise<{ t: TestBilling; customerId: string; notes: string[] }> {
  const t = useBilling({ start: START });
  const { customer, invoice } = await t.subscribe({ plan: { currency: "EUR", pricing: { model: "flat", amount: 10_000 } } });
  const payment = t.store.listPaymentsForInvoice(invoice!.id)[0]!;
  t.advanceDays(1);
  await t.billing.refundPayment({ paymentId: payment.id, amount: 3000, reason: "late delivery" });
  t.advanceDays(1);
  await t.billing.refundPayment({ paymentId: payment.id, amount: 2000, toBalance: true, reason: "goodwill" });
  t.gateway.decline(customer.id, "insufficient_funds");
  t.at("2026-02-15T09:30:00Z");
  await t.run();
  const notes = t.store.listCreditNotesForCustomer(customer.id).map((n) => n.number);
  return { t, customerId: customer.id, notes };
}

describe("a customer who paid, got a card refund and a balance refund (BUG-37 fixed)", () => {
  it("has this statement, line by line, and closes at what is still owed: 80.00", async () => {
    const { t, customerId, notes } = await paidRefundedAndRenewed();
    const s = customerStatement(t.ctx, customerId, 0, t.now() + 1);
    const start = utc(START);
    expect(s.lines.map((l) => [l.at - start, l.kind, l.reference.slice(0, 3), l.description, l.amount, l.balanceOwed])).toEqual([
      [0, "invoice", "INV", "Invoice INV-2026-000001", 10_000, 10_000],
      [0, "payment", "pay", "Payment for INV-2026-000001", -10_000, 0],
      [DAY, "credit", "CN-", `Credit note ${notes[0]} for INV-2026-000001`, -3000, -3000],
      [DAY, "refund", "re_", "Refund: late delivery", 3000, 0],
      [2 * DAY, "credit", "CN-", `Credit note ${notes[1]} for INV-2026-000001`, -2000, -2000],
      [2 * DAY, "refund", "re_", "Refund to account credit: goodwill", 2000, 0],
      [31 * DAY, "invoice", "INV", "Invoice INV-2026-000002", 10_000, 10_000],
      [31 * DAY, "credit_used", "INV", "Account credit applied", -2000, 8000],
    ]);
    expect(s.lines.filter((l) => l.kind === "credit").map((l) => l.reference)).toEqual(notes);
    // The closing figure is exactly what is still owed: the renewal's 100.00, less 20.00 of credit, unpaid.
    expect(s.closingOwed).toBe(8000);
    expect(outstanding(t, customerId)).toBe(8000);
    expect(t.store.listInvoicesForCustomer(customerId).map((i) => [i.status, i.amountDue - i.amountPaid])).toEqual([["paid", 0], ["open", 8000]]);
    expect(s.creditBalance).toBe(0); // the 20.00 of credit was spent on the renewal
    // Before the fix the refunds stayed on as owed: the statement said 130.00 (80.00 + 30.00 + 20.00).
  });

  it("gives the same statement over HTTP, and any range joins up with the one before it", async () => {
    const { t, customerId } = await paidRefundedAndRenewed();
    const api = await startApi(t);
    const r = await api.req("GET", `/v1/customers/${customerId}/statement`);
    expect(r.body).toEqual(customerStatement(t.ctx, customerId, 0, t.now() + 1));
    const cut = utc(START) + DAY + 1; // after the card refund, before the balance refund
    const before = customerStatement(t.ctx, customerId, 0, cut);
    const after = customerStatement(t.ctx, customerId, cut, t.now() + 1);
    expect(before.closingOwed).toBe(0);
    expect(after.openingOwed).toBe(0);
    expect(after.closingOwed).toBe(8000);
  });

  it("closes at 0 once the customer pays the 80.00 by hand", async () => {
    const { t, customerId } = await paidRefundedAndRenewed();
    const open = t.store.listInvoicesForCustomer(customerId).find((i) => i.status === "open")!;
    t.advanceDays(1);
    t.billing.payManually(open.id, "wire-80");
    const s = customerStatement(t.ctx, customerId, 0, t.now() + 1);
    expect(s.lines.at(-1)).toMatchObject({ kind: "payment", amount: -8000, balanceOwed: 0 });
    expect([s.closingOwed, outstanding(t, customerId)]).toEqual([0, 0]);
  });
});
