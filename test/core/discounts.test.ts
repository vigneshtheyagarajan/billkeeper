/**
 * src/core/discounts.ts: coupon input, redeemability, redemptions and the discount on an invoice
 * (README "Coupons": percent or fixed, once, repeating or forever, limits, expiry, plan restrictions).
 */
import { describe, expect, it } from "vitest";
import {
  COUPON_DURATIONS,
  COUPON_KINDS,
  checkRedeemable,
  consume,
  describeCoupon,
  discountFor,
  isExhausted,
  newRedemption,
  normalizeCouponCode,
  parseCouponActive,
  parseCouponInput,
} from "../../src/core/discounts.js";
import { ValidationError } from "../../src/util/errors.js";
import { couponFixture, fixedCoupon, utc } from "../helpers/index.js";

const line = (amount: number, discountable = true) => ({ amount, discountable });

describe("normalizeCouponCode", () => {
  it.each([
    ["launch20", "LAUNCH20"],
    ["  Spring-Sale_2026 ", "SPRING-SALE_2026"],
    ["abc", "ABC"],
    ["A".repeat(32), "A".repeat(32)],
    ["9LIVES", "9LIVES"],
  ])("turns %j into %j", (input, code) => {
    expect(normalizeCouponCode(input)).toBe(code);
  });

  it.each(["ab", "A".repeat(33), "-LEADING", "_LEADING", "TWO WORDS", "50%OFF", "", "   ", "ÉTÉ2026"])("refuses %j", (input) => {
    expect(() => normalizeCouponCode(input)).toThrow(ValidationError);
  });
});

describe("parseCouponInput", () => {
  const percent = { code: "SAVE20", kind: "percent", percentOff: "20", duration: "once" };
  const fixed = { code: "TENOFF", kind: "fixed", amountOff: 1000, currency: "USD", duration: "forever" };

  it("reads a percent coupon with defaults for everything optional", () => {
    expect(parseCouponInput(percent)).toEqual({
      code: "SAVE20", name: "SAVE20", kind: "percent", percentPpm: 200_000, amountOff: null, currency: null, duration: "once",
      durationInvoices: null, maxRedemptions: null, expiresAt: null, appliesToPlans: null, minSubtotal: 0,
    });
  });

  it("reads a fixed coupon with its currency", () => {
    const c = parseCouponInput(fixed);
    expect([c.kind, c.amountOff, c.currency, c.percentPpm]).toEqual(["fixed", 1000, "USD", null]);
  });

  it("normalizes the code and keeps an explicit name", () => {
    const c = parseCouponInput({ ...percent, code: " launch20 ", name: "Launch 20%" });
    expect(c.code).toBe("LAUNCH20");
    expect(c.name).toBe("Launch 20%");
  });

  it("reads every optional limit", () => {
    const c = parseCouponInput({
      ...percent, duration: "repeating", durationInvoices: 3, maxRedemptions: 100, expiresAt: "2026-06-30T23:59:59Z",
      appliesToPlans: ["plan_a", "plan_b"], minSubtotal: 5000,
    });
    expect(c).toMatchObject({ durationInvoices: 3, maxRedemptions: 100, expiresAt: utc("2026-06-30T23:59:59Z"), appliesToPlans: ["plan_a", "plan_b"], minSubtotal: 5000 });
  });

  it("accepts percentages from just above 0 up to 100, as text or number", () => {
    expect(parseCouponInput({ ...percent, percentOff: "0.0001" }).percentPpm).toBe(1);
    expect(parseCouponInput({ ...percent, percentOff: 12.5 }).percentPpm).toBe(125_000);
    expect(parseCouponInput({ ...percent, percentOff: "100" }).percentPpm).toBe(1_000_000);
  });

  it.each([
    ["a zero percentage", { ...percent, percentOff: "0" }],
    ["more than 100%", { ...percent, percentOff: "100.5" }],
    ["more than four decimals", { ...percent, percentOff: "12.34567" }],
    ["a missing percentage", { ...percent, percentOff: undefined }],
    ["a boolean percentage", { ...percent, percentOff: true }],
    ["a missing fixed amount", { ...fixed, amountOff: undefined }],
    ["a zero fixed amount", { ...fixed, amountOff: 0 }],
    ["a fixed amount above 1e9", { ...fixed, amountOff: 1_000_000_001 }],
    ["a fractional fixed amount", { ...fixed, amountOff: 10.5 }],
    ["a fixed coupon without currency", { ...fixed, currency: undefined }],
    ["an unsupported currency", { ...fixed, currency: "ABC" }],
    ["a lower-case currency", { ...fixed, currency: "usd" }],
    ["a repeating coupon without durationInvoices", { ...percent, duration: "repeating" }],
    ["durationInvoices of 0", { ...percent, duration: "repeating", durationInvoices: 0 }],
    ["durationInvoices above 120", { ...percent, duration: "repeating", durationInvoices: 121 }],
    ["an unknown kind", { ...percent, kind: "bogo" }],
    ["an unknown duration", { ...percent, duration: "weekly" }],
    ["a bad code", { ...percent, code: "x" }],
    ["a missing code", { ...percent, code: undefined }],
    ["an empty plan id", { ...percent, appliesToPlans: [""] }],
    ["a non-string plan id", { ...percent, appliesToPlans: [7] }],
    ["maxRedemptions of 0", { ...percent, maxRedemptions: 0 }],
    ["a negative minSubtotal", { ...percent, minSubtotal: -1 }],
    ["an expiry without a zone", { ...percent, expiresAt: "2026-06-30T00:00:00" }],
    ["a body that is not an object", "SAVE20"],
  ])("refuses %s", (_what, body) => {
    expect(() => parseCouponInput(body)).toThrow(ValidationError);
  });

  it("ignores durationInvoices unless the coupon is repeating", () => {
    expect(parseCouponInput({ ...percent, durationInvoices: 5 }).durationInvoices).toBeNull();
  });

  // BUG-4 (docs/testing.md) reaches coupons through optTimestamp: an impossible expiry date is not refused but rolls over
  // into the next month, so a coupon meant to expire "on 30 February" stays valid until 2 March.
  it("BUG-4: refuses an expiry date that does not exist", () => {
    expect(() => parseCouponInput({ ...percent, expiresAt: "2026-02-30T00:00:00Z" })).toThrow(ValidationError);
  });

  it("reads the active flag for PATCH and requires it", () => {
    expect(parseCouponActive({ active: false })).toBe(false);
    expect(() => parseCouponActive({})).toThrow(ValidationError);
    expect(() => parseCouponActive({ active: "no" })).toThrow(ValidationError);
  });

  it("lists the kinds and durations", () => {
    expect(COUPON_KINDS).toEqual(["percent", "fixed"]);
    expect(COUPON_DURATIONS).toEqual(["once", "repeating", "forever"]);
  });
});

