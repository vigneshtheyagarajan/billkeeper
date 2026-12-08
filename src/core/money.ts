import { ValidationError } from "../util/errors.js";

/**
 * Money is an integer count of minor units (cents, pence, yen) plus a currency code. There is no floating point
 * anywhere in this module: products with a ratio go through BigInt and an explicit rounding mode.
 */
export type Currency = string;

/** An amount in minor units with its currency, for the arithmetic below. Stored amounts are plain integers. */
export interface Money {
  readonly amount: number;
  readonly currency: Currency;
}

/** Digits after the decimal point for each supported currency (ISO 4217 minor-unit exponents). */
export const CURRENCY_EXPONENTS: Readonly<Record<string, number>> = {
  USD: 2, EUR: 2, GBP: 2, CAD: 2, AUD: 2, NZD: 2, CHF: 2, SEK: 2, NOK: 2, DKK: 2, PLN: 2, CZK: 2,
  INR: 2, SGD: 2, HKD: 2, MXN: 2, BRL: 2, ZAR: 2, AED: 2, SAR: 2, TRY: 2, ILS: 2, THB: 2, MYR: 2,
  JPY: 0, KRW: 0, VND: 0, CLP: 0, ISK: 0, UGX: 0, XOF: 0, XAF: 0,
  KWD: 3, BHD: 3, OMR: 3, JOD: 3, TND: 3,
};

/** Whether a three-letter code is one of the supported currencies (CURRENCY_EXPONENTS). */
export function isSupportedCurrency(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(CURRENCY_EXPONENTS, code);
}

/** The number of decimals of a currency (2 for EUR, 0 for JPY, 3 for KWD); refuses an unsupported one. */
export function exponentOf(currency: Currency): number {
  // An own-property check: "toString" or "__proto__" must not resolve to Object.prototype (BUG-2).
  if (!isSupportedCurrency(currency)) throw new ValidationError(`currency ${currency} is not supported`, { currency });
  return CURRENCY_EXPONENTS[currency] as number;
}

/** How a fraction of a minor unit is rounded. "Away" and "toward" zero refer to the sign of the exact result. */
export type RoundingMode =
  | "half_up" // ties away from zero: 2.5 -> 3, -2.5 -> -3 (what most invoices mean by "round")
  | "half_down" // ties toward zero: 2.5 -> 2, -2.5 -> -2
  | "half_even" // ties to the even neighbour (banker's rounding): 2.5 -> 2, 3.5 -> 4
  | "down" // toward zero (truncate)
  | "up" // away from zero
  | "floor" // toward negative infinity
  | "ceil"; // toward positive infinity

/** Every rounding mode, for validating input. */
export const ROUNDING_MODES: readonly RoundingMode[] = ["half_up", "half_down", "half_even", "down", "up", "floor", "ceil"];

function checkedNumber(n: bigint, what = "amount"): number {
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new ValidationError(`${what} is too large to represent`, { value: n.toString() });
  }
  return Number(n);
}

/** Integer division of n by d (d > 0) with the given rounding of the remainder. */
export function divRound(n: bigint, d: bigint, mode: RoundingMode): bigint {
  if (d <= 0n) throw new RangeError("divisor must be positive");
  const q = n / d; // truncates toward zero
  const r = n % d; // has the sign of n
  if (r === 0n) return q;
  const sign = n < 0n ? -1n : 1n;
  const twice = (r < 0n ? -r : r) * 2n;
  let away: boolean;
  switch (mode) {
    case "down": away = false; break;
    case "up": away = true; break;
    case "floor": away = n < 0n; break;
    case "ceil": away = n > 0n; break;
    case "half_up": away = twice >= d; break;
    case "half_down": away = twice > d; break;
    case "half_even": away = twice > d || (twice === d && q % 2n !== 0n); break;
    default: throw new RangeError(`unknown rounding mode ${String(mode)}`);
  }
  return away ? q + sign : q;
}

/** A Money value, checked: a whole number of minor units within 2^53 - 1, in a supported currency. */
export function money(amount: number, currency: Currency): Money {
  if (Number.isInteger(amount) && !Number.isSafeInteger(amount)) {
    throw new ValidationError(`an amount is too large to compute exactly (the most is ${Number.MAX_SAFE_INTEGER} minor units)`);
  }
  if (!Number.isSafeInteger(amount)) throw new ValidationError("a money amount must be a whole number of minor units", { amount });
  exponentOf(currency);
  return { amount, currency };
}

/** Zero in a currency. */
export function zero(currency: Currency): Money {
  return money(0, currency);
}

function same(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new ValidationError(`cannot combine ${a.currency} and ${b.currency}`, { a: a.currency, b: b.currency });
  }
}

/** a + b, exactly; both in one currency. */
export function add(a: Money, b: Money): Money {
  same(a, b);
  return money(a.amount + b.amount, a.currency);
}

