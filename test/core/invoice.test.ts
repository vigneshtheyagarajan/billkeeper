/**
 * src/core/invoice.ts: building an invoice from its lines and the arithmetic it must always satisfy
 * (docs/architecture.md "Invoice arithmetic": subtotal, then discount, then tax, then a total floored at zero whose
 * shortfall becomes credit, then customer credit applied; assertInvariants re-checks every identity).
 */
import { describe, expect, it } from "vitest";
import {
  INVOICE_STATUSES,
  type Invoice,
  InvoiceInvariantError,
  amountRemaining,
  applyPayment,
  assertInvariants,
  buildInvoice,
  finalize,
  formatInvoiceNumber,
  isOverdue,
  markUncollectible,
  recordFailedAttempt,
  voidInvoice,
} from "../../src/core/invoice.js";
import { StateError, ValidationError } from "../../src/util/errors.js";
import { DAY, buildArgs, couponFixture, invoiceFixture, lineFixture, taxRate, utc } from "../helpers/index.js";

const now = utc("2026-03-01T00:00:00Z");
const vat = taxRate({ id: "t_vat", name: "VAT", percentPpm: 190_000 });

describe("buildInvoice: a plain invoice", () => {
  it("starts open and unnumbered, due after dueInMs, with nothing paid", () => {
    const inv = buildInvoice(buildArgs({ id: "inv_1", lines: [lineFixture({ id: "li_1", amount: 1000 })], periodStart: now, periodEnd: now + 31 * DAY }));
    expect(inv).toMatchObject({
      id: "inv_1", number: null, customerId: "cus_fixture", subscriptionId: "sub_fixture", currency: "USD", status: "open",
      subtotal: 1000, discountTotal: 0, couponId: null, taxExclusive: 0, taxInclusive: 0, taxBreakdown: [], reverseCharge: false,
      total: 1000, balanceCredited: 0, creditApplied: 0, amountDue: 1000, amountPaid: 0, periodStart: now, periodEnd: now + 31 * DAY,
      createdAt: now, finalizedAt: null, dueAt: now + 14 * DAY, paidAt: null, voidedAt: null, attemptCount: 0, nextAttemptAt: null, lastError: null,
    });
  });

  it("copies each line and fills in defaults: taxable, discountable, no plan, no period", () => {
    const inv = buildInvoice(buildArgs({ lines: [lineFixture({ id: "li_1", description: "Pro x 2", quantity: 2, unitAmount: 500, amount: 1000 })] }));
    expect(inv.lines).toEqual([{
      id: "li_1", kind: "subscription", description: "Pro x 2", quantity: 2, unitAmount: 500, amount: 1000, discountAmount: 0, taxAmount: 0,
      taxable: true, discountable: true, planId: null, periodStart: null, periodEnd: null,
    }]);
  });

  it("refuses an invoice without lines", () => {
    expect(() => buildInvoice(buildArgs({ lines: [] }))).toThrow(ValidationError);
  });
});

describe("buildInvoice: the order of operations", () => {
  it("applies discount, then tax on the discounted amount, then credit (demo: 75.00 - 20% + 19% VAT = 71.40)", () => {
    const inv = buildInvoice(buildArgs({
      currency: "EUR",
      lines: [lineFixture({ description: "Team x 5", quantity: 5, unitAmount: 1500, amount: 7500 })],
      coupon: couponFixture({ id: "cpn_launch", percentPpm: 200_000 }),
      taxRates: [vat],
      creditAvailable: 1000,
    }));
    expect(inv.subtotal).toBe(7500); // 1. sum of lines
    expect(inv.discountTotal).toBe(1500); // 2. 20% of 75.00
    expect(inv.taxExclusive).toBe(1140); // 3. 19% of 60.00, not of 75.00
    expect(inv.total).toBe(7140); // 4. 75.00 - 15.00 + 11.40
    expect(inv.creditApplied).toBe(1000); // 5. credit comes off last
    expect(inv.amountDue).toBe(6140);
    expect(inv.couponId).toBe("cpn_launch");
    expect(inv.lines[0]).toMatchObject({ discountAmount: 1500, taxAmount: 1140 });
    expect(inv.taxBreakdown).toEqual([{ rateId: "t_vat", name: "VAT", percentPpm: 190_000, inclusive: false, taxableAmount: 6000, taxAmount: 1140 }]);
  });

  it("reports inclusive tax without adding it to the total", () => {
    const inv = buildInvoice(buildArgs({ lines: [lineFixture({ amount: 11_900 })], taxRates: [taxRate({ inclusive: true })] }));
    expect([inv.subtotal, inv.taxExclusive, inv.taxInclusive, inv.total]).toEqual([11_900, 0, 1900, 11_900]);
  });

  it("leaves lines marked not taxable out of the tax", () => {
    const inv = buildInvoice(buildArgs({ lines: [lineFixture({ amount: 1000 }), lineFixture({ amount: 5000, taxable: false })], taxRates: [vat] }));
    expect(inv.taxExclusive).toBe(190);
    expect(inv.lines.map((l) => [l.taxable, l.taxAmount])).toEqual([[true, 190], [false, 0]]);
  });

  it("charges no tax under reverse charge, whatever rates are passed in", () => {
    const inv = buildInvoice(buildArgs({ lines: [lineFixture({ amount: 1000 })], taxRates: [vat], reverseCharge: true }));
    expect(inv).toMatchObject({ reverseCharge: true, taxExclusive: 0, taxInclusive: 0, taxBreakdown: [], total: 1000 });
  });

  it("uses the configured tax rounding", () => {
    const lines = [lineFixture({ amount: 5 }), lineFixture({ amount: 5 }), lineFixture({ amount: 5 })];
    const ten = taxRate({ percentPpm: 100_000 });
    expect(buildInvoice(buildArgs({ lines, taxRates: [ten], taxRounding: "per_invoice" })).taxExclusive).toBe(2);
    expect(buildInvoice(buildArgs({ lines, taxRates: [ten], taxRounding: "per_line" })).taxExclusive).toBe(3);
  });
});

