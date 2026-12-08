/**
 * src/core/payments.ts: what can be refunded, refund input, and credit note numbers (README "Payments": refunded to the
 * card or to the customer's balance, with credit notes).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Payment, applyRefund, formatCreditNoteNumber, parseRefundInput, refundable } from "../../src/core/payments.js";
import { ValidationError } from "../../src/util/errors.js";

const payment = (overrides: Partial<Payment> = {}): Payment => ({
  id: "pay_1", invoiceId: "inv_1", customerId: "cus_1", amount: 1000, currency: "USD", status: "succeeded",
  gatewayRef: "ch_1", failureCode: null, failureMessage: null, refunded: 0, attempt: 1, createdAt: 0, ...overrides,
});

describe("refundable", () => {
  it("is what is left of a succeeded payment, and nothing of a failed one", () => {
    expect(refundable(payment())).toBe(1000);
    expect(refundable(payment({ refunded: 300 }))).toBe(700);
    expect(refundable(payment({ refunded: 1000 }))).toBe(0);
    expect(refundable(payment({ status: "failed" }))).toBe(0);
  });
});

describe("applyRefund", () => {
  it("adds to what has been refunded and leaves the rest of the payment alone", () => {
    const p = payment();
    expect(applyRefund(p, 300)).toEqual({ ...p, refunded: 300 });
    expect(applyRefund(applyRefund(p, 300), 700).refunded).toBe(1000);
    expect(p.refunded).toBe(0);
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses a refund of %s", (amount) => {
    expect(() => applyRefund(payment(), amount)).toThrow(ValidationError);
  });

  it("refuses more than what is left, and any refund of a failed payment", () => {
    expect(() => applyRefund(payment({ refunded: 600 }), 401)).toThrow(ValidationError);
    expect(applyRefund(payment({ refunded: 600 }), 400).refunded).toBe(1000);
    expect(() => applyRefund(payment({ status: "failed" }), 1)).toThrow(ValidationError);
  });

  it("never lets refunds add up to more than the payment, in any sequence (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000_000 }), fc.array(fc.integer({ min: -5, max: 400_000 }), { maxLength: 20 }), (amount, attempts) => {
        let p = payment({ amount });
        for (const a of attempts) {
          const before = p.refunded;
          try {
            p = applyRefund(p, a);
            expect(a).toBeGreaterThan(0);
            expect(a).toBeLessThanOrEqual(amount - before);
          } catch (e) {
            expect(e).toBeInstanceOf(ValidationError);
            expect(a <= 0 || a > amount - before).toBe(true);
            expect(p.refunded).toBe(before);
          }
          expect(p.refunded).toBeLessThanOrEqual(amount);
        }
      }),
    );
  });
});

describe("parseRefundInput", () => {
  it("reads a full refund to the card by default", () => {
    expect(parseRefundInput({ paymentId: "pay_1" })).toEqual({ paymentId: "pay_1", amount: null, reason: null, toBalance: false });
    expect(parseRefundInput({ paymentId: "pay_1", amount: null })).toMatchObject({ amount: null });
  });

  it("reads a partial refund to the balance with a reason", () => {
    expect(parseRefundInput({ paymentId: "pay_1", amount: 1000, reason: "goodwill", toBalance: true })).toEqual({ paymentId: "pay_1", amount: 1000, reason: "goodwill", toBalance: true });
  });

  it.each([
    ["a missing payment id", {}],
    ["a zero amount", { paymentId: "pay_1", amount: 0 }],
    ["a fractional amount", { paymentId: "pay_1", amount: 10.5 }],
    ["an amount above 1e12", { paymentId: "pay_1", amount: 1_000_000_000_001 }],
    ["an amount as text", { paymentId: "pay_1", amount: "10" }],
    ["a reason over 200 characters", { paymentId: "pay_1", reason: "x".repeat(201) }],
    ["a payment id over 60 characters", { paymentId: "p".repeat(61) }],
  ])("refuses %s", (_what, body) => {
    expect(() => parseRefundInput(body)).toThrow(ValidationError);
  });

  // BUG-9 (docs/testing.md): toBalance is read with `=== true` instead of the checked boolean reader, so "true", 1 or
  // "yes" silently mean "refund to the card". Every other flag in the API refuses non-booleans.
  it("BUG-9: refuses a toBalance flag that is not a boolean instead of refunding to the card", () => {
    for (const v of ["true", 1, "yes"]) expect(() => parseRefundInput({ paymentId: "pay_1", toBalance: v })).toThrow(ValidationError);
  });
});

describe("credit note numbers", () => {
  it("are CN-<year>-<six digits>", () => {
    expect(formatCreditNoteNumber(2026, 1)).toBe("CN-2026-000001");
    expect(formatCreditNoteNumber(2026, 999_999)).toBe("CN-2026-999999");
    expect(formatCreditNoteNumber(2027, 1_234_567)).toBe("CN-2027-1234567"); // grows past six digits rather than wrapping
  });
});
