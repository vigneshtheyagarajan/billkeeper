/**
 * src/core/usage.ts: metered usage input and how records in a period become one billable quantity
 * (README: "optional metered usage (sum, max or last value) above an included allowance").
 */
import { describe, expect, it } from "vitest";
import { MAX_USAGE_QUANTITY, aggregate, inWindow, parseUsageInput, summarize } from "../../src/core/usage.js";
import { ValidationError } from "../../src/util/errors.js";
import { usageRecord, utc } from "../helpers/index.js";

const t0 = utc("2026-03-01T00:00:00Z");
const t1 = utc("2026-04-01T00:00:00Z");

describe("parseUsageInput", () => {
  it("reads a usage report; the timestamp is optional", () => {
    expect(parseUsageInput({ meter: "api_calls", quantity: 42, idempotencyKey: "batch-1" })).toEqual({ meter: "api_calls", quantity: 42, timestamp: null, idempotencyKey: "batch-1" });
    expect(parseUsageInput({ meter: "api_calls", quantity: 0, idempotencyKey: "k", timestamp: "2026-03-05T10:00:00Z" }).timestamp).toBe(utc("2026-03-05T10:00:00Z"));
    expect(parseUsageInput({ meter: "api_calls", quantity: 1, idempotencyKey: "k", timestamp: t0 }).timestamp).toBe(t0);
  });

  it("accepts keys made of letters, digits and . _ : - up to 100 characters, and quantities up to 1e12", () => {
    expect(parseUsageInput({ meter: "m", quantity: 1, idempotencyKey: "Ab9._:-" }).idempotencyKey).toBe("Ab9._:-");
    expect(parseUsageInput({ meter: "m", quantity: 1, idempotencyKey: "k".repeat(100) }).idempotencyKey).toHaveLength(100);
    expect(MAX_USAGE_QUANTITY).toBe(1_000_000_000_000);
    expect(parseUsageInput({ meter: "m", quantity: MAX_USAGE_QUANTITY, idempotencyKey: "k" }).quantity).toBe(MAX_USAGE_QUANTITY);
  });

  it.each([
    ["a missing idempotency key", { meter: "m", quantity: 1 }],
    ["a null idempotency key", { meter: "m", quantity: 1, idempotencyKey: null }],
    ["an empty idempotency key", { meter: "m", quantity: 1, idempotencyKey: "" }],
    ["a key with a space", { meter: "m", quantity: 1, idempotencyKey: "batch 1" }],
    ["a key with a slash", { meter: "m", quantity: 1, idempotencyKey: "a/b" }],
    ["a key over 100 characters", { meter: "m", quantity: 1, idempotencyKey: "k".repeat(101) }],
    ["a numeric key", { meter: "m", quantity: 1, idempotencyKey: 7 }],
    ["a negative quantity", { meter: "m", quantity: -1, idempotencyKey: "k" }],
    ["a fractional quantity", { meter: "m", quantity: 1.5, idempotencyKey: "k" }],
    ["a quantity above 1e12", { meter: "m", quantity: MAX_USAGE_QUANTITY + 1, idempotencyKey: "k" }],
    ["a quantity given as text", { meter: "m", quantity: "5", idempotencyKey: "k" }],
    ["a missing meter", { quantity: 1, idempotencyKey: "k" }],
    ["a meter over 60 characters", { meter: "m".repeat(61), quantity: 1, idempotencyKey: "k" }],
    ["a timestamp without a zone", { meter: "m", quantity: 1, idempotencyKey: "k", timestamp: "2026-03-05T10:00:00" }],
    ["a negative timestamp", { meter: "m", quantity: 1, idempotencyKey: "k", timestamp: -1 }],
  ])("refuses %s", (_what, body) => {
    expect(() => parseUsageInput(body)).toThrow(ValidationError);
  });

  // BUG-4 (docs/testing.md) reaches usage through optTimestamp: an impossible date rolls over into the next month, so the
  // usage can be counted in a different billing period than the one the caller named.
  it("BUG-4: refuses a timestamp on a day that does not exist", () => {
    expect(() => parseUsageInput({ meter: "m", quantity: 1, idempotencyKey: "k", timestamp: "2026-02-30T12:00:00Z" })).toThrow(ValidationError);
  });
});

