import { describe, expect, it } from "vitest";
import { DAY } from "../../src/util/clock.js";
import { at } from "../fixtures.js";
import { engine } from "./kit.js";

/**
 * Found by the forecast's randomized test (seeds 143 and 181 of 200): dunning with the final action "pause" giving up
 * on an invoice of a subscription that is already paused (or unpaid) failed to record the last retry. The invoice was
 * then retried with the same key on every run, and the subscription was paused again as soon as it was resumed.
 */

function setup() {
  const e = engine(at(2025, 1, 31));
  const plan = e.billing.createPlan({ name: "Seats", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
  const customer = e.billing.createCustomer({ email: "p@example.com", name: "P" });
  return { ...e, plan, customer };
}

describe("dunning's final action 'pause' on a subscription that cannot be paused again", () => {
  it("already paused: the invoice becomes uncollectible, the subscription stays paused, and resuming it sticks", async () => {
    const s = setup();
    s.billing.setDunningPolicy({ retryDays: [1], finalAction: "pause" });
    const sub = (await s.billing.createSubscription({ customerId: s.customer.id, planId: s.plan.id, quantity: 2 })).subscription;
    s.gateway.declined.add(s.customer.id);
    s.clock.set(at(2025, 2, 28));
    await s.billing.runDue(); // the renewal fails: past due, one retry a day later
    expect(s.store.requireSubscription(sub.id).status).toBe("past_due");
    s.billing.pauseSubscription(sub.id, { resumesAt: at(2025, 3, 5) });
    const seq = s.store.lastEventSeq();

    s.clock.set(at(2025, 3, 1));
    const run = await s.billing.runDue();
    expect(run.collected.map((c) => c.outcome)).toEqual(["gave_up"]);
    expect(s.store.listInvoicesForSubscription(sub.id).filter((i) => i.status === "open")).toEqual([]);
    expect(s.store.requireSubscription(sub.id).status).toBe("paused");
    // Nothing changed, so no second subscription.paused event.
    expect(s.store.listEvents(seq, 100).map((e) => e.type)).toEqual(["payment.failed", "invoice.payment_failed", "invoice.uncollectible"]);

    s.gateway.declined.delete(s.customer.id);
    s.clock.set(at(2025, 3, 5));
    await s.billing.runDue();
    s.clock.advance(DAY);
    await s.billing.runDue();
    expect(s.store.requireSubscription(sub.id).status).toBe("active");
  });

  it("unpaid: it stays unpaid and the invoice becomes uncollectible", async () => {
    const s = setup();
    s.billing.setDunningPolicy({ retryDays: [5], finalAction: "mark_unpaid" });
    const sub = (await s.billing.createSubscription({ customerId: s.customer.id, planId: s.plan.id, quantity: 2 })).subscription;
    s.gateway.declined.add(s.customer.id);
    s.clock.set(at(2025, 2, 28));
    await s.billing.runDue(); // renewal invoice fails, retry on 5 March
    s.clock.set(at(2025, 3, 2));
    await s.billing.changeSubscription(sub.id, { quantity: 4 }); // a proration invoice, charged by the next run
    await s.billing.runDue(); // it fails too: retry on 7 March
    s.clock.set(at(2025, 3, 5));
    await s.billing.runDue(); // the renewal invoice gives up: unpaid
    expect(s.store.requireSubscription(sub.id).status).toBe("unpaid");
    s.billing.setDunningPolicy({ retryDays: [5], finalAction: "pause" });

    s.clock.set(at(2025, 3, 7));
    const run = await s.billing.runDue();
    expect(run.collected.map((c) => c.outcome)).toEqual(["gave_up"]);
    expect(s.store.requireSubscription(sub.id).status).toBe("unpaid");
    expect(s.store.listInvoicesForSubscription(sub.id).filter((i) => i.status === "open")).toEqual([]);
  });
});
