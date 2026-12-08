/**
 * Randomized checks of the store: paging never skips or repeats a row, documents come back exactly as written, and
 * the indexed columns agree with the documents they index.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Store } from "../../src/storage/store.js";
import { customerFixture, invoiceFixture, subscriptionIn } from "../helpers/index.js";

function withStore<T>(fn: (s: Store) => T): T {
  const s = Store.open();
  try {
    return fn(s);
  } finally {
    s.close();
  }
}

const idsArb = fc.uniqueArray(fc.stringMatching(/^[0-9a-z]{1,10}$/), { minLength: 0, maxLength: 40 });

describe("paging", () => {
  it("returns every live customer exactly once, in id order, for any page size", () => {
    fc.assert(
      fc.property(idsArb, fc.integer({ min: 1, max: 15 }), fc.array(fc.boolean(), { minLength: 40, maxLength: 40 }), (ids, limit, deleted) => {
        withStore((s) => {
          ids.forEach((id, i) => s.insertCustomer(customerFixture({ id: `cus_${id}`, deletedAt: deleted[i] ? 1 : null })));
          const expected = ids.filter((_, i) => !deleted[i]).map((id) => `cus_${id}`).sort();
          const seen: string[] = [];
          let after: string | null = null;
          for (let guard = 0; guard < 100; guard++) {
            const page = s.listCustomers(limit, after);
            expect(page.items.length).toBeLessThanOrEqual(limit);
            seen.push(...page.items.map((c) => c.id));
            if (page.next === null) break;
            expect(page.items).toHaveLength(limit);
            after = page.next;
          }
          expect(seen).toEqual(expected);
        });
      }),
      { numRuns: 150 },
    );
  });

  it("returns every invoice and subscription exactly once, with or without a status filter", () => {
    fc.assert(
      fc.property(idsArb, fc.integer({ min: 1, max: 15 }), (ids, limit) => {
        withStore((s) => {
          s.insertCustomer(customerFixture({ id: "cus_fixture" }));
          ids.forEach((id, i) => {
            s.putInvoice({ ...invoiceFixture(100), id: `inv_${id}`, status: i % 3 === 0 ? "paid" : "open" });
            s.putSubscription(subscriptionIn(i % 2 === 0 ? "active" : "canceled", { id: `sub_${id}`, customerId: "cus_fixture" }));
          });
          const walk = <T extends { id: string }>(page: (after: string | null) => { items: T[]; next: string | null }) => {
            const out: string[] = [];
            let after: string | null = null;
            for (;;) {
              const p = page(after);
              out.push(...p.items.map((x) => x.id));
              if (p.next === null) return out;
              after = p.next;
            }
          };
          expect(walk((a) => s.listInvoices(null, limit, a))).toEqual(ids.map((id) => `inv_${id}`).sort());
          expect(walk((a) => s.listInvoices("paid", limit, a))).toEqual(ids.filter((_, i) => i % 3 === 0).map((id) => `inv_${id}`).sort());
          expect(walk((a) => s.listSubscriptions("active", limit, a))).toEqual(ids.filter((_, i) => i % 2 === 0).map((id) => `sub_${id}`).sort());
        });
      }),
      { numRuns: 100 },
    );
  });
});

describe("documents", () => {
  it("come back exactly as written, for any JSON-shaped metadata, names and event data", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.string({ unit: "binary", maxLength: 20 }), fc.string({ unit: "binary", maxLength: 60 }), { maxKeys: 10 }),
        fc.string({ unit: "binary", minLength: 1, maxLength: 200 }),
        fc.jsonValue(),
        (metadata, name, data) => {
          withStore((s) => {
            const c = customerFixture({ id: "cus_p", name, metadata });
            s.insertCustomer(c);
            expect(s.requireCustomer("cus_p")).toEqual(c);
            const e = s.appendEvent({ type: "customer.updated", subject: "cus_p", customerId: "cus_p", data: { value: data }, createdAt: 1 });
            // What JSON itself can represent is the bar: the store must not change it further.
            expect(s.getEvent(e.seq)?.data).toEqual(JSON.parse(JSON.stringify({ value: data })));
          });
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("indexed columns", () => {
  it("agree with the documents they index after any sequence of writes", () => {
    const statusArb = fc.constantFrom("open", "paid", "void", "uncollectible") as fc.Arbitrary<"open" | "paid" | "void" | "uncollectible">;
    fc.assert(
      fc.property(fc.array(fc.tuple(statusArb, fc.option(fc.integer({ min: 0, max: 1000 }), { nil: null }), fc.boolean()), { minLength: 1, maxLength: 8 }), (writes) => {
        withStore((s) => {
          s.insertCustomer(customerFixture({ id: "cus_fixture" }));
          const base = { ...invoiceFixture(100), id: "inv_x" };
          for (const [status, nextAttemptAt, numbered] of writes) {
            s.putInvoice({ ...base, status, nextAttemptAt, number: numbered ? "INV-2026-000001" : null });
          }
          const row = s.db.get("SELECT status, next_attempt_at, number, data FROM invoices WHERE id = 'inv_x'") as Record<string, unknown>;
          const doc = JSON.parse(String(row["data"]));
          expect([row["status"], row["next_attempt_at"], row["number"]]).toEqual([doc.status, doc.nextAttemptAt, doc.number]);
          const sub = subscriptionIn("active", { id: "sub_x", customerId: "cus_fixture" });
          s.putSubscription(sub);
          for (const [status] of writes) s.putSubscription({ ...sub, status: status === "open" ? "active" : status === "paid" ? "past_due" : "canceled", endedAt: 1 });
          const srow = s.db.get("SELECT status, data FROM subscriptions WHERE id = 'sub_x'") as Record<string, unknown>;
          expect(srow["status"]).toBe(JSON.parse(String(srow["data"])).status);
        });
      }),
      { numRuns: 100 },
    );
  });
});