describe("buildInvoice: discounts", () => {
  const half = couponFixture({ id: "cpn_half", percentPpm: 500_000 });

  it("does not discount proration credits by default", () => {
    const inv = buildInvoice(buildArgs({
      coupon: half,
      lines: [lineFixture({ kind: "proration_credit", amount: -400, unitAmount: -400 }), lineFixture({ kind: "subscription", amount: 1000 })],
    }));
    expect(inv.lines.map((l) => [l.kind, l.discountable, l.discountAmount])).toEqual([["proration_credit", false, 0], ["subscription", true, 500]]);
    expect(inv.discountTotal).toBe(500);
    expect(inv.total).toBe(100); // 10.00 - 4.00 credit - 5.00 discount
  });

  it("lets a caller mark any line as not discountable", () => {
    const inv = buildInvoice(buildArgs({ coupon: half, lines: [lineFixture({ amount: 1000, discountable: false }), lineFixture({ kind: "usage", amount: 600 })] }));
    expect(inv.lines.map((l) => l.discountAmount)).toEqual([0, 300]);
  });

  it("never discounts a credit line, even one marked discountable", () => {
    const inv = buildInvoice(buildArgs({ coupon: half, lines: [lineFixture({ kind: "proration_credit", amount: -400, discountable: true }), lineFixture({ amount: 1000 })] }));
    expect(inv.lines[0]?.discountAmount).toBe(0);
  });

  it("records the coupon only when it took something off", () => {
    expect(buildInvoice(buildArgs({ coupon: couponFixture({ id: "cpn_min", minSubtotal: 5000 }) })).couponId).toBeNull();
    expect(buildInvoice(buildArgs({ coupon: couponFixture({ id: "cpn_min", minSubtotal: 500 }) })).couponId).toBe("cpn_min");
  });

  // BUG-11 (docs/testing.md): the comment on DiscountableLine.discountable says "Credits, prorations and adjustments are
  // not discounted", but buildInvoice only defaults proration *credits* to not discountable. Proration charges and
  // adjustments get the coupon. Not reachable through the engine today: proration invoices are issued without the
  // coupon and nothing creates adjustment lines.
  it("BUG-11: does not discount proration charges or adjustments by default", () => {
    const inv = buildInvoice(buildArgs({
      coupon: half,
      lines: [lineFixture({ kind: "proration_charge", amount: 300 }), lineFixture({ kind: "adjustment", amount: 200 })],
    }));
    expect(inv.lines.map((l) => [l.discountable, l.discountAmount])).toEqual([[false, 0], [false, 0]]);
  });
});

