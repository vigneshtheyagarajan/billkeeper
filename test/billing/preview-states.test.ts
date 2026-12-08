import { describe, expect, it } from "vitest";
import { at } from "../fixtures.js";
import { invoicesOf, money, newEngine, runAt } from "./helpers.js";

const MONTH = { unit: "month", count: 1 } as const;

function setup() {
  const t = newEngine(at(2025, 1, 31));
  const basic = t.billing.createPlan({ name: "Basic", currency: "USD", interval: MONTH, pricing: { model: "flat", amount: 3000 } });
  const yearly = t.billing.createPlan({ name: "Yearly", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "flat", amount: 30000 } });
  const metered = t.billing.createPlan({
    name: "Metered", currency: "USD", interval: MONTH, pricing: { model: "flat", amount: 1000 },
    usage: { meter: "calls", aggregation: "sum", includedUnits: 0, pricing: { model: "per_unit", unitAmount: 2 } },
  });
  const customer = t.billing.createCustomer({ email: "states@example.com", name: "States" });
  return { ...t, basic, yearly, metered, customer };
}

describe("the preview in the states slice 3 did not cover", () => {
  it("an unpaid subscription with a held interval change: the invoice it gets once its invoices are paid", async () => {
    const t = setup();
    const { subscription } = await t.billing.createSubscription({ customerId: t.customer.id, planId: t.basic.id });
    t.gateway.decline(t.customer.id, "insufficient_funds");
    for (const d of [at(2025, 2, 28), at(2025, 3, 1), at(2025, 3, 4), at(2025, 3, 9), at(2025, 3, 16)]) await runAt(t, d);
    expect(t.store.requireSubscription(subscription.id).status).toBe("unpaid");
    t.clock.set(at(2025, 3, 17));
    t.billing.scheduleChange(subscription.id, { effectiveAt: at(2025, 3, 20), planId: t.yearly.id });
    const preview = t.billing.previewNextInvoice(subscription.id);
    t.gateway.accept(t.customer.id);
    for (const i of invoicesOf(t, subscription.id)) if (i.status === "uncollectible" || i.status === "open") t.billing.payManually(i.id, "wire");
    await runAt(t, at(2025, 3, 20));
    const real = invoicesOf(t, subscription.id).find((i) => i.periodStart === at(2025, 3, 20))!;
    expect(money(preview)).toEqual(money(real));
    // 11 of March's 31 days were paid and unused: 3000 x 11/31 = 1064.5 -> 1065 credited against the year.
    expect(preview.lines.map((l) => [l.kind, l.amount])).toEqual([["proration_credit", -1065], ["subscription", 30000]]);
  });

  it("a scheduled cancellation mid-period: the final usage invoice it will get", async () => {
    const t = setup();
    const { subscription } = await t.billing.createSubscription({ customerId: t.customer.id, planId: t.metered.id });
    t.billing.recordUsage(subscription.id, { meter: "calls", quantity: 40, idempotencyKey: "u" });
    t.billing.scheduleChange(subscription.id, { effectiveAt: at(2025, 2, 14), cancel: true });
    const preview = t.billing.previewNextInvoice(subscription.id);
    await runAt(t, at(2025, 2, 14));
    const real = invoicesOf(t, subscription.id).at(-1)!;
    expect(money(preview)).toEqual(money(real));
    expect(preview.lines.map((l) => [l.kind, l.amount])).toEqual([["usage", 80]]);
  });

  it("a late preview where one step re-anchors and renews: the re-anchoring invoice comes first (12 times, ids are random)", async () => {
    for (let k = 0; k < 12; k++) {
      const t = setup();
      const quarterly = t.billing.createPlan({ name: "Quarterly", currency: "USD", interval: { unit: "month", count: 3 }, pricing: { model: "flat", amount: 9000 } });
      const { subscription } = await t.billing.createSubscription({ customerId: t.customer.id, planId: quarterly.id });
      t.billing.scheduleChange(subscription.id, { effectiveAt: at(2025, 2, 14), planId: t.basic.id });
      t.clock.set(at(2025, 4, 1)); // no run since: the switch (14 Feb) and the first monthly renewal (14 Mar) are both behind
      const preview = t.billing.previewNextInvoice(subscription.id);
      expect([preview.periodStart, preview.periodEnd]).toEqual([at(2025, 2, 14), at(2025, 3, 14)]);
      await runAt(t, at(2025, 4, 1));
      const real = invoicesOf(t, subscription.id).find((i) => i.periodStart === at(2025, 2, 14))!;
      expect(money(preview)).toEqual(money(real));
    }
  });
});
