import { Billing } from "../../src/billing/engine.js";
import type { Invoice } from "../../src/core/invoice.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";

/** A fresh in-memory engine with a manual clock and a fake gateway that accepts every charge. */
export function newEngine(start: number) {
  const clock = new ManualClock(start);
  const gateway = new FakeGateway();
  const store = Store.open();
  const billing = new Billing(store, gateway, clock);
  return { clock, gateway, store, billing };
}

export type Engine = ReturnType<typeof newEngine>;

/** Set the clock and run the billing run, as a scheduler would at that moment. */
export async function runAt(t: Engine, when: number) {
  t.clock.set(when);
  const r = await t.billing.runDue();
  if (r.errors.length > 0) throw new Error(`run at ${new Date(when).toISOString()} failed: ${JSON.stringify(r.errors)}`);
  return r;
}

/** A subscription's invoices in number order (numbers are gap-free and follow issue order). */
export function invoicesOf(t: Engine, subscriptionId: string): Invoice[] {
  return t.store.listInvoicesForSubscription(subscriptionId).sort((a, b) => String(a.number).localeCompare(String(b.number)));
}

/** Everything about an invoice's money, as it was when issued (before any payment), without ids and numbers. */
export function money(i: Invoice) {
  return {
    currency: i.currency,
    periodStart: i.periodStart,
    periodEnd: i.periodEnd,
    lines: i.lines.map((l) => ({
      kind: l.kind,
      description: l.description,
      quantity: l.quantity,
      unitAmount: l.unitAmount,
      amount: l.amount,
      discountAmount: l.discountAmount,
      taxAmount: l.taxAmount,
      planId: l.planId,
      periodStart: l.periodStart,
      periodEnd: l.periodEnd,
    })),
    subtotal: i.subtotal,
    discountTotal: i.discountTotal,
    couponId: i.couponId,
    taxExclusive: i.taxExclusive,
    taxInclusive: i.taxInclusive,
    total: i.total,
    balanceCredited: i.balanceCredited,
    creditApplied: i.creditApplied,
    amountDue: i.amountDue,
  };
}

/** Fingerprint of everything a read must not change. */
export function stateOf(t: Engine, subscriptionId: string, customerId: string) {
  return {
    events: t.store.lastEventSeq(),
    invoices: t.store.listInvoicesForCustomer(customerId).length,
    balance: t.store.requireCustomer(customerId).balance,
    ledger: t.store.listBalanceEntries(customerId).length,
    subscription: t.store.requireSubscription(subscriptionId),
    changes: t.store.listScheduledChanges(subscriptionId),
    redemption: t.store.getRedemption(subscriptionId) ?? null,
    dueAt: t.store.storedDueAt(subscriptionId),
    sequences: t.store.db.all("SELECT name, value FROM sequences ORDER BY name"),
  };
}
