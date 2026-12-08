import { describe, expect, it } from "vitest";
import { DAY } from "../../src/util/clock.js";
import { at } from "../fixtures.js";
import { invoicesOf, newEngine, runAt } from "./helpers.js";

const MONTH = { unit: "month", count: 1 } as const;

function setup() {
  const t = newEngine(at(2025, 1, 31));
  const plan = t.billing.createPlan({ name: "Basic", currency: "USD", interval: MONTH, pricing: { model: "flat", amount: 3000 } });
  const failing = t.billing.createCustomer({ email: "failing@example.com", name: "Failing" });
  const healthy = t.billing.createCustomer({ email: "healthy@example.com", name: "Healthy" });
  return { ...t, plan, failing, healthy };
}

describe("dunning gives up on an invoice of a paused subscription", () => {
  it("the run completes, the subscription stays paused, the invoice is uncollectible, and others are still charged", async () => {
    const t = setup();
    const { subscription } = await t.billing.createSubscription({ customerId: t.failing.id, planId: t.plan.id });
    t.gateway.decline(t.failing.id, "insufficient_funds");
    await runAt(t, at(2025, 2, 28)); // the renewal fails: past due, retries in 1, 3, 5 and 7 days
    t.billing.pauseSubscription(subscription.id, {});
    t.clock.set(at(2025, 3, 10));
    const { subscription: other } = await t.billing.createSubscription({ customerId: t.healthy.id, planId: t.plan.id });
    // Runs every two days from 12 Mar; each retry waits 1, 3, 5, then 7 days after the attempt before it, so the last
    // attempt fails around the end of March and dunning gives up. The healthy renewal is on 10 Apr.
    let when = at(2025, 3, 10);
    for (let i = 0; i < 15; i++) await runAt(t, (when += 2 * DAY));
    const failed = invoicesOf(t, subscription.id).at(-1)!;
    expect(failed.status).toBe("uncollectible");
    expect(t.store.requireSubscription(subscription.id).status).toBe("paused");
    await runAt(t, at(2025, 4, 10));
    expect(invoicesOf(t, other.id).map((i) => i.status)).toEqual(["paid", "paid"]);
  });
});

describe("one invoice that cannot be recorded", () => {
  it("does not stop the run from collecting the others", async () => {
    const t = setup();
    const a = await t.billing.createSubscription({ customerId: t.failing.id, planId: t.plan.id });
    const b = await t.billing.createSubscription({ customerId: t.healthy.id, planId: t.plan.id });
    t.clock.set(at(2025, 2, 28));
    const put = t.store.putPayment.bind(t.store);
    t.store.putPayment = (p) => {
      if (p.customerId === t.failing.id && p.createdAt === at(2025, 2, 28)) throw new Error("disk full");
      put(p);
    };
    const run = await t.billing.runDue();
    expect(run.collected.map((c) => c.outcome).sort()).toEqual(["error", "paid"]);
    expect(invoicesOf(t, b.subscription.id).at(-1)!.status).toBe("paid");
    expect(invoicesOf(t, a.subscription.id).at(-1)!.status).toBe("open"); // left for the next run, same attempt key
  });
});
