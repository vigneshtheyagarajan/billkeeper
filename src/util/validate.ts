import { ValidationError } from "./errors.js";

/** Small checked readers for untrusted JSON (HTTP bodies, CLI flags). Each throws ValidationError naming the field. */
export type Obj = Record<string, unknown>;

export function asObject(v: unknown, what = "body"): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new ValidationError(`${what} must be a JSON object`);
  return v as Obj;
}

/**
 * Refuse any field that is not one of `allowed` (D57). A misspelt field must be an error, never fall back silently to
 * its default ("amout" must not mean "refund everything").
 */
export function onlyKeys(o: Obj, allowed: readonly string[], what = "the request body"): Obj {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) throw new ValidationError(`${k} is not a field of ${what}; expected one of: ${allowed.join(", ")}`, { field: k, allowed: [...allowed] });
  }
  return o;
}

/** asObject, then onlyKeys. */
export function fieldsOf(v: unknown, allowed: readonly string[], what = "body", where = "the request body"): Obj {
  return onlyKeys(asObject(v, what), allowed, where);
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

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function parseTimestamp(v: unknown, what: string): number {
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v < 0) throw new ValidationError(`${what} must be a non-negative integer of milliseconds`);
    return v;
  }
  if (typeof v === "string") {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(v);
    if (!m) throw new ValidationError(`${what} must be an ISO-8601 time with a zone, such as 2026-03-01T00:00:00Z`);
    // Date.parse rolls an impossible day or hour 24 over into the next day (BUG-4): check the fields first.
    const [year, month, day, hour, minute, second, zh, zm] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x))) as number[];
    const inMonth = month! >= 1 && month! <= 12 && day! >= 1 && day! <= daysInMonth(year!, month!);
    if (!inMonth || hour! > 23 || minute! > 59 || second! > 59 || zh! > 23 || zm! > 59) throw new ValidationError(`${what} is not a real date`);
    const t = Date.parse(v);
    if (!Number.isFinite(t)) throw new ValidationError(`${what} is not a real date`);
    return t;
  }
  throw new ValidationError(`${what} must be a time`);
}

const DIM = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * Like parseTimestamp, but a date that does not exist is refused instead of rolled over: "2025-02-30" is an error, not
 * 2 March (which is what Date.parse does). Used by the routes added in 0.2; the older routes keep parseTimestamp so
 * their answers do not change.
 */
export function parseStrictTimestamp(v: unknown, what: string): number {
  if (typeof v === "string") {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(v);
    if (!m) throw new ValidationError(`${what} must be an ISO-8601 time with a zone, such as 2026-03-01T00:00:00Z`);
    const [y, mo, d, h, mi, sec] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] ?? 0)) as [number, number, number, number, number, number];
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const days = mo === 2 && leap ? 29 : (DIM[mo - 1] ?? 0);
    if (mo < 1 || mo > 12 || d < 1 || d > days || h > 23 || mi > 59 || sec > 59) throw new ValidationError(`${what} is not a real date or time: ${v}`);
    if (m[8] !== "Z" && (Number(m[11]) > 59 || Number(m[10]) * 60 + Number(m[11]) > 14 * 60)) throw new ValidationError(`${what} has an offset that does not exist: ${v}`);
  }
  return parseTimestamp(v, what);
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
    // Assigning "__proto__" on a plain object does not store it: it used to vanish without a word. Refuse it.
    if (k === "__proto__") throw new ValidationError(`${key} keys cannot be __proto__`);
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
  // No control characters (BUG-55) and no lone UTF-16 surrogates, which are not text and cannot be stored as is (BUG-16).
  if (/[\u0000-\u001f\u007f-\u009f]/.test(s) || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)) return false;
  return s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}