describe("checkRedeemable", () => {
  const now = utc("2026-03-01T12:00:00Z");

  it("accepts a usable coupon", () => {
    expect(checkRedeemable(couponFixture(), now, "plan_a", "USD")).toEqual({ ok: true });
  });

  it.each([
    ["inactive", couponFixture({ active: false }), /no longer active/],
    ["expired at this very instant", couponFixture({ expiresAt: now }), /expired/],
    ["expired earlier", couponFixture({ expiresAt: now - 1 }), /expired/],
    ["redeemed to its limit", couponFixture({ maxRedemptions: 3, redeemedCount: 3 }), /maximum number/],
    ["limited to other plans", couponFixture({ appliesToPlans: ["plan_b"] }), /does not apply/],
    ["fixed in another currency", fixedCoupon(500, { currency: "EUR" }), /in EUR, the subscription is billed in USD/],
  ])("refuses a coupon that is %s, with a reason", (_what, coupon, reason) => {
    const r = checkRedeemable(coupon, now, "plan_a", "USD");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(reason);
  });

  it("accepts a coupon one millisecond before expiry, below its limit, on a listed plan", () => {
    expect(checkRedeemable(couponFixture({ expiresAt: now + 1, maxRedemptions: 3, redeemedCount: 2, appliesToPlans: ["plan_b", "plan_a"] }), now, "plan_a", "USD").ok).toBe(true);
  });

  it("does not tie a percent coupon to a currency", () => {
    expect(checkRedeemable(couponFixture(), now, "plan_a", "JPY").ok).toBe(true);
    expect(checkRedeemable(fixedCoupon(500, { currency: "JPY" }), now, "plan_a", "JPY").ok).toBe(true);
  });

  it("reports the first problem in a fixed order: active, expiry, limit, plan, currency", () => {
    const everything = fixedCoupon(500, { active: false, expiresAt: now, maxRedemptions: 1, redeemedCount: 1, appliesToPlans: [], currency: "EUR" });
    expect(checkRedeemable(everything, now, "plan_a", "USD").reason).toMatch(/no longer active/);
    expect(checkRedeemable({ ...everything, active: true }, now, "plan_a", "USD").reason).toMatch(/expired/);
    expect(checkRedeemable({ ...everything, active: true, expiresAt: null }, now, "plan_a", "USD").reason).toMatch(/maximum/);
    expect(checkRedeemable({ ...everything, active: true, expiresAt: null, maxRedemptions: null }, now, "plan_a", "USD").reason).toMatch(/does not apply/);
  });
});

