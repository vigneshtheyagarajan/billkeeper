/**
 * Randomized checks of invoice arithmetic: whatever the lines, coupon, tax rates and credit, buildInvoice produces an
 * invoice that satisfies its own invariants and the documented identities; any tampering with a total is detected;
 * payments keep the invariants until the invoice is paid.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Coupon } from "../../src/core/discounts.js";
import { type Invoice, InvoiceInvariantError, type LineKind, applyPayment, assertInvariants, buildInvoice } from "../../src/core/invoice.js";
import type { TaxRate } from "../../src/core/tax.js";
import { buildArgs, couponFixture, fixedCoupon, lineFixture, taxRate } from "../helpers/index.js";

const kindArb = fc.constantFrom<LineKind>("subscription", "usage", "proration_credit", "proration_charge", "adjustment");
const lineArb = fc
  .record({
    kind: kindArb,
    amount: fc.oneof(fc.integer({ min: -50_000, max: 50_000 }), fc.integer({ min: 0, max: 1e9 })),
    taxable: fc.option(fc.boolean(), { nil: undefined }),
    discountable: fc.option(fc.boolean(), { nil: undefined }),
  })
  // Any kind with any sign: the "not discountable by default" rule is about the kind of line, so a positive proration
  // credit (which the engine never creates) must not be discounted either.
  .map(({ kind, amount, taxable, discountable }) =>
    lineFixture({ kind, amount, unitAmount: amount, ...(taxable === undefined ? {} : { taxable }), ...(discountable === undefined ? {} : { discountable }) }),
  );
const couponArb: fc.Arbitrary<Coupon | null> = fc.oneof(
  fc.constant(null),
  fc.integer({ min: 1, max: 1_000_000 }).map((ppm) => couponFixture({ percentPpm: ppm })),
  fc.integer({ min: 1, max: 1_000_000 }).map((off) => fixedCoupon(off)),
);
let seq = 0;
const ratesArb: fc.Arbitrary<TaxRate[]> = fc.array(
  fc.record({ ppm: fc.integer({ min: 0, max: 300_000 }), inclusive: fc.boolean() }).map(({ ppm, inclusive }) => taxRate({ id: `tax_i${++seq}`, name: `R${seq}`, percentPpm: ppm, inclusive })),
  { maxLength: 3 },
);
const argsArb = fc
  .record({
    lines: fc.array(lineArb, { minLength: 1, maxLength: 8 }),
    coupon: couponArb,
    taxRates: ratesArb,
    reverseCharge: fc.boolean(),
    taxRounding: fc.constantFrom<"per_line" | "per_invoice">("per_line", "per_invoice"),
    creditAvailable: fc.oneof(fc.constant(0), fc.integer({ min: -1000, max: 1e9 })),
  })
  .map((a) => buildArgs(a));

describe("buildInvoice properties", () => {
  it("always satisfies its own invariants and the documented identities", () => {
    fc.assert(
      fc.property(argsArb, (args) => {
        const inv = buildInvoice(args); // calls assertInvariants itself
        expect(() => assertInvariants(inv)).not.toThrow();
        const raw = inv.subtotal - inv.discountTotal + inv.taxExclusive;
        expect(inv.subtotal).toBe(args.lines.reduce((s, l) => s + l.amount, 0));
        expect(inv.total).toBe(Math.max(0, raw));
        expect(inv.balanceCredited).toBe(Math.max(0, -raw));
        expect(inv.creditApplied).toBe(Math.min(Math.max(0, args.creditAvailable), inv.total));
        expect(inv.amountDue).toBe(inv.total - inv.creditApplied);
        expect(inv.status).toBe(inv.amountDue === 0 ? "paid" : "open");
        expect(inv.paidAt).toBe(inv.amountDue === 0 ? args.now : null);
        expect(inv.lines).toHaveLength(args.lines.length);
      }),
    );
  });

  it("only discounts positive, discountable lines, never below zero, and never proration credits by default", () => {
    fc.assert(
      fc.property(argsArb, (args) => {
        const inv = buildInvoice(args);
        inv.lines.forEach((l, i) => {
          const input = args.lines[i] as (typeof args.lines)[number];
          // Since the BUG-11 fix only subscription and usage lines are discountable by default (was: all but proration credits).
          expect(l.discountable).toBe(input.discountable ?? (input.kind === "subscription" || input.kind === "usage"));
          expect(l.discountAmount).toBeGreaterThanOrEqual(0);
          if (!l.discountable || l.amount <= 0) expect(l.discountAmount).toBe(0);
          else expect(l.discountAmount).toBeLessThanOrEqual(l.amount);
        });
        if (inv.discountTotal === 0) expect(inv.couponId).toBeNull();
        else expect(inv.couponId).toBe(args.coupon?.id);
      }),
    );
  });

  it("charges no tax under reverse charge and none on lines marked not taxable", () => {
    fc.assert(
      fc.property(argsArb, (args) => {
        const inv = buildInvoice(args);
        if (args.reverseCharge) expect([inv.taxExclusive, inv.taxInclusive, inv.taxBreakdown.length]).toEqual([0, 0, 0]);
        inv.lines.forEach((l) => {
          if (!l.taxable) expect(l.taxAmount).toBe(0);
        });
      }),
    );
  });
});

describe("assertInvariants properties", () => {
  const fields = ["subtotal", "discountTotal", "taxExclusive", "taxInclusive", "total", "balanceCredited", "creditApplied", "amountDue"] as const;

  it("detects any change to any single total", () => {
    fc.assert(
      fc.property(argsArb, fc.constantFrom(...fields), fc.integer({ min: -1_000_000, max: 1_000_000 }).filter((d) => d !== 0), (args, field, delta) => {
        const inv = buildInvoice(args);
        const broken = { ...inv, [field]: inv[field] + delta } as Invoice;
        expect(() => assertInvariants(broken)).toThrow(InvoiceInvariantError);
      }),
    );
  });

  it("keeps holding as an open invoice is paid off in any number of parts", () => {
    fc.assert(
      fc.property(argsArb, fc.array(fc.integer({ min: 1, max: 100 }), { minLength: 1, maxLength: 10 }), (args, weights) => {
        let inv = buildInvoice(args);
        fc.pre(inv.status === "open");
        const due = inv.amountDue;
        const total = weights.reduce((a, b) => a + b, 0);
        let paid = 0;
        weights.forEach((w, i) => {
          const part = i === weights.length - 1 ? due - paid : Math.floor((due * w) / total);
          if (part <= 0) return;
          inv = applyPayment(inv, part, args.now + i + 1);
          paid += part;
          expect(() => assertInvariants(inv)).not.toThrow();
          expect(inv.status).toBe(paid === due ? "paid" : "open");
        });
        expect(inv.amountPaid).toBe(due);
        expect(inv.status).toBe("paid");
      }),
    );
  });
});
