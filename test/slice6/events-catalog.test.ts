import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ADVICE } from "../../src/billing/integrity-advice.js";
import { reverseReplayCredit } from "../../src/billing/remediation.js";
import { EVENT_TYPES } from "../../src/core/events.js";
import { DAY } from "../../src/util/clock.js";
import { at } from "../fixtures.js";
import { COMMON_FIELDS, kit } from "./kit.js";

/**
 * Every event kind Billkeeper has, produced by one flow through the engine, and the docs kept in step with the code:
 * docs/events.md lists every kind with the test that covers it, and docs/integrity.md every check with what to do.
 */

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

/** Every event kind, by name, so each is checked (and docs/events.md can point here for it). */
const EVERY_KIND = [
  "customer.created", "customer.updated", "customer.deleted", "customer.balance_adjusted",
  "plan.created", "plan.updated", "coupon.created", "coupon.deactivated", "tax_rate.created",
  "subscription.created", "subscription.trial_ended", "subscription.renewed", "subscription.plan_changed", "subscription.quantity_changed",
  "subscription.paused", "subscription.resumed", "subscription.cancel_scheduled", "subscription.cancel_unscheduled", "subscription.canceled",
  "subscription.past_due", "subscription.unpaid", "subscription.reactivated", "subscription.coupon_applied", "subscription.coupon_removed",
  "subscription.change_scheduled", "subscription.scheduled_change_applied", "subscription.scheduled_change_skipped", "subscription.scheduled_change_canceled",
  "invoice.created", "invoice.finalized", "invoice.paid", "invoice.payment_failed", "invoice.voided", "invoice.uncollectible",
  "payment.succeeded", "payment.failed", "payment.duplicate_reversed", "refund.created", "credit_note.created", "usage.recorded",
] as const;

describe("every event kind", () => {
  it("is produced by the engine (one flow through everything a real account goes through)", async () => {
    const t = kit();
    const b = t.billing;
    b.createTaxRate({ name: "VAT", country: "DE", percent: "19" }); // tax_rate.created
    b.updateCustomer(t.customer.id, { name: "Kit K." }); // customer.updated
    b.updatePlan(t.basic, { name: "Basic 2" }); // plan.updated
    const spare = b.createCoupon({ code: "SPARE", kind: "percent", percentOff: "5", duration: "once" });
    b.deactivateCoupon(spare.id); // coupon.deactivated
    const metered = b.createPlan({
      name: "Metered", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 100 },
      usage: { meter: "calls", aggregation: "sum", includedUnits: 0, pricing: { model: "per_unit", unitAmount: 1 } },
    }).id;
    const main = await t.subscribe(t.basic, { trialDays: 3, couponCode: "SAVE20" }); // subscription.created, coupon_applied
    const usage = await t.subscribe(metered);
    b.recordUsage(usage, { meter: "calls", quantity: 10, idempotencyKey: "u" }); // usage.recorded
    await t.run(at(2025, 2, 3)); // trial_ended, invoice.created/finalized, payment.succeeded, invoice.paid
    await t.run(at(2025, 3, 3)); // renewed
    await b.changeSubscription(main, { planId: t.pro, quantity: 3 }); // plan_changed, quantity_changed
    b.cancelSubscription(main, { atPeriodEnd: true }); // cancel_scheduled
    b.undoCancel(main); // cancel_unscheduled
    t.clock.advance(3_600_000); // pausing and resuming in the very millisecond a period began is refused (docs/money-and-time.md)
    b.pauseSubscription(main, {}); // paused
    await b.resumeSubscription(main); // resumed
    b.scheduleChange(main, { effectiveAt: t.clock.now() + DAY, removeCoupon: true }); // change_scheduled
    const skip = b.scheduleChange(main, { effectiveAt: t.clock.now() + 2 * DAY, planId: t.yearly });
    b.cancelScheduledChange(main, b.scheduleChange(main, { effectiveAt: t.clock.now() + 3 * DAY, quantity: 9 }).id); // scheduled_change_canceled
    b.updatePlan(t.yearly, { active: false });
    await t.run(t.clock.now() + 2 * DAY + 1); // scheduled_change_applied, coupon_removed, scheduled_change_skipped
    expect(t.store.requireScheduledChange(skip.id).status).toBe("skipped");
    const paid = t.store.listInvoicesForSubscription(main).find((i) => i.status === "paid" && i.amountPaid > 0)!;
    const payment = t.store.listPaymentsForInvoice(paid.id)[0]!;
    await b.refundPayment({ paymentId: payment.id, amount: 100 }); // refund.created, credit_note.created
    b.adjustBalance(t.customer.id, 50, "goodwill"); // customer.balance_adjusted
    // Dunning: payment.failed, invoice.payment_failed, past_due, then uncollectible and unpaid; paid by hand: reactivated.
    b.setDunningPolicy({ retryDays: [1], finalAction: "mark_unpaid" });
    t.gateway.decline(t.customer.id, "insufficient_funds");
    const renewalDay = t.store.requireSubscription(main).currentPeriodEnd;
    await t.run(renewalDay);
    await t.run(renewalDay + 2 * DAY);
    const unpaid = t.store.listInvoicesForSubscription(main).find((i) => i.status === "uncollectible")!;
    b.payManually(unpaid.id, "wire"); // reactivated
    // invoice.voided: a fresh open invoice, voided.
    const extra = (await b.createSubscription({ customerId: t.customer.id, planId: t.basic })).invoice!;
    b.voidInvoice(extra.id);
    t.gateway.accept(t.customer.id);
    b.cancelSubscription(main, { atPeriodEnd: false }); // canceled
    // payment.duplicate_reversed: the trace of the 0.1.0 replay bug, reversed.
    const dup = { ...payment, id: "pay_catalogduplicate", refunded: 0 };
    t.store.putPayment(dup);
    t.store.adjustBalance(dup.customerId, dup.amount, "payment received for an invoice that was closed meanwhile", dup.id, t.clock.now());
    reverseReplayCredit(b.ctx, dup.id, "catalog");
    // customer.deleted: a customer with nothing live.
    b.deleteCustomer(b.createCustomer({ email: "gone@example.com", name: "Gone" }).id);
    const seen = new Set(t.events().map((e) => e.type));
    for (const kind of EVERY_KIND) expect(seen.has(kind), `${kind} was produced`).toBe(true);
    // The list above is complete: a new kind added to the code without a test here fails this line.
    expect([...EVERY_KIND].sort()).toEqual([...EVENT_TYPES].sort());
  });
});

