/**
 * "The books balance": an accountant's reconciliation of everything the engine stored, stricter than verifyIntegrity.
 * Used at the end of every engine flow (slice 4) and after every step of the randomized engine test.
 *
 *   - verifyIntegrity finds nothing (invoice arithmetic, ledger running totals, numbering, refund totals);
 *   - invoice numbers are <prefix>-<year>-<n> and gap-free per year; credit notes likewise;
 *   - every successful charge at the gateway has exactly one succeeded payment row with the same amount, and vice versa
 *     (money is never taken without a record, or recorded without being taken);
 *   - what the payments brought in equals what the invoices say was paid, plus payments parked on the balance;
 *   - every card refund matches a successful gateway refund; every refund has a credit note;
 *   - every ledger entry is explained by the invoice, refund, payment or subscription it points to, and every invoice
 *     that moved credit has its ledger entry.
 */
import { expect } from "vitest";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import type { Customer } from "../../src/core/customer.js";
import type { Invoice } from "../../src/core/invoice.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import type { PaymentGateway } from "../../src/gateway/gateway.js";
import type { TestBilling } from "./engine.js";

export const STALE_PAYMENT_REASON = "payment received for an invoice that was closed meanwhile";

function fakeOf(gateway: PaymentGateway): FakeGateway | null {
  if (gateway instanceof FakeGateway) return gateway;
  const inner = (gateway as { fake?: unknown; inner?: unknown }).fake ?? (gateway as { inner?: unknown }).inner;
  return inner ? fakeOf(inner as PaymentGateway) : null;
}

function gapFree(numbers: string[], pattern: RegExp, what: string): void {
  const byYear = new Map<string, number[]>();
  for (const n of numbers) {
    const m = pattern.exec(n);
    expect(m, `${what} number ${n} has the documented format`).not.toBeNull();
    const list = byYear.get((m as RegExpExecArray)[1] as string) ?? [];
    list.push(Number((m as RegExpExecArray)[2]));
    byYear.set((m as RegExpExecArray)[1] as string, list);
  }
  for (const [year, list] of byYear) {
    expect(list.sort((a, b) => a - b), `${what} numbers for ${year} are gap-free`).toEqual(list.map((_, i) => i + 1));
  }
}

