import { describe, expect, it } from "vitest";
import { allocateSigned, computeTax, type TaxRate } from "../../src/core/tax.js";

const VAT: TaxRate = { id: "tax_vat", name: "VAT", country: "DE", region: null, percentPpm: 190_000, inclusive: false, active: true, createdAt: 0 } as TaxRate;
const INCL: TaxRate = { ...VAT, id: "tax_incl", inclusive: true };

describe("allocateSigned", () => {
  it("splits a positive total over positive weights in proportion", () => {
    expect(allocateSigned(100, [1, 1, 2])).toEqual([25, 25, 50]);
  });

  it("keeps the sign of the total when the weights add up to a negative amount", () => {
    expect(allocateSigned(-197, [-1035])).toEqual([-197]);
    // A credit of 25.85 and a charge of 15.51: each part is total x w / sum(w), so the credit line gets negative tax.
    expect(allocateSigned(-196, [-2585, 1551])).toEqual([-490, 294]);
  });

  it("always adds up to the total and stays within one unit of the exact share", () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let k = 0; k < 2000; k++) {
      const weights = Array.from({ length: 1 + rnd(4) }, () => rnd(20001) - 10000);
      const sum = weights.reduce((a, b) => a + b, 0);
      if (sum === 0) continue;
      const total = Math.round((sum * (rnd(400) - 200)) / 1000) || 0; // no -0; either sign, like a tax or its reversal
      const parts = allocateSigned(total, weights);
      expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
      parts.forEach((p, i) => expect(Math.abs(p - (total * (weights[i] as number)) / sum)).toBeLessThan(1));
    }
  });
});

describe("computeTax on a net credit", () => {
  const credit = { amount: -2585, taxable: true };
  const charge = { amount: 1551, taxable: true };

  it("gives the tax back with per-invoice rounding, like per-line rounding does", () => {
    const perInvoice = computeTax([credit, charge], [VAT], "EUR", "per_invoice");
    const perLine = computeTax([credit, charge], [VAT], "EUR", "per_line");
    // -10.34 net x 19% = -1.9646, rounded half away from zero to -1.96
    expect(perInvoice.exclusiveTotal).toBe(-196);
    expect(perInvoice.perLine).toEqual([-490, 294]);
    expect(perLine.exclusiveTotal).toBe(-196); // -4.9115 -> -4.91 and 2.9469 -> 2.95
    expect(Math.sign(perInvoice.exclusiveTotal)).toBe(Math.sign(perLine.exclusiveTotal));
  });

  it("a single negative line carries negative tax", () => {
    expect(computeTax([{ amount: -1035, taxable: true }], [VAT], "EUR", "per_invoice").perLine).toEqual([-197]);
  });

  it("inclusive tax on a net credit is negative too", () => {
    const r = computeTax([credit, charge], [INCL], "EUR", "per_invoice");
    expect(r.inclusiveTotal).toBeLessThan(0);
    expect(r.perLine.reduce((a, b) => a + b, 0)).toBe(r.inclusiveTotal);
  });
});