describe("inWindow", () => {
  it("keeps records in the half-open window [start, end)", () => {
    const at = (ts: number) => usageRecord({ timestamp: ts });
    const records = [at(t0 - 1), at(t0), at(t0 + 1), at(t1 - 1), at(t1)];
    expect(inWindow(records, t0, t1).map((r) => r.timestamp)).toEqual([t0, t0 + 1, t1 - 1]);
  });
});

describe("aggregate", () => {
  const r = (quantity: number, timestamp: number, extra: Partial<Parameters<typeof usageRecord>[0]> = {}) => usageRecord({ quantity, timestamp, ...extra });

  it("is zero with no records, whatever the aggregation", () => {
    expect([aggregate([], "sum"), aggregate([], "max"), aggregate([], "last")]).toEqual([0, 0, 0]);
  });

  it("adds up the records for 'sum' (demo: 4 x 4,000 = 16,000 calls)", () => {
    expect(aggregate([r(4000, t0), r(4000, t0 + 1), r(4000, t0 + 2), r(4000, t0 + 3)], "sum")).toBe(16_000);
  });

  it("sums exactly up to the largest safe integer and refuses anything above", () => {
    const big = MAX_USAGE_QUANTITY;
    const many = Array.from({ length: 9007 }, (_, i) => r(big, t0 + i));
    expect(aggregate(many, "sum")).toBe(9007 * big);
    expect(() => aggregate([...many, r(big, t1)], "sum")).toThrow(ValidationError);
    expect(aggregate([r(Number.MAX_SAFE_INTEGER - 1, t0), r(1, t0 + 1)], "sum")).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("takes the peak for 'max'", () => {
    expect(aggregate([r(3, t0), r(9, t0 + 1), r(4, t0 + 2)], "max")).toBe(9);
    expect(aggregate([r(0, t0)], "max")).toBe(0);
  });

  it("takes the most recent record for 'last', whatever the list order", () => {
    expect(aggregate([r(5, t0 + 10), r(7, t0 + 20), r(6, t0 + 15)], "last")).toBe(7);
    expect(aggregate([r(7, t0 + 20), r(5, t0 + 10)], "last")).toBe(7);
  });

  it("breaks ties on 'last' by the later createdAt, then by the larger id", () => {
    const a = r(1, t0, { createdAt: t0 + 5, id: "use_b" });
    const b = r(2, t0, { createdAt: t0 + 9, id: "use_a" });
    expect(aggregate([a, b], "last")).toBe(2);
    expect(aggregate([b, a], "last")).toBe(2);
    const c = r(3, t0, { createdAt: t0 + 9, id: "use_c" });
    expect(aggregate([c, b], "last")).toBe(3);
    expect(aggregate([b, c], "last")).toBe(3);
  });
});

describe("summarize", () => {
  it("aggregates only the named meter inside the window and says how many records it used", () => {
    const records = [
      usageRecord({ meter: "api_calls", quantity: 10, timestamp: t0 }),
      usageRecord({ meter: "api_calls", quantity: 20, timestamp: t1 - 1 }),
      usageRecord({ meter: "api_calls", quantity: 99, timestamp: t1 }),
      usageRecord({ meter: "storage_gb", quantity: 500, timestamp: t0 + 1 }),
    ];
    expect(summarize(records, "api_calls", "sum", t0, t1)).toEqual({ meter: "api_calls", aggregation: "sum", quantity: 30, records: 2, periodStart: t0, periodEnd: t1 });
    expect(summarize(records, "storage_gb", "max", t0, t1)).toMatchObject({ quantity: 500, records: 1 });
    expect(summarize(records, "nothing", "last", t0, t1)).toMatchObject({ quantity: 0, records: 0 });
  });
});