export function expectBooksBalance<G extends PaymentGateway>(t: TestBilling<G>, opts: { prefix?: string } = {}): void {
  const s = t.store;
  const report = verifyIntegrity(t.ctx);
  expect(report.findings, "verifyIntegrity findings").toEqual([]);

  const invoices: Invoice[] = s.listInvoices(null, 100_000, null).items;
  const prefix = (opts.prefix ?? t.ctx.options.invoicePrefix).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  gapFree(invoices.filter((i) => i.number !== null).map((i) => i.number as string), new RegExp(`^${prefix}-(\\d{4})-(\\d{6,})$`), "invoice");

  // Every customer, deleted ones included: a deleted customer's ledger and credit notes must still add up.
  const customers: Customer[] = s.db.all("SELECT data FROM customers ORDER BY id").map((r) => JSON.parse(String(r["data"])) as Customer);
  const payments = invoices.flatMap((i) => s.listPaymentsForInvoice(i.id));
  const refunds = invoices.flatMap((i) => s.listRefundsForInvoice(i.id));
  const creditNotes = customers.flatMap((c) => s.listCreditNotesForCustomer(c.id));
  gapFree(creditNotes.map((n) => n.number), /^CN-(\d{4})-(\d{6,})$/, "credit note");
  expect(creditNotes.length, "one credit note per refund").toBe(refunds.length);

  // Gateway charges <-> payment rows
  const fake = fakeOf(t.gateway);
  const succeeded = payments.filter((p) => p.status === "succeeded");
  if (fake) {
    const okCharges = new Map<string, number>();
    for (const c of fake.charges) if (c.result.ok) okCharges.set(c.result.ref, c.amount);
    const recorded = succeeded.filter((p) => !p.gatewayRef.startsWith("manual:"));
    for (const p of recorded) expect(okCharges.get(p.gatewayRef), `payment ${p.id} matches a successful gateway charge`).toBe(p.amount);
    const refsRecorded = recorded.map((p) => p.gatewayRef);
    expect(new Set(refsRecorded).size, "no gateway charge is recorded twice").toBe(refsRecorded.length);
    expect([...okCharges.keys()].sort(), "every successful gateway charge is recorded").toEqual([...refsRecorded].sort());
    const okRefunds = new Map<string, number>();
    for (const r of fake.refunds) if (r.result.ok) okRefunds.set(r.result.ref, r.amount);
    const cardRefunds = refunds.filter((r) => r.gatewayRef !== "balance");
    for (const r of cardRefunds) expect(okRefunds.get(r.gatewayRef), `refund ${r.id} matches a gateway refund`).toBe(r.amount);
    expect(cardRefunds.length, "every successful gateway refund is recorded").toBe(okRefunds.size);
  }

  // Payments -> invoices
  const ledger = customers.flatMap((c) => s.listBalanceEntries(c.id).map((e) => ({ ...e, customer: c })));
  const parked = ledger.filter((e) => e.reason === STALE_PAYMENT_REASON).reduce((sum, e) => sum + e.amount, 0);
  const paidOnInvoices = invoices.reduce((sum, i) => sum + i.amountPaid, 0);
  const brought = succeeded.reduce((sum, p) => sum + p.amount, 0);
  expect(paidOnInvoices + parked, "payments = amounts paid on invoices + payments parked on the balance").toBe(brought);
  for (const p of payments) {
    expect(p.refunded, `payment ${p.id} refunded within its amount`).toBeLessThanOrEqual(p.status === "succeeded" ? p.amount : 0);
  }

  // Ledger entries <-> their causes
  const byId = new Map(invoices.map((i) => [i.id, i]));
  const refundById = new Map(refunds.map((r) => [r.id, r]));
  const paymentById = new Map(payments.map((p) => [p.id, p]));
  for (const e of ledger) {
    const inv = e.ref ? byId.get(e.ref) : undefined;
    switch (e.reason) {
      case "applied to invoice":
        expect(e.amount, `ledger ${e.id}: credit applied to ${e.ref}`).toBe(-(inv?.creditApplied ?? NaN));
        break;
      case "credit from invoice":
        expect(e.amount, `ledger ${e.id}: shortfall of ${e.ref}`).toBe(inv?.balanceCredited);
        break;
      case "invoice voided: credit returned":
        expect(inv?.status).toBe("void");
        expect(e.amount).toBe(inv?.creditApplied);
        break;
      case "invoice voided: credit withdrawn":
        expect(inv?.status).toBe("void");
        expect(e.amount).toBe(-(inv?.balanceCredited ?? NaN));
        break;
      case "refund to balance":
        expect(e.amount, `ledger ${e.id}: refund ${e.ref}`).toBe(refundById.get(e.ref ?? "")?.amount);
        expect(refundById.get(e.ref ?? "")?.gatewayRef).toBe("balance");
        break;
      case STALE_PAYMENT_REASON:
        expect(paymentById.get(e.ref ?? "")?.amount, `ledger ${e.id}: parked payment ${e.ref}`).toBe(e.amount);
        break;
      case "unused time after cancellation":
        expect(e.amount).toBeGreaterThan(0);
        expect(s.getSubscription(e.ref ?? "")?.status).toBe("canceled");
        break;
      default:
        expect(e.ref, `ledger ${e.id} ("${e.reason}") is a manual adjustment`).toBeNull();
    }
  }
  // ...and the other way round: every cause of a balance change has its ledger entry.
  for (const i of invoices) {
    const entries = ledger.filter((e) => e.ref === i.id);
    if (i.creditApplied > 0) expect(entries.filter((e) => e.reason === "applied to invoice"), `${i.id} took credit`).toHaveLength(1);
    if (i.balanceCredited > 0) expect(entries.filter((e) => e.reason === "credit from invoice"), `${i.id} gave credit`).toHaveLength(1);
    if (i.status === "void" && i.creditApplied > 0) expect(entries.filter((e) => e.reason === "invoice voided: credit returned"), `${i.id} voided: credit returned`).toHaveLength(1);
    if (i.status === "void" && i.balanceCredited > 0) expect(entries.filter((e) => e.reason === "invoice voided: credit withdrawn"), `${i.id} voided: credit withdrawn`).toHaveLength(1);
  }
  for (const r of refunds.filter((x) => x.gatewayRef === "balance")) {
    expect(ledger.filter((e) => e.ref === r.id && e.reason === "refund to balance"), `refund ${r.id} to the balance is booked`).toHaveLength(1);
  }
  for (const e of s.listEvents(0, 1_000_000, "subscription.canceled")) {
    const credited = Number(e.data["credited"] ?? 0);
    if (credited > 0) {
      expect(ledger.filter((x) => x.ref === e.subject && x.reason === "unused time after cancellation").map((x) => x.amount), `cancellation credit of ${e.subject} is booked`).toEqual([credited]);
    }
  }
  for (const c of customers) {
    expect(c.balance, `${c.id} balance = its ledger`).toBe(s.listBalanceEntries(c.id).reduce((sum, e) => sum + e.amount, 0));
    expect(c.balance).toBeGreaterThanOrEqual(0);
  }
}