/** a - b, exactly; both in one currency. */
export function sub(a: Money, b: Money): Money {
  same(a, b);
  return money(a.amount - b.amount, a.currency);
}

/** -a (never -0). */
export function negate(a: Money): Money {
  return money(a.amount === 0 ? 0 : -a.amount, a.currency);
}

/** |a|. */
export function abs(a: Money): Money {
  return a.amount < 0 ? negate(a) : a;
}

/** Whether the amount is 0. */
export function isZero(a: Money): boolean {
  return a.amount === 0;
}

/** Whether the amount is below 0. */
export function isNegative(a: Money): boolean {
  return a.amount < 0;
}

/** -1, 0 or 1 as a is less than, equal to or greater than b; both in one currency. */
export function compare(a: Money, b: Money): -1 | 0 | 1 {
  same(a, b);
  return a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0;
}

/** The smaller of two amounts in one currency. */
export function min(a: Money, b: Money): Money {
  return compare(a, b) <= 0 ? a : b;
}

/** The larger of two amounts in one currency. */
export function max(a: Money, b: Money): Money {
  return compare(a, b) >= 0 ? a : b;
}

/** The exact sum of amounts in one currency (added in BigInt; refused past 2^53 - 1). */
export function sum(items: readonly Money[], currency: Currency): Money {
  let total = 0n;
  for (const m of items) {
    if (m.currency !== currency) throw new ValidationError(`cannot sum ${m.currency} into ${currency}`);
    total += BigInt(m.amount);
  }
  return money(checkedNumber(total), currency);
}

/** amount * num / den, rounded once at the end. `num` and `den` are non-negative integers (den > 0). */
export function mulRatio(m: Money, num: number, den: number, mode: RoundingMode = "half_up"): Money {
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || den <= 0) {
    throw new ValidationError("a ratio needs an integer numerator and a positive integer denominator", { num, den });
  }
  const q = divRound(BigInt(m.amount) * BigInt(num), BigInt(den), mode);
  return money(checkedNumber(q), m.currency);
}

/** Multiply by a whole quantity (never rounds). */
export function times(m: Money, quantity: number): Money {
  if (!Number.isSafeInteger(quantity)) throw new ValidationError("a quantity must be a whole number", { quantity });
  return money(checkedNumber(BigInt(m.amount) * BigInt(quantity)), m.currency);
}

/** Parts per million in 100%: rates and percentages are stored as integers of this scale (19% is 190000). */
export const PPM = 1_000_000;

/** A percentage, as parts per million of 100%: 1% is 10_000, 8.875% is 88_750. */
export function percentOf(m: Money, ppm: number, mode: RoundingMode = "half_up"): Money {
  if (!Number.isSafeInteger(ppm) || ppm < 0) throw new ValidationError("a rate must be a non-negative integer of parts per million", { ppm });
  return mulRatio(m, ppm, PPM, mode);
}

/** "8.875" -> 88750. At most four decimal places; the value must be between 0 and 100 inclusive. */
export function percentToPpm(percent: string | number): number {
  const s = typeof percent === "number" ? String(percent) : percent.trim();
  const m = /^(\d{1,3})(?:\.(\d{1,4}))?$/.exec(s);
  if (!m) throw new ValidationError(`${s} is not a valid percentage (use up to four decimal places)`, { percent: s });
  const whole = Number(m[1]);
  const frac = (m[2] ?? "").padEnd(4, "0");
  const ppm = whole * 10_000 + Number(frac);
  if (ppm > 1_000_000) throw new ValidationError("a percentage cannot be above 100", { percent: s });
  return ppm;
}

/** Parts per million as a percentage string: 88750 -> "8.875". The inverse of percentToPpm. */
export function ppmToPercent(ppm: number): string {
  const whole = Math.floor(ppm / 10_000);
  const frac = String(ppm % 10_000).padStart(4, "0").replace(/0+$/, "");
  return frac === "" ? String(whole) : `${whole}.${frac}`;
}

/**
 * Split `total` minor units across `weights` (non-negative integers) so the parts add up exactly to `total`.
 * Largest remainder; ties go to the earlier index. A negative total is split by magnitude and negated.
 */
export function allocate(total: number, weights: readonly number[]): number[] {
  if (!Number.isSafeInteger(total)) throw new ValidationError("cannot allocate a non-integer amount", { total });
  if (weights.length === 0) throw new ValidationError("allocate needs at least one weight");
  let w = 0n;
  for (const x of weights) {
    if (!Number.isSafeInteger(x) || x < 0) throw new ValidationError("allocation weights must be non-negative integers", { weight: x });
    w += BigInt(x);
  }
  if (w === 0n) {
    if (total === 0) return weights.map(() => 0);
    throw new ValidationError("cannot allocate a non-zero amount across zero total weight");
  }
  const mag = BigInt(Math.abs(total));
  const base: bigint[] = [];
  const rem: bigint[] = [];
  let given = 0n;
  for (const x of weights) {
    const p = mag * BigInt(x);
    const b = p / w;
    base.push(b);
    rem.push(p % w);
    given += b;
  }
  let left = Number(mag - given);
  const order = weights.map((_, i) => i).sort((i, j) => {
    const a = rem[i] as bigint;
    const b = rem[j] as bigint;
    return a === b ? i - j : a > b ? -1 : 1;
  });
  for (const i of order) {
    if (left === 0) break;
    base[i] = (base[i] as bigint) + 1n;
    left--;
  }
  return base.map((b) => (total < 0 ? -Number(b) : Number(b)) || 0);
}

