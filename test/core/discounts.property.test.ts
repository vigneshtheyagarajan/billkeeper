/**
 * Randomized checks of the coupon maths: the discount is computed once from the eligible subtotal and split so the
 * lines add up exactly, never discounting a line below zero; redemptions count down and stop.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Coupon, consume, describeCoupon, discountFor, isExhausted, newRedemption } from "../../src/core/discounts.js";
import { ppmToPercent } from "../../src/core/money.js";
import { couponFixture, fixedCoupon, roundRational } from "../helpers/index.js";

const lineArb = fc.record({
  amount: fc.oneof(fc.integer({ min: -100_000, max: 100_000 }), fc.integer({ min: 0, max: 1_000_000_000 }), fc.constant(0)),
  discountable: fc.boolean(),
});
const linesArb = fc.array(lineArb, { minLength: 0, maxLength: 12 });
const couponArb: fc.Arbitrary<Coupon> = fc.oneof(
  fc.tuple(fc.integer({ min: 1, max: 1_000_000 }), fc.nat({ max: 200_000 })).map(([ppm, min]) => couponFixture({ percentPpm: ppm, minSubtotal: min })),
  fc.tuple(fc.integer({ min: 1, max: 1_000_000_000 }), fc.nat({ max: 200_000 })).map(([off, min]) => fixedCoupon(off, { minSubtotal: min })),
);

const eligibleOf = (lines: readonly { amount: number; discountable: boolean }[]) => lines.map((l) => (l.discountable && l.amount > 0 ? l.amount : 0));

describe("discountFor properties", () => {
  it("splits exactly: the per-line discounts add up to the total, one per line", () => {
    fc.assert(
      fc.property(couponArb, linesArb, (coupon, lines) => {
        const d = discountFor(coupon, lines, "USD");
        expect(d.perLine).toHaveLength(lines.length);
        expect(d.perLine.reduce((a, b) => a + b, 0)).toBe(d.total);
      }),
    );
  });

  it("never discounts an ineligible line, and never takes an eligible line below zero", () => {
    fc.assert(
      fc.property(couponArb, linesArb, (coupon, lines) => {
        const d = discountFor(coupon, lines, "USD");
        const eligible = eligibleOf(lines);
        d.perLine.forEach((x, i) => {
          expect(x).toBeGreaterThanOrEqual(0);
          expect(x).toBeLessThanOrEqual(eligible[i] as number);
        });
      }),
    );
  });

  it("computes the total once from the eligible subtotal (percent half-up, fixed capped), or zero below the minimum", () => {
    fc.assert(
      fc.property(couponArb, linesArb, (coupon, lines) => {
        const base = eligibleOf(lines).reduce((a, b) => a + b, 0);
        const d = discountFor(coupon, lines, "USD");
        if (base === 0 || base < coupon.minSubtotal) {
          expect(d.total).toBe(0);
          return;
        }
        const expected = coupon.kind === "percent"
          ? Number(roundRational(BigInt(base) * BigInt(coupon.percentPpm as number), 1_000_000n, "half_up"))
          : Math.min(coupon.amountOff as number, base);
        expect(d.total).toBe(expected);
      }),
    );
  });

  it("gives each eligible line its proportional share, within one minor unit", () => {
    fc.assert(
      fc.property(couponArb, linesArb, (coupon, lines) => {
        const d = discountFor(coupon, lines, "USD");
        const eligible = eligibleOf(lines);
        const base = eligible.reduce((a, b) => a + b, 0);
        if (d.total === 0) return;
        d.perLine.forEach((x, i) => {
          // |x - total * e / base| < 1  <=>  |x*base - total*e| < base
          const diff = BigInt(x) * BigInt(base) - BigInt(d.total) * BigInt(eligible[i] as number);
          expect(diff < 0n ? -diff : diff).toBeLessThan(BigInt(base));
        });
      }),
    );
  });

  it("is not changed by lines that cannot be discounted", () => {
    fc.assert(
      fc.property(couponArb, linesArb, linesArb, (coupon, lines, extra) => {
        const ineligible = extra.map((l) => ({ ...l, discountable: false }));
        const d1 = discountFor(coupon, lines, "USD");
        const d2 = discountFor(coupon, [...lines, ...ineligible], "USD");
        expect(d2.total).toBe(d1.total);
        expect(d2.perLine.slice(0, lines.length)).toEqual(d1.perLine);
      }),
    );
  });
});

describe("redemption properties", () => {
  it("applies to exactly as many invoices as its duration allows", () => {
    fc.assert(
      fc.property(fc.constantFrom("once", "repeating", "forever") as fc.Arbitrary<Coupon["duration"]>, fc.integer({ min: 1, max: 120 }), fc.integer({ min: 0, max: 200 }), (duration, n, uses) => {
        const coupon = couponFixture({ duration, durationInvoices: duration === "repeating" ? n : null });
        let r = newRedemption(coupon, "sub_1", 0);
        let applied = 0;
        for (let i = 0; i < uses; i++) {
          if (!isExhausted(r)) applied += 1;
          r = consume(r);
        }
        const limit = duration === "once" ? 1 : duration === "repeating" ? n : Infinity;
        expect(applied).toBe(Math.min(uses, limit));
        expect(r.appliedCount).toBe(applied);
        if (r.remaining !== null) expect(r.remaining).toBeGreaterThanOrEqual(0);
      }),
    );
  });
});

describe("describeCoupon properties", () => {
  it("prints the same percentage text as ppmToPercent for every valid rate", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000_000 }), (ppm) => {
        expect(describeCoupon(couponFixture({ code: "X1X", percentPpm: ppm }))).toBe(`X1X: ${ppmToPercent(ppm)}% off, once`);
      }),
    );
  });
});