describe("buildInvoice: totals below zero and customer credit", () => {
  it("floors a negative total at zero and turns the shortfall into credit (a downgrade)", () => {
    const inv = buildInvoice(buildArgs({
      creditAvailable: 2500,
      lines: [lineFixture({ kind: "proration_credit", amount: -5000 }), lineFixture({ kind: "proration_charge", amount: 1000 })],
    }));
    expect(inv).toMatchObject({ subtotal: -4000, total: 0, balanceCredited: 4000, creditApplied: 0, amountDue: 0, status: "paid", paidAt: now });
  });

  it("applies only as much credit as the total needs", () => {
    const inv = buildInvoice(buildArgs({ lines: [lineFixture({ amount: 1000 })], creditAvailable: 2500 }));
    expect(inv).toMatchObject({ total: 1000, creditApplied: 1000, amountDue: 0, status: "paid", paidAt: now });
  });

  it("applies partial credit and leaves the rest due", () => {
    const inv = buildInvoice(buildArgs({ lines: [lineFixture({ amount: 1000 })], creditAvailable: 300 }));
    expect(inv).toMatchObject({ creditApplied: 300, amountDue: 700, status: "open", paidAt: null });
  });

  it("ignores a negative credit balance", () => {
    const inv = buildInvoice(buildArgs({ lines: [lineFixture({ amount: 1000 })], creditAvailable: -500 }));
    expect(inv).toMatchObject({ creditApplied: 0, amountDue: 1000 });
  });

  it("marks a zero invoice paid at once", () => {
    expect(buildInvoice(buildArgs({ lines: [lineFixture({ amount: 0 })] }))).toMatchObject({ total: 0, amountDue: 0, status: "paid", paidAt: now });
  });
});

describe("assertInvariants: every identity is checked", () => {
  const good = (): Invoice =>
    buildInvoice(buildArgs({
      coupon: couponFixture({ percentPpm: 100_000 }),
      taxRates: [vat, taxRate({ id: "t_incl", name: "Incl", percentPpm: 50_000, inclusive: true })],
      creditAvailable: 300,
      lines: [lineFixture({ amount: 2000 }), lineFixture({ kind: "usage", amount: 555 }), lineFixture({ kind: "proration_credit", amount: -100 })],
    }));

  it("accepts what buildInvoice builds", () => {
    expect(() => assertInvariants(good())).not.toThrow();
  });

  const lineChanged = (inv: Invoice, patch: Partial<Invoice["lines"][number]>): Invoice => ({ ...inv, lines: [{ ...(inv.lines[0] as Invoice["lines"][number]), ...patch }, ...inv.lines.slice(1)] });

  it.each<[string, (inv: Invoice) => Invoice, RegExp]>([
    ["a line amount that no longer adds up", (i) => lineChanged(i, { amount: (i.lines[0]?.amount ?? 0) + 1 }), /subtotal/],
    ["a discount total that differs from the lines", (i) => ({ ...i, discountTotal: i.discountTotal + 1 }), /discount/],
    ["a line discount that differs from the total", (i) => lineChanged(i, { discountAmount: (i.lines[0]?.discountAmount ?? 0) + 1 }), /discount/],
    ["exclusive tax that differs from the lines", (i) => ({ ...i, taxExclusive: i.taxExclusive + 1 }), /tax/],
    ["inclusive tax that differs from the lines", (i) => ({ ...i, taxInclusive: i.taxInclusive - 1 }), /tax/],
    ["a total that is not subtotal - discount + tax", (i) => ({ ...i, total: i.total + 1, amountDue: i.amountDue + 1 }), /total/],
    ["a shortfall credited for a positive total", (i) => ({ ...i, balanceCredited: 5 }), /balanceCredited/],
    ["credit applied beyond the total", (i) => ({ ...i, creditApplied: i.total + 1, amountDue: -1 }), /creditApplied/],
    ["negative credit applied", (i) => ({ ...i, creditApplied: -1, amountDue: i.total + 1 }), /creditApplied/],
    ["an amount due that is not total - credit", (i) => ({ ...i, amountDue: i.amountDue - 1 }), /amountDue/],
    ["more paid than due", (i) => ({ ...i, amountPaid: i.amountDue + 1 }), /amountPaid/],
    ["a negative payment", (i) => ({ ...i, amountPaid: -1 }), /amountPaid/],
    ["a paid invoice that is not fully paid", (i) => ({ ...i, status: "paid", amountPaid: i.amountDue - 1 }), /fully paid/],
  ])("refuses %s", (_what, tamper, message) => {
    const broken = tamper(good());
    expect(() => assertInvariants(broken)).toThrow(InvoiceInvariantError);
    expect(() => assertInvariants(broken)).toThrow(message);
  });

  it("names its error and prefixes the message", () => {
    const e = new InvoiceInvariantError("x");
    expect(e.name).toBe("InvoiceInvariantError");
    expect(e.message).toBe("invoice invariant broken: x");
    expect(e).toBeInstanceOf(Error);
  });
});

