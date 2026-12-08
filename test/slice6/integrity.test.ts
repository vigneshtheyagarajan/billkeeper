import { describe, expect, it } from "vitest";
import { Billing } from "../../src/billing/engine.js";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";
import { at } from "../fixtures.js";
import { kit } from "./kit.js";

/**
 * The integrity checks for schedules, each on a database damaged on purpose (the way a hand edit, a restore, or a
 * missing index would), and each shown to stay quiet on a healthy database.
 */

const checks = (t: { billing: Billing }) => verifyIntegrity(t.billing.ctx).findings.map((f) => `${f.severity} ${f.check} ${f.subject}`).sort();

describe("schedule checks on damaged databases", () => {
  it("scheduled-change-orphan: a change whose subscription is gone", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { atPeriodEnd: true, quantity: 3 });
    expect(checks(t)).toEqual([]);
    t.store.db.exec("PRAGMA foreign_keys = OFF");
    t.store.db.run("DELETE FROM subscriptions WHERE id = ?", sub);
    expect(checks(t)).toEqual([`error scheduled-change-orphan ${c.id}`]);
  });

  it("scheduled-change-not-applied: marked applied, but the subscription does not show it", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), planId: t.pro, quantity: 3 });
    await t.run(at(2025, 2, 14));
    expect(checks(t)).toEqual([]);
    const s = t.store.requireSubscription(sub);
    t.store.putSubscription({ ...s, planId: t.basic, version: s.version + 1 }); // a hand edit, no event
    expect(checks(t)).toEqual([`error scheduled-change-not-applied ${c.id}`]);
    expect(verifyIntegrity(t.billing.ctx).findings[0]!.message).toContain(`plan ${t.pro}, but the subscription is on ${t.basic}`);
  });

  it("...but a later immediate change of that field is not a finding", async () => {
    const t = kit();
    const sub = await t.subscribe();
    t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), planId: t.pro, quantity: 3 });
    await t.run(at(2025, 2, 14));
    t.clock.set(at(2025, 2, 20));
    await t.billing.changeSubscription(sub, { planId: t.basic });
    expect(checks(t)).toEqual([]);
  });

  it("scheduled-change-overdue: able to apply for more than an hour, still pending (a warning)", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), quantity: 3 });
    t.clock.set(at(2025, 2, 14) + 30 * 60_000);
    expect(checks(t)).toEqual([]); // within the grace period: the run may not have come round yet
    t.clock.set(at(2025, 2, 16));
    expect(checks(t)).toEqual([`warning scheduled-change-overdue ${c.id}`]);
    await t.run(at(2025, 2, 16));
    expect(checks(t)).toEqual([]);
  });

  it("...nor one held while past due, in the hour after a payment reactivated the subscription", async () => {
    const t = kit();
    const sub = await t.subscribe();
    t.gateway.decline(t.customer.id, "insufficient_funds");
    await t.run(at(2025, 2, 28)); // past due
    t.clock.set(at(2025, 3, 1));
    const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 3, 2), quantity: 3 });
    t.gateway.accept(t.customer.id);
    await t.run(at(2025, 3, 10)); // the retry pays and reactivates, after this run's apply step
    expect(t.store.requireSubscription(sub).status).toBe("active");
    expect(t.store.requireScheduledChange(c.id).status).toBe("pending");
    expect(checks(t)).toEqual([]); // able to apply only since the payment, minutes ago
    t.clock.set(at(2025, 3, 10) + 2 * 3_600_000);
    expect(checks(t)).toEqual([`warning scheduled-change-overdue ${c.id}`]); // two hours later, the run should have come
    await t.run(at(2025, 3, 10) + 2 * 3_600_000);
    expect(checks(t)).toEqual([]);
  });

  it("...but a change held by a paused subscription is not overdue", async () => {
    const t = kit();
    const sub = await t.subscribe();
    t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), quantity: 3 });
    t.clock.set(at(2025, 2, 10));
    t.billing.pauseSubscription(sub, {});
    t.clock.set(at(2025, 3, 20));
    expect(checks(t)).toEqual([]);
  });

  it("scheduled-change-same-instant: two pending changes at one instant (the unique index was dropped)", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const a = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), quantity: 3 });
    t.store.db.exec("DROP INDEX scheduled_changes_pending");
    const b = { ...a, id: "sch_secondsameinstant", action: { ...a.action, quantity: 4 } as typeof a.action };
    t.store.insertScheduledChange(b);
    expect(checks(t)).toEqual([`error scheduled-change-same-instant ${sub}`, `warning scheduled-change-events ${b.id}`]);
  });

  it("pending-change-on-ended-subscription: a change left pending on a canceled subscription", async () => {
    const t = kit();
    const sub = await t.subscribe();
    t.billing.scheduleChange(sub, { atPeriodEnd: true, quantity: 3 });
    const s = t.store.requireSubscription(sub);
    t.store.putSubscription({ ...s, status: "canceled", endedAt: at(2025, 2, 5), canceledAt: at(2025, 2, 5), version: s.version + 1 });
    expect(checks(t)).toEqual([`error pending-change-on-ended-subscription ${sub}`]);
  });

  it("scheduled-change-after-end: applied for a date after the subscription ended", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 14), quantity: 3 });
    await t.run(at(2025, 2, 14));
    const s = t.store.requireSubscription(sub);
    t.store.putSubscription({ ...s, status: "canceled", endedAt: at(2025, 2, 10), canceledAt: at(2025, 2, 10), version: s.version + 1 });
    expect(checks(t)).toEqual([`error scheduled-change-after-end ${c.id}`]);
  });

  it("scheduled-change-renewal-moved: tied to a renewal the subscription no longer has, still pending", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { atPeriodEnd: true, quantity: 3 });
    expect(checks(t)).toEqual([]);
    const s = t.store.requireSubscription(sub);
    t.store.putSubscription({ ...s, anchor: at(2025, 2, 10), currentPeriodStart: at(2025, 2, 10), currentPeriodEnd: at(2025, 3, 10), version: s.version + 1 });
    expect(checks(t)).toEqual([`error scheduled-change-renewal-moved ${c.id}`]);
  });

  it("scheduled-change-events: the table and the events disagree (a hand edit of the status)", async () => {
    const t = kit();
    const sub = await t.subscribe();
    const c = t.billing.scheduleChange(sub, { effectiveAt: at(2025, 2, 20), quantity: 3 });
    t.store.db.run("UPDATE scheduled_changes SET status = 'skipped', settled_at = ?, data = json_set(data, '$.status', 'skipped', '$.settledAt', ?) WHERE id = ?", at(2025, 2, 1), at(2025, 2, 1), c.id);
    const s = t.store.requireSubscription(sub);
    t.store.putSubscription({ ...s, version: s.version + 1 }); // recompute due_at, as the engine would
    expect(checks(t)).toEqual([`warning scheduled-change-events ${c.id}`]);
  });
});

