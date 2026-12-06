import { ValidationError } from "./errors.js";

/** Small checked readers for untrusted JSON (HTTP bodies, CLI flags). Each throws ValidationError naming the field. */
export type Obj = Record<string, unknown>;

export function asObject(v: unknown, what = "body"): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new ValidationError(`${what} must be a JSON object`);
  return v as Obj;
}

export function reqString(o: Obj, key: string, max = 500): string {
  const v = o[key];
  if (typeof v !== "string" || v.trim() === "") throw new ValidationError(`${key} is required and must be a non-empty string`);
  if (v.length > max) throw new ValidationError(`${key} must be at most ${max} characters`);
  return v;
}

export function optString(o: Obj, key: string, max = 500): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new ValidationError(`${key} must be a string`);
  if (v.length > max) throw new ValidationError(`${key} must be at most ${max} characters`);
  return v;
}

export function reqInt(o: Obj, key: string, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isInteger(v)) throw new ValidationError(`${key} must be an integer`);
  if (v < min || v > max) throw new ValidationError(`${key} must be between ${min} and ${max}`);
  return v;
}

export function optInt(o: Obj, key: string, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  return reqInt(o, key, min, max);
}

export function optBool(o: Obj, key: string): boolean | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw new ValidationError(`${key} must be true or false`);
  return v;
}

export function reqEnum<T extends string>(o: Obj, key: string, values: readonly T[]): T {
  const v = o[key];
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) {
    throw new ValidationError(`${key} must be one of: ${values.join(", ")}`);
  }
  return v as T;
}

export function optEnum<T extends string>(o: Obj, key: string, values: readonly T[]): T | undefined {
  if (o[key] === undefined || o[key] === null) return undefined;
  return reqEnum(o, key, values);
}

export function optObject(o: Obj, key: string): Obj | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  return asObject(v, key);
}

export function reqArray(o: Obj, key: string, maxLength = 1000): unknown[] {
  const v = o[key];
  if (!Array.isArray(v)) throw new ValidationError(`${key} must be an array`);
  if (v.length > maxLength) throw new ValidationError(`${key} may have at most ${maxLength} items`);
  return v;
}

/** An instant given as epoch milliseconds or an ISO-8601 string with a zone ("2026-03-01T00:00:00Z"). */
export function optTimestamp(o: Obj, key: string): number | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  return parseTimestamp(v, key);
}

export function reqTimestamp(o: Obj, key: string): number {
  const v = optTimestamp(o, key);
  if (v === undefined) throw new ValidationError(`${key} is required`);
  return v;
}

export function parseTimestamp(v: unknown, what: string): number {
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v < 0) throw new ValidationError(`${what} must be a non-negative integer of milliseconds`);
    return v;
  }
  if (typeof v === "string") {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) {
      throw new ValidationError(`${what} must be an ISO-8601 time with a zone, such as 2026-03-01T00:00:00Z`);
    }
    const t = Date.parse(v);
    if (!Number.isFinite(t)) throw new ValidationError(`${what} is not a real date`);
    return t;
  }
  throw new ValidationError(`${what} must be a time`);
}

/** Free-form key/value labels: at most 20 string keys, 50 chars each, string values up to 500 chars. */
export function optMetadata(o: Obj, key = "metadata"): Record<string, string> {
  const v = optObject(o, key);
  if (!v) return {};
  const entries = Object.entries(v);
  if (entries.length > 20) throw new ValidationError(`${key} may have at most 20 entries`);
  const out: Record<string, string> = {};
  for (const [k, val] of entries) {
    if (k.length === 0 || k.length > 50) throw new ValidationError(`${key} keys must be 1 to 50 characters`);
    if (typeof val !== "string" || val.length > 500) throw new ValidationError(`${key}.${k} must be a string of at most 500 characters`);
    out[k] = val;
  }
  return out;
}

/** An ISO 4217-style code: three upper-case letters. Whether billkeeper knows its exponent is checked in money.ts. */
export function reqCurrency(o: Obj, key = "currency"): string {
  const v = reqString(o, key, 3);
  if (!/^[A-Z]{3}$/.test(v)) throw new ValidationError(`${key} must be a three-letter upper-case code such as USD`);
  return v;
}

export function optCurrency(o: Obj, key = "currency"): string | undefined {
  if (o[key] === undefined || o[key] === null) return undefined;
  return reqCurrency(o, key);
}

export function isEmail(s: string): boolean {
  return s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}