describe("redemptions", () => {
  const at = utc("2026-03-01T00:00:00Z");

  it("starts with one invoice for 'once', N for 'repeating' and no limit for 'forever'", () => {
    expect(newRedemption(couponFixture({ id: "cpn_1" }), "sub_1", at)).toEqual({ couponId: "cpn_1", subscriptionId: "sub_1", remaining: 1, appliedCount: 0, createdAt: at });
    expect(newRedemption(couponFixture({ duration: "repeating", durationInvoices: 3 }), "sub_1", at).remaining).toBe(3);
    expect(newRedemption(couponFixture({ duration: "forever" }), "sub_1", at).remaining).toBeNull();
  });

  it("is used up after its invoices and then stays used up", () => {
    let r = newRedemption(couponFixture({ duration: "repeating", durationInvoices: 2 }), "sub_1", at);
    expect(isExhausted(r)).toBe(false);
    r = consume(r);
    expect([r.remaining, r.appliedCount, isExhausted(r)]).toEqual([1, 1, false]);
    r = consume(r);
    expect([r.remaining, r.appliedCount, isExhausted(r)]).toEqual([0, 2, true]);
    const again = consume(r);
    expect(again).toBe(r); // unchanged: no negative remaining, no extra count
  });

  it("never runs out when it is forever", () => {
    let r = newRedemption(couponFixture({ duration: "forever" }), "sub_1", at);
    for (let i = 0; i < 50; i++) r = consume(r);
    expect([r.remaining, r.appliedCount, isExhausted(r)]).toEqual([null, 50, false]);
  });
});

describe("discountFor", () => {
  it("takes a percentage of the eligible subtotal, rounded half-up once (demo: 20% of 75.00 = 15.00)", () => {
    expect(discountFor(couponFixture({ percentPpm: 200_000 }), [line(7500)], "EUR")).toEqual({ total: 1500, perLine: [1500] });
    // 12.5% of 0.99 = 0.12375 -> 0.12; of 1.00 = 0.125 -> 0.13
    expect(discountFor(couponFixture({ percentPpm: 125_000 }), [line(99)], "USD").total).toBe(12);
    expect(discountFor(couponFixture({ percentPpm: 125_000 }), [line(100)], "USD").total).toBe(13);
  });

  it("rounds once on the total, not per line, then splits it so the lines add up exactly", () => {
    // 10% of three 0.05 lines: per line 0.5 each would round to 3 x 1 = 3; on the total, 1.5 -> 2.
    const d = discountFor(couponFixture({ percentPpm: 100_000 }), [line(5), line(5), line(5)], "USD");
    expect(d.total).toBe(2);
    expect(d.perLine).toEqual([1, 1, 0]);
  });

  it("skips lines that are not discountable, and credit lines", () => {
    const d = discountFor(couponFixture({ percentPpm: 500_000 }), [line(1000), line(2000, false), line(-400), line(0)], "USD");
    expect(d).toEqual({ total: 500, perLine: [500, 0, 0, 0] });
  });

  it("takes a fixed amount off, capped at the eligible subtotal", () => {
    expect(discountFor(fixedCoupon(1000), [line(3000), line(1000)], "USD")).toEqual({ total: 1000, perLine: [750, 250] });
    expect(discountFor(fixedCoupon(1000), [line(600), line(-500, false)], "USD")).toEqual({ total: 600, perLine: [600, 0] });
  });

  it("discounts everything at 100% without going below zero on any line", () => {
    expect(discountFor(couponFixture({ percentPpm: 1_000_000 }), [line(333), line(1), line(666)], "USD")).toEqual({ total: 1000, perLine: [333, 1, 666] });
  });

  it("gives nothing below the minimum subtotal, and applies at exactly the minimum", () => {
    const c = couponFixture({ minSubtotal: 5000 });
    expect(discountFor(c, [line(4999)], "USD")).toEqual({ total: 0, perLine: [0] });
    expect(discountFor(c, [line(4000), line(1000)], "USD").total).toBe(1000);
    // The minimum applies to the eligible subtotal, not to lines that cannot be discounted.
    expect(discountFor(c, [line(4000), line(5000, false)], "USD").total).toBe(0);
  });

  it("gives nothing when nothing is eligible or the discount rounds to zero", () => {
    expect(discountFor(couponFixture(), [line(100, false)], "USD")).toEqual({ total: 0, perLine: [0] });
    expect(discountFor(couponFixture({ percentPpm: 1 }), [line(100)], "USD")).toEqual({ total: 0, perLine: [0] });
    expect(discountFor(couponFixture(), [], "USD")).toEqual({ total: 0, perLine: [] });
  });
});

describe("describeCoupon", () => {
  it("says what it takes off and for how long", () => {
    expect(describeCoupon(couponFixture({ code: "SAVE20", percentPpm: 200_000, duration: "once" }))).toBe("SAVE20: 20% off, once");
    expect(describeCoupon(couponFixture({ code: "TAX", percentPpm: 88_750, duration: "forever" }))).toBe("TAX: 8.875% off, forever");
    expect(describeCoupon(couponFixture({ code: "TINY", percentPpm: 1, duration: "repeating", durationInvoices: 3 }))).toBe("TINY: 0.0001% off, for 3 invoices");
    expect(describeCoupon(fixedCoupon(1000, { code: "TENOFF", duration: "once" }))).toBe("TENOFF: 1000 minor units off, once");
  });
});