describe("invoice-number gaps, whatever the prefix", () => {
  const PREFIXES = ["INV", "ACME-EU", "inv", "F1", "Rechnung 2025", "A-2024"];

  for (const prefix of PREFIXES) {
    it(`prefix "${prefix}": no finding when gap-free, a gap when one number is missing`, async () => {
      const clock = new ManualClock(at(2025, 1, 31));
      const b = new Billing(Store.open(), new FakeGateway(), clock, { invoicePrefix: prefix });
      const plan = b.createPlan({ name: "P", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 1000 } });
      for (const email of ["a@example.com", "b@example.com", "c@example.com"]) {
        const c = b.createCustomer({ email, name: email });
        await b.createSubscription({ customerId: c.id, planId: plan.id });
      }
      const numbers = b.store.listInvoices(null, 10, null).items.map((i) => i.number).sort();
      expect(numbers).toEqual([1, 2, 3].map((n) => `${prefix}-2025-00000${n}`));
      expect(verifyIntegrity(b.ctx).findings).toEqual([]);
      const last = b.store.findInvoiceByNumber(`${prefix}-2025-000003`)!;
      b.store.putInvoice({ ...last, number: `${prefix}-2025-000004` }); // number 3 is now missing
      expect(verifyIntegrity(b.ctx).findings).toEqual([expect.objectContaining({ check: "invoice-number-gap", subject: "2025", message: "expected number 3, found 4" })]);
    });
  }

  it("a prefix changed during the year continues the same sequence: no gap; a missing number is still found", async () => {
    const path = ":memory:";
    const clock = new ManualClock(at(2025, 1, 31));
    const store = Store.open(path);
    const first = new Billing(store, new FakeGateway(), clock, { invoicePrefix: "OLD" });
    const plan = first.createPlan({ name: "P", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 1000 } });
    const c1 = first.createCustomer({ email: "one@example.com", name: "One" });
    await first.createSubscription({ customerId: c1.id, planId: plan.id });
    const second = new Billing(store, new FakeGateway(), clock, { invoicePrefix: "NEW-2" });
    const c2 = second.createCustomer({ email: "two@example.com", name: "Two" });
    await second.createSubscription({ customerId: c2.id, planId: plan.id });
    await second.createSubscription({ customerId: c2.id, planId: plan.id });
    expect(store.listInvoices(null, 10, null).items.map((i) => i.number).sort()).toEqual(["NEW-2-2025-000002", "NEW-2-2025-000003", "OLD-2025-000001"]);
    expect(verifyIntegrity(second.ctx).findings).toEqual([]);
    const three = store.findInvoiceByNumber("NEW-2-2025-000003")!;
    store.putInvoice({ ...three, number: "NEW-2-2025-000004" }); // number 3 is now missing
    expect(verifyIntegrity(second.ctx).findings.map((f) => f.check)).toEqual(["invoice-number-gap"]);
  });
});