describe("the docs follow the code", () => {
  const events = read("../../docs/events.md");

  it("docs/events.md has one row per event kind, naming a test that mentions that kind", () => {
    const rows = [...events.matchAll(/^\| `([a-z_]+\.[a-z_]+)` \|.*\| (.+) \|$/gm)].map((m) => ({ type: m[1] as string, tests: (m[2] as string).match(/test\/[\w/.-]+\.test\.ts/g) ?? [] }));
    expect(rows.map((r) => r.type).sort()).toEqual([...EVENT_TYPES].sort());
    for (const r of rows) {
      expect(r.tests.length, `${r.type} names a test`).toBeGreaterThan(0);
      for (const file of r.tests) expect(read(`../../${file}`), `${file} mentions ${r.type}`).toContain(r.type);
    }
  });

  it("docs/events.md lists exactly the payload fields the scheduled-change events carry", () => {
    const section = events.slice(events.indexOf("## Scheduled-change payloads"), events.indexOf("## Every event kind"));
    const documented = [...section.matchAll(/^\| `([a-zA-Z]+)` \|/gm)].map((m) => m[1]);
    expect(documented).toEqual([...COMMON_FIELDS, "timing", "at", "reason", "cause"]);
  });

  it("every check the integrity code can raise has advice, and a row in docs/integrity.md", () => {
    const source = read("../../src/billing/integrity.ts");
    const raised = [...new Set([...source.matchAll(/bad\("([a-z-]+)"/g)].map((m) => m[1] as string))].sort();
    expect(raised.length).toBeGreaterThan(20);
    expect(Object.keys(ADVICE).sort()).toEqual(raised);
    const doc = read("../../docs/integrity.md");
    const rows = [...doc.matchAll(/^\| `([a-z-]+)` \| (error|warning) \|/gm)].map((m) => [m[1], m[2]]);
    expect(rows.map((r) => r[0]).sort()).toEqual(raised);
    for (const [check, severity] of rows) expect(severity, check).toBe(ADVICE[check as string]!.severity);
  });
});