describe("payments on an invoice", () => {
  it("records partial payments and becomes paid when the last unit arrives", () => {
    const inv = recordFailedAttempt(invoiceFixture(1000), now + DAY, "declined");
    const part = applyPayment(inv, 400, now + 2 * DAY);
    expect(part).toMatchObject({ amountPaid: 400, status: "open", paidAt: null, nextAttemptAt: now + DAY, lastError: "declined" });
    expect(amountRemaining(part)).toBe(600);
    const full = applyPayment(part, 600, now + 3 * DAY);
    expect(full).toMatchObject({ amountPaid: 1000, status: "paid", paidAt: now + 3 * DAY, nextAttemptAt: null, lastError: null });
    expect(amountRemaining(full)).toBe(0);
    expect(() => assertInvariants(full)).not.toThrow();
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses a payment of %s", (amount) => {
    expect(() => applyPayment(invoiceFixture(1000), amount, now)).toThrow(ValidationError);
  });

  it("refuses to take more than is due", () => {
    expect(() => applyPayment(invoiceFixture(1000), 1001, now)).toThrow(ValidationError);
    expect(() => applyPayment(applyPayment(invoiceFixture(1000), 1000, now), 1, now)).toThrow(ValidationError);
  });

  it("refuses payments on a void invoice", () => {
    expect(() => applyPayment(voidInvoice(invoiceFixture(1000), now), 1, now)).toThrow(ValidationError);
  });

  it("counts failed attempts and remembers the next retry and the error", () => {
    const once = recordFailedAttempt(invoiceFixture(), now + DAY, "insufficient funds");
    const twice = recordFailedAttempt(once, null, "card stolen");
    expect([once.attemptCount, once.nextAttemptAt, once.lastError, once.status]).toEqual([1, now + DAY, "insufficient funds", "open"]);
    expect([twice.attemptCount, twice.nextAttemptAt, twice.lastError]).toEqual([2, null, "card stolen"]);
  });
});

describe("invoice status changes", () => {
  it("lists the five statuses", () => {
    expect(INVOICE_STATUSES).toEqual(["draft", "open", "paid", "void", "uncollectible"]);
  });

  it("marks only an open invoice uncollectible, and stops its retries", () => {
    const inv = markUncollectible(recordFailedAttempt(invoiceFixture(), now + DAY, "x"));
    expect([inv.status, inv.nextAttemptAt]).toEqual(["uncollectible", null]);
    for (const status of ["draft", "paid", "void", "uncollectible"] as const) {
      expect(() => markUncollectible(invoiceFixture(1000, { status })), status).toThrow(StateError); // BUG-57: a state conflict
    }
  });

  it("voids an open or draft invoice without payments, and stops its retries", () => {
    for (const status of ["open", "draft"] as const) {
      const v = voidInvoice(invoiceFixture(1000, { status, nextAttemptAt: now + DAY }), now + 5);
      expect([v.status, v.voidedAt, v.nextAttemptAt]).toEqual(["void", now + 5, null]);
    }
  });

  it("refuses to void a paid, void or uncollectible invoice, or one with a payment on it", () => {
    for (const status of ["paid", "void", "uncollectible"] as const) {
      expect(() => voidInvoice(invoiceFixture(1000, { status }), now), status).toThrow(StateError); // BUG-57: a state conflict
    }
    expect(() => voidInvoice(applyPayment(invoiceFixture(1000), 1, now), now)).toThrow(/refund it instead/);
  });

  it("is overdue only while open and strictly after its due date", () => {
    const inv = invoiceFixture(1000);
    const due = inv.dueAt as number;
    expect(isOverdue(inv, due)).toBe(false);
    expect(isOverdue(inv, due + 1)).toBe(true);
    expect(isOverdue({ ...inv, status: "paid" }, due + DAY)).toBe(false);
    expect(isOverdue({ ...inv, status: "uncollectible" }, due + DAY)).toBe(false);
    expect(isOverdue({ ...inv, dueAt: null }, due + DAY)).toBe(false);
  });
});

describe("numbers", () => {
  it("are <prefix>-<year>-<six digits>", () => {
    expect(formatInvoiceNumber("INV", 2026, 1)).toBe("INV-2026-000001");
    expect(formatInvoiceNumber("ACME", 2027, 123_456)).toBe("ACME-2027-123456");
    expect(formatInvoiceNumber("INV", 2026, 1_000_000)).toBe("INV-2026-1000000");
  });

  it("are given once, when the invoice is finalized", () => {
    const inv = invoiceFixture();
    const f = finalize(inv, "INV-2026-000007", now + 1);
    expect([f.number, f.finalizedAt]).toEqual(["INV-2026-000007", now + 1]);
    expect(finalize(f, "INV-2026-000008", now + 2)).toBe(f);
  });
});
