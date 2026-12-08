/**
 * Randomized checks of usage aggregation: every aggregation is independent of the order records arrive in (the store
 * and a retrying client can both reorder them), and each one matches a direct definition.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Aggregation } from "../../src/core/plans.js";
import { type UsageRecord, aggregate, inWindow } from "../../src/core/usage.js";

const T0 = Date.UTC(2026, 2, 1);

/** Records with few distinct timestamps and createdAt values, so ties are common. */
const recordsArb: fc.Arbitrary<UsageRecord[]> = fc.uniqueArray(
  fc.record({
    id: fc.stringMatching(/^use_[a-z0-9]{1,4}$/),
    quantity: fc.oneof(fc.integer({ min: 0, max: 10 }), fc.integer({ min: 0, max: 1_000_000_000_000 })),
    ts: fc.integer({ min: 0, max: 5 }),
    created: fc.integer({ min: 0, max: 3 }),
  }),
  { selector: (r) => r.id, maxLength: 25 },
).map((rs) =>
  rs.map((r) => ({ id: r.id, subscriptionId: "sub_1", meter: "m", quantity: r.quantity, timestamp: T0 + r.ts * 1000, idempotencyKey: r.id, createdAt: T0 + r.created })),
);

const shuffledArb = recordsArb.chain((rs) => fc.shuffledSubarray(rs, { minLength: rs.length, maxLength: rs.length }).map((s) => [rs, s] as const));
const aggregationArb = fc.constantFrom<Aggregation>("sum", "max", "last");

describe("aggregate properties", () => {
  it("does not depend on the order of the records", () => {
    fc.assert(
      fc.property(shuffledArb, aggregationArb, ([records, shuffled], aggregation) => {
        expect(aggregate(shuffled, aggregation)).toBe(aggregate(records, aggregation));
      }),
    );
  });

  it("'sum' is the exact total, 'max' is the largest record", () => {
    fc.assert(
      fc.property(recordsArb, (records) => {
        const total = records.reduce((s, r) => s + BigInt(r.quantity), 0n);
        if (total <= BigInt(Number.MAX_SAFE_INTEGER)) expect(BigInt(aggregate(records, "sum"))).toBe(total);
        expect(aggregate(records, "max")).toBe(records.reduce((m, r) => Math.max(m, r.quantity), 0));
      }),
    );
  });

  it("'last' is the record with the greatest (timestamp, createdAt, id)", () => {
    fc.assert(
      fc.property(recordsArb.filter((rs) => rs.length > 0), (records) => {
        const sorted = [...records].sort((a, b) => a.timestamp - b.timestamp || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        expect(aggregate(records, "last")).toBe((sorted[sorted.length - 1] as UsageRecord).quantity);
      }),
    );
  });
});

describe("inWindow properties", () => {
  it("splits records between adjacent windows with none lost and none counted twice", () => {
    fc.assert(
      fc.property(recordsArb, fc.integer({ min: 0, max: 6 }), (records, cut) => {
        const mid = T0 + cut * 1000;
        const left = inWindow(records, T0, mid);
        const right = inWindow(records, mid, T0 + 6000);
        expect(left.length + right.length).toBe(records.length);
        for (const r of left) expect(right).not.toContain(r);
      }),
    );
  });
});
