import { ValidationError } from "../util/errors.js";
import { asObject, fieldsOf, optBool, optInt, optString, optTimestamp, reqArray, reqEnum, reqString } from "../util/validate.js";
import { type Obj, optCurrency } from "../util/validate.js";
import { allocate, isSupportedCurrency, mulRatio, money, percentToPpm, PPM } from "./money.js";

export type CouponKind = "percent" | "fixed";
export type CouponDuration = "once" | "repeating" | "forever";
export const COUPON_KINDS: readonly CouponKind[] = ["percent", "fixed"];
export const COUPON_DURATIONS: readonly CouponDuration[] = ["once", "repeating", "forever"];

export interface Coupon {
  readonly id: string;
  /** What the customer types. Stored upper-case; unique. */
  readonly code: string;
  readonly name: string;
  readonly kind: CouponKind;
  /** For percent coupons: the discount in parts per million of 100% (25% is 250_000). */
  readonly percentPpm: number | null;
  /** For fixed coupons: minor units taken off each invoice it applies to. */
  readonly amountOff: number | null;
  readonly currency: string | null;
  readonly duration: CouponDuration;
  /** For "repeating": how many invoices it applies to. */
  readonly durationInvoices: number | null;
  readonly maxRedemptions: number | null;
  readonly redeemedCount: number;
  readonly expiresAt: number | null;
  /** Plan ids the coupon is limited to (null = every plan). */
  readonly appliesToPlans: readonly string[] | null;
  /** The invoice's discountable subtotal must be at least this many minor units. */
  readonly minSubtotal: number;
  readonly active: boolean;
  readonly createdAt: number;
}

export interface CouponInput {
  readonly code: string;
  readonly name: string;
  readonly kind: CouponKind;
  readonly percentPpm: number | null;
  readonly amountOff: number | null;
  readonly currency: string | null;
  readonly duration: CouponDuration;
  readonly durationInvoices: number | null;
  readonly maxRedemptions: number | null;
  readonly expiresAt: number | null;
  readonly appliesToPlans: readonly string[] | null;
  readonly minSubtotal: number;
}

export function normalizeCouponCode(code: string): string {
  const c = code.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(c)) throw new ValidationError("a coupon code is 3 to 32 characters: letters, digits, _ and -");
  return c;
}

export const COUPON_FIELDS = ["code", "name", "kind", "percentOff", "amountOff", "currency", "duration", "durationInvoices", "maxRedemptions", "expiresAt", "appliesToPlans", "minSubtotal"] as const;

export function parseCouponInput(body: unknown): CouponInput {
  const o: Obj = fieldsOf(body, COUPON_FIELDS);
  const kind = reqEnum(o, "kind", COUPON_KINDS);
  const duration = reqEnum(o, "duration", COUPON_DURATIONS);
  let percentPpm: number | null = null;
  let amountOff: number | null = null;
  let currency: string | null = null;
  if (kind === "percent") {
    const raw = o.percentOff;
    if (typeof raw !== "string" && typeof raw !== "number") throw new ValidationError("percentOff is required for a percent coupon (for example \"12.5\")");
    percentPpm = percentToPpm(raw);
    if (percentPpm === 0) throw new ValidationError("percentOff must be above zero");
  } else {
    amountOff = optInt(o, "amountOff", 1, 1_000_000_000) ?? null;
    if (amountOff === null) throw new ValidationError("amountOff is required for a fixed coupon");
    currency = optCurrency(o) ?? null;
    if (currency === null || !isSupportedCurrency(currency)) throw new ValidationError("a fixed coupon needs a supported currency");
  }
  const durationInvoices = duration === "repeating" ? (optInt(o, "durationInvoices", 1, 120) ?? null) : null;
  if (duration === "repeating" && durationInvoices === null) throw new ValidationError("durationInvoices is required for a repeating coupon");
  let appliesToPlans: string[] | null = null;
  if (o.appliesToPlans !== undefined && o.appliesToPlans !== null) {
    appliesToPlans = reqArray(o, "appliesToPlans", 100).map((p, i) => {
      if (typeof p !== "string" || p === "") throw new ValidationError(`appliesToPlans[${i}] must be a plan id`);
      return p;
    });
  }
  return {
    code: normalizeCouponCode(reqString(o, "code", 40)),
    name: optString(o, "name", 120) ?? reqString(o, "code", 40),
    kind,
    percentPpm,
    amountOff,
    currency,
    duration,
    durationInvoices,
    maxRedemptions: optInt(o, "maxRedemptions", 1, 1_000_000_000) ?? null,
    expiresAt: optTimestamp(o, "expiresAt") ?? null,
    appliesToPlans,
    minSubtotal: optInt(o, "minSubtotal", 0, 1_000_000_000) ?? 0,
  };
}

