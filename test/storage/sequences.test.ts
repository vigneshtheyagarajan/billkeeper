/**
 * Gap-free numbering (README "Invoices: numbered without gaps"; store.nextSequence: "must be called inside the
 * transaction that uses the number"). Invoice numbers come from the sequence `invoice:<year>` and credit notes from
 * `credit_note:<year>`; the invoice prefix is only formatting.
 */
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it, onTestFinished } from "vitest";
import { issue } from "../../src/billing/invoicing.js";
import { Store } from "../../src/storage/store.js";
import { StateError } from "../../src/util/errors.js";
import { makeBilling, runJsonWorker, useBilling, useTempDir } from "../helpers/index.js";

function openStore(path = ":memory:"): Store {
  const s = Store.open(path);
  onTestFinished(() => s.close());
  return s;
}

describe("nextSequence", () => {
  it("counts 1, 2, 3 for each name independently", () => {
    const s = openStore();
    const take = (name: string) => s.tx(() => s.nextSequence(name));
    expect([take("invoice:2026"), take("invoice:2026"), take("invoice:2027"), take("credit_note:2026"), take("invoice:2026")]).toEqual([1, 2, 1, 1, 3]);
  });

  it("only works inside a transaction", () => {
    const s = openStore();
    expect(() => s.nextSequence("invoice:2026")).toThrow(StateError);
    expect(s.tx(() => s.nextSequence("invoice:2026"))).toBe(1); // the refused call did not use up a number
  });

  it("gives a number back when the transaction that took it rolls back, so no gap appears", () => {
    const s = openStore();
    s.tx(() => s.nextSequence("invoice:2026"));
    expect(() => s.tx(() => {
      s.nextSequence("invoice:2026");
      throw new Error("issuing failed");
    })).toThrow("issuing failed");
    expect(s.tx(() => s.nextSequence("invoice:2026"))).toBe(2);
  });

  it("gives a number back when only the inner step that took it rolls back", () => {
    const s = openStore();
    const got = s.tx(() => {
      const first = s.nextSequence("n");
      try {
        s.tx(() => {
          s.nextSequence("n");
          throw new Error("inner");
        });
      } catch {
        /* the outer transaction carries on */
      }
      return [first, s.nextSequence("n")];
    });
    expect(got).toEqual([1, 2]);
  });

  it("never leaves a gap or a repeat, whatever mix of commits and rollbacks happens (property)", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.boolean(), fc.integer({ min: 1, max: 3 })), { maxLength: 40 }), (plan) => {
        const s = Store.open();
        try {
          const committed: number[] = [];
          for (const [commit, takes] of plan) {
            try {
              s.tx(() => {
                const got = Array.from({ length: takes }, () => s.nextSequence("x"));
                if (!commit) throw new Error("roll back");
                committed.push(...got);
              });
            } catch {
              /* rolled back on purpose */
            }
          }
          expect(committed).toEqual(committed.map((_, i) => i + 1));
        } finally {
          s.close();
        }
      }),
      { numRuns: 100 },
    );
  });

  it("hands out unique, gap-free numbers to four processes writing to the same file at once", async () => {
    const path = join(useTempDir(), "seq.db");
    Store.open(path).close(); // create the schema before the workers race
    const perWorker = 150;
    const results = await Promise.all([1, 2, 3, 4].map(() => runJsonWorker<number[]>("sequence.ts", [path, "invoice:2026", String(perWorker)])));
    for (const r of results) expect(r).toEqual([...r].sort((a, b) => a - b)); // each process sees its own numbers rise
    const all = results.flat().sort((a, b) => a - b);
    expect(all).toEqual(Array.from({ length: 4 * perWorker }, (_, i) => i + 1));
  }, 60_000);
});

describe("invoice numbers", () => {
  it("are gap-free even when issuing an invoice fails after it took a number", async () => {
    const t = useBilling({ start: "2026-03-01T00:00:00Z" });
    const { customer, subscription } = await t.subscribe();
    expect(t.store.listInvoicesForCustomer(customer.id)[0]?.number).toBe("INV-2026-000001");
    // Issuing a second invoice for the same period takes number 2, then hits the one-invoice-per-period rule.
    expect(() => t.store.tx(() => issue(t.ctx, {
      customer: t.store.requireCustomer(customer.id), subscription, currency: "USD",
      lines: [{ kind: "subscription", description: "again", quantity: 1, unitAmount: 1000, amount: 1000 }],
      periodStart: subscription.currentPeriodStart, periodEnd: subscription.currentPeriodEnd, applyCoupon: false,
    }))).toThrow(/already been invoiced/);
    t.advanceDays(31);
    await t.run();
    expect(t.store.listInvoicesForCustomer(customer.id).map((i) => i.number)).toEqual(["INV-2026-000001", "INV-2026-000002"]);
    t.expectHealthy();
  });

  it("start again at 1 each calendar year (UTC)", async () => {
    const t = useBilling({ start: "2026-12-31T23:59:00Z" });
    const { customer } = await t.subscribe({ plan: { interval: { unit: "day", count: 1 } } });
    t.at("2027-01-01T23:59:00Z"); // the daily period that started at 23:59 on 31 December ends here
    await t.run();
    expect(t.store.listInvoicesForCustomer(customer.id).map((i) => i.number)).toEqual(["INV-2026-000001", "INV-2027-000001"]);
  });

  it("continue the year's count when the prefix changes (the prefix is formatting, the sequence is per year)", async () => {
    const dir = useTempDir();
    const path = join(dir, "billing.db");
    const first = makeBilling({ dbPath: path, start: "2026-03-01T00:00:00Z", options: { invoicePrefix: "INV" } });
    await first.subscribe({ customer: { email: "first@example.test" } });
    first.close();
    const second = makeBilling({ dbPath: path, start: "2026-03-02T00:00:00Z", options: { invoicePrefix: "ACME" } });
    onTestFinished(() => second.close());
    const { invoice } = await second.subscribe({ customer: { email: "second@example.test" } });
    expect(invoice?.number).toBe("ACME-2026-000002");
  });
});
