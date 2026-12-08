import { ValidationError } from "../util/errors.js";
import { fieldsOf, optString, optTimestamp, reqInt, reqString } from "../util/validate.js";
import type { Aggregation } from "./plans.js";

export interface UsageRecord {
  readonly id: string;
  readonly subscriptionId: string;
  readonly meter: string;
  readonly quantity: number;
  readonly timestamp: number;
  /** Supplied by the caller so a retried request does not count twice. Unique per subscription. */
  readonly idempotencyKey: string;
  readonly createdAt: number;
}

export interface UsageInput {
  readonly meter: string;
  readonly quantity: number;
  readonly timestamp: number | null;
  readonly idempotencyKey: string;
}

export const MAX_USAGE_QUANTITY = 1_000_000_000_000;

export function parseUsageInput(body: unknown): UsageInput {
  const o = fieldsOf(body, ["meter", "quantity", "timestamp", "idempotencyKey"]);
  const key = optString(o, "idempotencyKey", 100);
  if (key === undefined) throw new ValidationError("idempotencyKey is required so a retried request cannot count twice");
  if (!/^[A-Za-z0-9._:-]{1,100}$/.test(key)) throw new ValidationError("idempotencyKey may use only letters, digits and . _ : -");
  return {
    meter: reqString(o, "meter", 60),
    quantity: reqInt(o, "quantity", 0, MAX_USAGE_QUANTITY),
    timestamp: optTimestamp(o, "timestamp") ?? null,
    idempotencyKey: key,
  };
}

/** Records whose timestamp is in [start, end). */
export function inWindow(records: readonly UsageRecord[], start: number, end: number): UsageRecord[] {
  return records.filter((r) => r.timestamp >= start && r.timestamp < end);
}

/**
 * Reduce records to one quantity. "sum" adds them up, "max" takes the highest single record (peak concurrent seats, for
 * example) and "last" takes the most recent one (a gauge). Ties for "last" go to the record created later, then by id.
 */
export function aggregate(records: readonly UsageRecord[], aggregation: Aggregation): number {
  if (records.length === 0) return 0;
  switch (aggregation) {
    case "sum": {
      let t = 0n;
      for (const r of records) t += BigInt(r.quantity);
      if (t > BigInt(Number.MAX_SAFE_INTEGER)) throw new ValidationError("total usage is too large to bill");
      return Number(t);
    }
    case "max":
      return records.reduce((m, r) => (r.quantity > m ? r.quantity : m), 0);
    case "last": {
      let best = records[0] as UsageRecord;
      for (const r of records) {
        if (r.timestamp > best.timestamp || (r.timestamp === best.timestamp && (r.createdAt > best.createdAt || (r.createdAt === best.createdAt && r.id > best.id)))) best = r;
      }
      return best.quantity;
    }
  }
}

export interface UsageSummary {
  readonly meter: string;
  readonly aggregation: Aggregation;
  readonly quantity: number;
  readonly records: number;
  readonly periodStart: number;
  readonly periodEnd: number;
}

export function summarize(records: readonly UsageRecord[], meter: string, aggregation: Aggregation, start: number, end: number): UsageSummary {
  const inside = inWindow(records.filter((r) => r.meter === meter), start, end);
  return { meter, aggregation, quantity: aggregate(inside, aggregation), records: inside.length, periodStart: start, periodEnd: end };
}