export function parseCouponActive(body: unknown): boolean {
  const o = fieldsOf(body, ["active"]);
  const a = optBool(o, "active");
  if (a === undefined) throw new ValidationError("active is required");
  return a;
}

export interface Redeemable {
  readonly ok: boolean;
  readonly reason?: string;
}

/** Can this coupon be attached to a subscription on `planId` billed in `currency` at time `now`? */
export function checkRedeemable(coupon: Coupon, now: number, planId: string, currency: string): Redeemable {
  if (!coupon.active) return { ok: false, reason: "this coupon is no longer active" };
  if (coupon.expiresAt !== null && now >= coupon.expiresAt) return { ok: false, reason: "this coupon has expired" };
  if (coupon.maxRedemptions !== null && coupon.redeemedCount >= coupon.maxRedemptions) return { ok: false, reason: "this coupon has been redeemed the maximum number of times" };
  if (coupon.appliesToPlans !== null && !coupon.appliesToPlans.includes(planId)) return { ok: false, reason: "this coupon does not apply to that plan" };
  if (coupon.kind === "fixed" && coupon.currency !== currency) return { ok: false, reason: `this coupon is in ${coupon.currency}, the subscription is billed in ${currency}` };
  return { ok: true };
}

/** A coupon attached to one subscription, and how much of it is left. */
export interface Redemption {
  readonly couponId: string;
  readonly subscriptionId: string;
  /** Invoices left that it applies to (null for "forever"). */
  readonly remaining: number | null;
  readonly appliedCount: number;
  readonly createdAt: number;
}

export function newRedemption(coupon: Coupon, subscriptionId: string, now: number): Redemption {
  const remaining = coupon.duration === "once" ? 1 : coupon.duration === "repeating" ? (coupon.durationInvoices as number) : null;
  return { couponId: coupon.id, subscriptionId, remaining, appliedCount: 0, createdAt: now };
}

export function isExhausted(r: Redemption): boolean {
  return r.remaining !== null && r.remaining <= 0;
}

/** The redemption after one invoice used it. */
export function consume(r: Redemption): Redemption {
  if (isExhausted(r)) return r;
  return { ...r, remaining: r.remaining === null ? null : r.remaining - 1, appliedCount: r.appliedCount + 1 };
}

export interface DiscountableLine {
  readonly amount: number;
  /** Credits, prorations and adjustments are not discounted. */
  readonly discountable: boolean;
}

export interface DiscountResult {
  readonly total: number;
  /** The discount on each input line, same order and same length (0 where not eligible). */
  readonly perLine: readonly number[];
}

/**
 * The discount a coupon gives on an invoice. The total is computed once from the eligible subtotal (percent: rounded
 * half-up once; fixed: capped at the subtotal), then split over the eligible lines by largest remainder, so the
 * per-line discounts always add up to the total.
 */
export function discountFor(coupon: Coupon, lines: readonly DiscountableLine[], currency: string): DiscountResult {
  const eligible = lines.map((l) => (l.discountable && l.amount > 0 ? l.amount : 0));
  const base = eligible.reduce((a, b) => a + b, 0);
  const none: DiscountResult = { total: 0, perLine: lines.map(() => 0) };
  if (base === 0 || base < coupon.minSubtotal) return none;
  let total: number;
  if (coupon.kind === "percent") {
    total = mulRatio(money(base, currency), coupon.percentPpm as number, PPM, "half_up").amount;
  } else {
    total = Math.min(coupon.amountOff as number, base);
  }
  total = Math.min(total, base);
  if (total === 0) return none;
  return { total, perLine: allocate(total, eligible) };
}

export function describeCoupon(c: Coupon): string {
  const what = c.kind === "percent" ? `${(c.percentPpm as number) / 10_000}% off` : `${c.amountOff as number} minor units off`;
  const when = c.duration === "once" ? "once" : c.duration === "forever" ? "forever" : `for ${c.durationInvoices} invoices`;
  return `${c.code}: ${what}, ${when}`;
}