/** Minor units as a plain decimal string: (1234, "USD") -> "12.34", (-5, "USD") -> "-0.05". */
export function formatAmount(amount: number, currency: Currency): string {
  const e = exponentOf(currency);
  const neg = amount < 0;
  const digits = String(Math.abs(amount)).padStart(e + 1, "0");
  const whole = digits.slice(0, digits.length - e);
  const frac = e === 0 ? "" : `.${digits.slice(digits.length - e)}`;
  return `${neg ? "-" : ""}${whole}${frac}`;
}

/** An amount with its currency code: "12.34 EUR". */
export function formatMoney(m: Money): string {
  return `${formatAmount(m.amount, m.currency)} ${m.currency}`;
}

/** Inverse of formatAmount: "12.34" -> 1234. Refuses more decimals than the currency has. */
export function parseAmount(text: string, currency: Currency): number {
  const e = exponentOf(currency);
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) throw new ValidationError(`${text} is not a valid amount`, { text });
  const frac = m[3] ?? "";
  if (frac.length > e) throw new ValidationError(`${currency} has ${e} decimal places; ${text} has ${frac.length}`, { text, currency });
  const n = BigInt(`${m[2]}${frac.padEnd(e, "0")}`);
  return checkedNumber(m[1] === "-" ? -n : n);
}

/** Add up integer minor-unit amounts exactly (no Money wrapper). Handy inside loops. */
export function sumAmounts(values: readonly number[]): number {
  let t = 0n;
  for (const v of values) t += BigInt(v);
  return checkedNumber(t);
}

/**
 * Take `ratioNum / ratioDen` of `amount` for each entry, making sure the rounded parts still add up to
 * `mulRatio(total, ratioNum, ratioDen)`: round the grand total once, then allocate it by the entries' amounts.
 */
export function shareOf(total: number, parts: readonly number[], currency: Currency, num: number, den: number, mode: RoundingMode = "half_up"): number[] {
  const whole = mulRatio(money(total, currency), num, den, mode).amount;
  if (parts.every((x) => x === 0)) return parts.map(() => 0);
  // Signed weights: a credit entry gets a share with its own sign (BUG-1). All-positive entries split as before.
  if (parts.every((x) => x >= 0) || parts.every((x) => x <= 0)) return allocate(whole, parts.map((p) => Math.abs(p)));
  return allocateSigned(whole, parts);
}



/**
 * Split `total` over weights that may be negative (credit lines) in proportion to the weights, so the parts add up to
 * `total` exactly. Each part is floor(total * w / sum(w)); the leftover units go to the largest remainders, earlier index first.
 * When the weights add up to zero, `total` must be zero too and every part is zero. A part outside the safe-integer
 * range (possible with weights of both signs) is refused.
 */
export function allocateSigned(total: number, weights: readonly number[]): number[] {
  let sumW = 0n;
  for (const w of weights) sumW += BigInt(w);
  if (sumW === 0n) {
    if (total !== 0) throw new ValidationError("cannot split a non-zero amount over weights that add up to zero");
    return weights.map(() => 0);
  }
  // quota_i = total * w_i / sumW. Dividing numerator and denominator by the sign of sumW keeps the divisor positive:
  // quota_i = (total * sign) * w_i / |sumW|. The floors then add up to at most `total`, and the rest is handed out.
  const flip = sumW < 0n ? -1n : 1n;
  const sw = sumW * flip;
  const t = BigInt(total) * flip;
  const base: bigint[] = [];
  const rem: bigint[] = [];
  let given = 0n;
  for (const w of weights) {
    const p = t * BigInt(w);
    const b = floorDivBig(p, sw);
    base.push(b);
    rem.push(p - b * sw);
    given += b;
  }
  let left = Number(BigInt(total) - given);
  const order = weights.map((_, i) => i).sort((i, j) => {
    const a = rem[i] as bigint;
    const b = rem[j] as bigint;
    return a === b ? i - j : a > b ? -1 : 1;
  });
  for (const i of order) {
    if (left <= 0) break;
    base[i] = (base[i] as bigint) + 1n;
    left--;
  }
  // Each part must be a safe integer, like every other amount in the money path (BUG-8).
  return base.map((b) => checkedNumber(b, "a share") || 0);
}

function floorDivBig(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}
