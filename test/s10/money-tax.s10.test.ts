/**
 * Slice 10, item 1: BUG-1, BUG-2, BUG-7 and BUG-8 fixed. Every expected number below is worked out by hand in the
 * comment next to it; the properties check the general rule on top.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { allocateSigned, formatAmount, isSupportedCurrency, money, parseAmount, shareOf } from "../../src/core/money.js";
import { selectRates } from "../../src/core/tax.js";
import { ValidationError } from "../../src/util/errors.js";
import { taxConfig, taxContext, taxRate, useBilling } from "../helpers/index.js";

describe("BUG-1: shareOf gives a credit entry a share of its own sign", () => {
  it("splits half of 0.50 over a 1.00 charge and a 0.50 credit as 0.50 and -0.25", () => {
    // whole = 50 x 1/2 = 25; sum of weights = 100 - 50 = 50; 25 x 100/50 = 50 and 25 x -50/50 = -25; 50 - 25 = 25.
    expect(shareOf(50, [100, -50], "USD", 1, 2)).toEqual([50, -25]);
  });

  it("splits 19% VAT of a 10.00 charge with a 3.00 credit line as 1.90 and -0.57", () => {
    // whole = 700 x 19/100 = 133; 133 x 1000/700 = 190; 133 x -300/700 = -57; 190 - 57 = 133.
    expect(shareOf(700, [1000, -300], "EUR", 19, 100)).toEqual([190, -57]);
  });

  it("keeps the old answer for entries of one sign (all charges, or all credits)", () => {
    // whole = 1000 x 1/3 = 333 (half up); 333 split 1:2 = 111 and 222.
    expect(shareOf(1000, [100, 200], "USD", 1, 3)).toEqual([111, 222]);
    // the same for credits: the parts take the sign of the total, as before
    expect(shareOf(-1000, [-100, -200], "USD", 1, 3)).toEqual([-111, -222]);
  });

  it("gives each entry a share of its own sign (or zero), adding up to the rounded whole (property)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: -100_000, max: 100_000 }).filter((x) => x !== 0), { minLength: 2, maxLength: 6 }),
        fc.integer({ min: 1, max: 100 }),
        (parts, pct) => {
          const total = parts.reduce((a, b) => a + b, 0); // a share of the lines' own sum, as tax is
          fc.pre(total !== 0);
          const shares = shareOf(total, parts, "USD", pct, 100);
          expect(shares.reduce((a, b) => a + b, 0)).toBe(shareOf(total, [1], "USD", pct, 100)[0]);
          shares.forEach((s, i) => {
            if (s !== 0) expect(Math.sign(s), `part ${i}`).toBe(Math.sign(parts[i] as number));
          });
        },
      ),
    );
  });
});

describe("BUG-2: currency codes are looked up as own entries only", () => {
  it.each(["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"])("refuses %s everywhere a currency is read", (code) => {
    expect(isSupportedCurrency(code)).toBe(false);
    expect(() => money(5, code)).toThrow(ValidationError);
    expect(() => formatAmount(5, code)).toThrow(ValidationError);
    expect(() => parseAmount("0.05", code)).toThrow(ValidationError);
  });

  it("still knows the real codes: 5 cents is 0.05 USD, 5 yen is 5 JPY, 5 fils is 0.005 KWD", () => {
    expect([formatAmount(5, "USD"), formatAmount(5, "JPY"), formatAmount(5, "KWD")]).toEqual(["0.05", "5", "0.005"]);
  });
});

describe("BUG-7: two active rates with one name for one place", () => {
  it("uses the newest rate, whatever the ids (selectRates)", () => {
    const old19 = taxRate({ id: "tax_zzz", percentPpm: 190_000, createdAt: 1_000 });
    const new16 = taxRate({ id: "tax_aaa", percentPpm: 160_000, createdAt: 2_000 });
    for (const order of [[old19, new16], [new16, old19]]) expect(selectRates(order, taxContext(), taxConfig()).map((r) => r.id)).toEqual(["tax_aaa"]);
  });

  it("breaks a tie in creation time by the larger id, in either input order", () => {
    const a = taxRate({ id: "tax_a", createdAt: 5 });
    const b = taxRate({ id: "tax_b", createdAt: 5 });
    expect(selectRates([a, b], taxContext(), taxConfig())[0]?.id).toBe("tax_b");
    expect(selectRates([b, a], taxContext(), taxConfig())[0]?.id).toBe("tax_b");
  });

  it("still prefers the more specific place over the newer general one", () => {
    const region = taxRate({ id: "tax_r", region: "BY", createdAt: 1 });
    const country = taxRate({ id: "tax_c", region: null, createdAt: 2 });
    expect(selectRates([region, country], taxContext({ region: "BY" }), taxConfig()).map((r) => r.id)).toEqual(["tax_r"]);
  });

  it("charges the new rate on the next invoice after a VAT change (worked invoice)", async () => {
    const t = useBilling({ start: "2026-03-01T00:00:00Z" });
    t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
    const plan = t.plan({ currency: "EUR", pricing: { model: "flat", amount: 10_000 } });
    const first = await t.subscribe({ plan, customer: { country: "DE" } });
    // 100.00 + 19% = 119.00
    expect([first.invoice?.subtotal, first.invoice?.taxExclusive, first.invoice?.total]).toEqual([10_000, 1900, 11_900]);
    t.at("2026-03-20T00:00:00Z");
    t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "16" }); // the new rate; the old one stays active
    t.at("2026-04-01T00:00:00Z");
    await t.run();
    const renewal = t.store.listInvoicesForSubscription(first.subscription.id).at(-1);
    // 100.00 + 16% = 116.00, whichever of the two ids sorts first
    expect([renewal?.subtotal, renewal?.taxExclusive, renewal?.total]).toEqual([10_000, 1600, 11_600]);
    expect(renewal?.taxBreakdown.map((b) => b.percentPpm)).toEqual([160_000]);
  });
});

describe("BUG-8: allocateSigned refuses parts outside the safe-integer range", () => {
  it("refuses the case found by the random run", () => {
    // -29359931029 x -984386 / 3 is about 9.6e15, above 2^53 - 1 = 9.007e15.
    expect(() => allocateSigned(-29_359_931_029, [-984_386, 984_389])).toThrow(ValidationError);
  });

  it("still splits bounded mixed-sign cases exactly", () => {
    // sum of weights = 300 - 100 = 200; 100 x 300/200 = 150; 100 x -100/200 = -50.
    expect(allocateSigned(100, [300, -100])).toEqual([150, -50]);
    // sum = -200: -100 x 100/-200 = 50; -100 x -300/-200 = -150.
    expect(allocateSigned(-100, [100, -300])).toEqual([50, -150]);
  });

  it("returns safe integers that add up to the total, or refuses (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: -1e12, max: 1e12 }), fc.array(fc.integer({ min: -1e7, max: 1e7 }), { minLength: 1, maxLength: 5 }), (total, weights) => {
        fc.pre(weights.reduce((a, b) => a + b, 0) !== 0);
        let parts: number[];
        try {
          parts = allocateSigned(total, weights);
        } catch (e) {
          expect(e).toBeInstanceOf(ValidationError);
          return;
        }
        for (const p of parts) expect(Number.isSafeInteger(p)).toBe(true);
        expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
      }),
    );
  });
});
