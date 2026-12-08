/**
 * Randomized checks of proration: the amounts are the rational oracle's, the sign of the net follows the price change,
 * and time only ever reduces what is credited.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { money } from "../../src/core/money.js";
import { type ProrationBehavior, prorate, unusedCredit } from "../../src/core/proration.js";
import { DAY, modernInstantArb, roundRational } from "../helpers/index.js";

const priceArb = fc.oneof(fc.integer({ min: 0, max: 1000 }), fc.integer({ min: 0, max: 10_000_000_000 }));
const periodArb = fc.tuple(modernInstantArb, fc.integer({ min: 1, max: 400 * DAY })).map(([s, len]) => ({ start: s, end: s + len }));
/** Offsets inside, at the edges of, and outside the period. */
const atArb = (p: { start: number; end: number }) =>
  fc.oneof(
    fc.integer({ min: p.start, max: p.end }),
    fc.constantFrom(p.start, p.end, p.start - 1, p.end + 1, p.end - 1, p.start + 1),
    fc.integer({ min: p.start - 30 * DAY, max: p.end + 30 * DAY }),
  );
const caseArb = fc
  .tuple(priceArb, priceArb, periodArb)
  .chain(([o, n, p]) => atArb(p).map((at) => ({ oldAmount: o, newAmount: n, periodStart: p.start, periodEnd: p.end, at })));

const remainingOf = (c: { periodStart: number; periodEnd: number; at: number }) => Math.min(c.periodEnd - c.periodStart, Math.max(0, c.periodEnd - c.at));

describe("prorate properties", () => {
  it("rounds credit and charge exactly as amount x remaining / length, half-up", () => {
    fc.assert(
      fc.property(caseArb, (c) => {
        const p = prorate({ ...c, oldAmount: money(c.oldAmount, "USD"), newAmount: money(c.newAmount, "USD"), behavior: "create_prorations" });
        const len = BigInt(c.periodEnd - c.periodStart);
        const rem = BigInt(remainingOf(c));
        expect(BigInt(p.credit.amount)).toBe(roundRational(BigInt(c.oldAmount) * rem, len, "half_up"));
        expect(BigInt(p.charge.amount)).toBe(roundRational(BigInt(c.newAmount) * rem, len, "half_up"));
        expect(p.net.amount).toBe(p.charge.amount - p.credit.amount);
      }),
    );
  });

  it("never credits more than was paid or charges more than the new price, and never a negative amount", () => {
    fc.assert(
      fc.property(caseArb, (c) => {
        const p = prorate({ ...c, oldAmount: money(c.oldAmount, "USD"), newAmount: money(c.newAmount, "USD"), behavior: "create_prorations" });
        expect(p.credit.amount).toBeGreaterThanOrEqual(0);
        expect(p.credit.amount).toBeLessThanOrEqual(c.oldAmount);
        expect(p.charge.amount).toBeGreaterThanOrEqual(0);
        expect(p.charge.amount).toBeLessThanOrEqual(c.newAmount);
      }),
    );
  });

  it("charges on an upgrade and credits on a downgrade, never the other way round", () => {
    fc.assert(
      fc.property(caseArb, (c) => {
        const net = prorate({ ...c, oldAmount: money(c.oldAmount, "USD"), newAmount: money(c.newAmount, "USD"), behavior: "create_prorations" }).net.amount;
        if (c.newAmount > c.oldAmount) expect(net).toBeGreaterThanOrEqual(0);
        if (c.newAmount < c.oldAmount) expect(net).toBeLessThanOrEqual(0);
        if (c.newAmount === c.oldAmount) expect(net).toBe(0);
      }),
    );
  });

  it("credits less (or the same) the later the change happens", () => {
    fc.assert(
      fc.property(priceArb, periodArb, fc.nat({ max: 400 * DAY }), fc.nat({ max: 50 * DAY }), (paid, p, off, step) => {
        const early = unusedCredit(money(paid, "USD"), p.start, p.end, p.start + off).amount;
        const late = unusedCredit(money(paid, "USD"), p.start, p.end, p.start + off + step).amount;
        expect(late).toBeLessThanOrEqual(early);
      }),
    );
  });

  it("gives the same answer for the same inputs, and zeros for 'none'", () => {
    fc.assert(
      fc.property(caseArb, fc.constantFrom<ProrationBehavior>("create_prorations", "always_invoice", "none"), (c, behavior) => {
        const input = { ...c, oldAmount: money(c.oldAmount, "EUR"), newAmount: money(c.newAmount, "EUR"), behavior };
        const p = prorate(input);
        expect(prorate(input)).toEqual(p);
        if (behavior === "none") expect([p.credit.amount, p.charge.amount, p.net.amount]).toEqual([0, 0, 0]);
      }),
    );
  });
});
