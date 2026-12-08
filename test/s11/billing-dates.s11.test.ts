/**
 * Slice 11 (final checks, part 1), item 2: the two calendar facts of docs/money-and-time.md, end to end through the
 * engine. test/core/time.test.ts pins the same dates on `boundary` itself; here each renewal is a real invoice issued
 * by a billing run on that date. Dates are UTC; the suite runs in Pacific/Chatham, so a local-date slip would show.
 */
import { describe, expect, it } from "vitest";
import { isoOf, useBilling } from "../helpers/index.js";

const day = (ms: number | null) => isoOf(ms as number).slice(0, 10);

/** Runs billing at each period end `renewals` times; returns the periods of the renewal invoices and when each was issued. */
async function renewals(start: string, plan: Record<string, unknown>, count: number) {
  const t = useBilling({ start });
  const { subscription } = await t.subscribe({ plan });
  for (let i = 0; i < count; i++) {
    t.at(t.store.requireSubscription(subscription.id).currentPeriodEnd);
    await t.run();
  }
  const invoices = t.store.listInvoicesForSubscription(subscription.id);
  t.expectHealthy();
  return invoices.map((inv) => ({ issued: day(inv.createdAt), periodStart: day(inv.periodStart), periodEnd: day(inv.periodEnd) }));
}

describe("billing dates on month ends and leap days", () => {
  it("a monthly subscription anchored on 31 January bills on 28 February, 31 March and 30 April", async () => {
    const invoices = await renewals("2026-01-31T10:00:00Z", {}, 3);
    expect(invoices).toEqual([
      { issued: "2026-01-31", periodStart: "2026-01-31", periodEnd: "2026-02-28" },
      { issued: "2026-02-28", periodStart: "2026-02-28", periodEnd: "2026-03-31" },
      { issued: "2026-03-31", periodStart: "2026-03-31", periodEnd: "2026-04-30" },
      { issued: "2026-04-30", periodStart: "2026-04-30", periodEnd: "2026-05-31" },
    ]);
  });

  it("a yearly subscription anchored on 29 February 2024 bills on 28 February 2025 and on 29 February 2028", async () => {
    const invoices = await renewals("2024-02-29T12:00:00Z", { interval: { unit: "year", count: 1 } }, 4);
    expect(invoices.map((i) => i.issued)).toEqual(["2024-02-29", "2025-02-28", "2026-02-28", "2027-02-28", "2028-02-29"]);
    expect(invoices.at(-1)).toEqual({ issued: "2028-02-29", periodStart: "2028-02-29", periodEnd: "2029-02-28" });
  });
});
