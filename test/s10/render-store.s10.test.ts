/**
 * Slice 10, item 8: BUG-5, BUG-10, BUG-15, BUG-16, BUG-55 and BUG-17 fixed: exports and invoices, the store's
 * lookup columns, email checks, and the fake gateway's amount checks.
 */
import { describe, expect, it } from "vitest";
import { renderInvoiceHtml, renderInvoiceText, invoicesToCsv } from "../../src/core/render.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store, emailKey } from "../../src/storage/store.js";
import { ConflictError } from "../../src/util/errors.js";
import { isEmail } from "../../src/util/validate.js";
import { couponFixture, customerFixture, serveApi, useBilling } from "../helpers/index.js";

/** RFC 4180 fields of the second line of a CSV text whose fields are all quoted (enough for these checks). */
const rowsOf = (csv: string) => csv.trim().split("\n").slice(1).map((line) => [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => (m[1] as string).replace(/""/g, '"')));

async function downgraded() {
  const t = useBilling({ start: "2026-03-01T00:00:00Z" });
  t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
  const big = t.plan({ currency: "EUR", pricing: { model: "flat", amount: 10_000 } });
  const small = t.plan({ currency: "EUR", pricing: { model: "flat", amount: 5000 } });
  const made = await t.subscribe({ plan: big, customer: { country: "DE" } });
  t.at("2026-03-16T12:00:00Z");
  const { invoice } = await t.billing.changeSubscription(made.subscription.id, { planId: small.id });
  return { t, invoice: invoice!, customer: made.customer };
}

describe("BUG-5: amounts in the CSV export are plain numbers", () => {
  it("a downgrade's credit line and its negative tax come out as -50.00 and -9.50, not as quoted formula text", async () => {
    const { t, invoice } = await downgraded();
    // credit 100.00 x 1/2 = 50.00 with 19% = -9.50 tax; charge 50.00 x 1/2 = 25.00 with 4.75 tax
    const rows = rowsOf(invoicesToCsv([invoice]));
    expect(rows.map((r) => [r[5], r[7], r[8], r[9]])).toEqual([["proration_credit", "-50.00", "0.00", "-9.50"], ["proration_charge", "25.00", "0.00", "4.75"]]);
    const api = await serveApi(t);
    const csv = (await api("GET", "/v1/exports/invoices.csv?from=2026-03-01T00:00:00Z&to=2026-04-01T00:00:00Z")).text;
    expect(csv).toContain('"-50.00","0.00","-9.50"');
    expect(csv).not.toContain("'-");
  });

  it("still neutralises a formula in a text field, including one that looks like a negative amount followed by more", () => {
    const csv = invoicesToCsv([{
      id: "inv_x", number: "-1+1", status: "open", customerId: "=cmd()", currency: "USD", lines: [
        { id: "li_1", kind: "adjustment", description: "-12.34", quantity: 1, unitAmount: -1234, amount: -1234, discountAmount: 0, taxAmount: 0, periodStart: null, periodEnd: null, discountable: false, taxable: true },
      ],
    } as never]);
    const [row] = rowsOf(csv);
    expect(row?.slice(0, 3)).toEqual(["'-1+1", "open", "'=cmd()"]);
    expect(row?.[4]).toBe("'-12.34"); // a description is text, even when it looks like a number
    expect(row?.[7]).toBe("-12.34"); // the amount is a number
  });
});

describe("BUG-10: the HTML invoice shows what the text invoice shows", () => {
  it("a reverse-charge invoice: the statement and the buyer's tax id, in both versions", async () => {
    const t = useBilling({ start: "2026-03-01T00:00:00Z" });
    t.billing.setTaxConfig({ sellerCountry: "DE", reverseChargeCountries: ["DE", "FR"], rounding: "per_invoice" });
    t.billing.createTaxRate({ name: "TVA", country: "FR", percent: "20" });
    const { invoice, customer } = await t.subscribe({ plan: { currency: "EUR" }, customer: { country: "FR", business: true, taxId: "FR 12 345678901" } });
    expect(invoice?.reverseCharge).toBe(true);
    const html = renderInvoiceHtml(invoice!, customer, "Acme <GmbH>");
    const text = renderInvoiceText(invoice!, customer, "Acme <GmbH>");
    for (const out of [html, text]) {
      expect(out).toContain("Reverse charge: the customer accounts for the tax.");
      expect(out).toContain("FR12345678901");
    }
    expect(html).toContain("Acme &lt;GmbH&gt;");
  });

  it("a downgrade: 'Credited to your balance' with the amount, in both versions", async () => {
    const { invoice, customer } = await downgraded();
    // -50.00 - 9.50 + 25.00 + 4.75 = -29.75: total 0.00, 29.75 to the balance
    expect([invoice.total, invoice.balanceCredited]).toEqual([0, 2975]);
    expect(renderInvoiceHtml(invoice, customer)).toContain('<tr><td colspan="2">Credited to your balance</td><td class="n">29.75</td></tr>');
    expect(renderInvoiceText(invoice, customer)).toMatch(/Credited to your balance\s+29\.75/);
  });

  it("every total row of the text version has its HTML row, in the same order", async () => {
    const { invoice, customer } = await downgraded();
    const labels = ["Subtotal", "VAT 19%", "Total", "Credited to your balance", "Amount due"];
    const html = renderInvoiceHtml(invoice, customer);
    const text = renderInvoiceText(invoice, customer);
    const at = (s: string) => labels.map((l) => s.indexOf(l));
    for (const positions of [at(html), at(text)]) {
      expect(positions.every((p) => p >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
    }
  });
});

describe("BUG-15: the coupon code column follows the document", () => {
  it("finds a coupon by its new code only, and refuses a code another coupon has", () => {
    const s = Store.open(":memory:");
    try {
      const a = couponFixture({ id: "cpn_a", code: "SPRING" });
      s.putCoupon(a);
      s.putCoupon(couponFixture({ id: "cpn_b", code: "TAKEN" }));
      s.putCoupon({ ...a, code: "SUMMER" });
      expect(s.findCouponByCode("SUMMER")?.id).toBe("cpn_a");
      expect(s.findCouponByCode("SPRING")).toBeUndefined();
      expect(() => s.putCoupon({ ...a, code: "TAKEN" })).toThrow(ConflictError);
      expect(s.findCouponByCode("SUMMER")?.code).toBe("SUMMER"); // the refused change left it as it was
      expect(s.db.get("SELECT code FROM coupons WHERE id = 'cpn_a'")).toEqual({ code: "SUMMER" });
    } finally {
      s.close();
    }
  });
});

describe("BUG-16 and BUG-55: emails are well-formed text without control characters", () => {
  it("isEmail refuses lone surrogates and C0/C1 control characters, and accepts letters beyond ASCII", () => {
    for (const bad of ["a\uD800@x.io", "a\uDC00@x.io", "n\u0000b@x.io", "tab\u0009@x.io", "esc\u001b@x.io", "del\u007f@x.io", "c1\u0085@x.io", "c1\u009f@x.io"]) {
      expect(isEmail(bad), JSON.stringify(bad)).toBe(false);
    }
    for (const ok of ["zoë@example.test", "用户@例子.广告", "a\uD83D\uDE00@x.io", "o'brien+tag@x.io"]) expect(isEmail(ok), ok).toBe(true);
  });

  it("the API refuses such an email on create and on update (400)", async () => {
    const t = useBilling();
    const api = await serveApi(t);
    const c = t.customer();
    for (const email of ["a\uD800@x.io", "bell\u0007@x.io"]) {
      expect((await api("POST", "/v1/customers", { email, name: "X" })).status, JSON.stringify(email)).toBe(400);
      expect((await api("PATCH", `/v1/customers/${c.id}`, { email })).status, JSON.stringify(email)).toBe(400);
    }
  });

  it("the store keys emails with lone surrogates apart (written below the API), and others by lower case as before", () => {
    const s = Store.open(":memory:");
    try {
      s.insertCustomer(customerFixture({ id: "cus_a", email: "a\uD800@x.io" }));
      s.insertCustomer(customerFixture({ id: "cus_b", email: "a\uDC00@x.io" }));
      s.insertCustomer(customerFixture({ id: "cus_c", email: "Mixed.Case@X.io" }));
      expect(s.findCustomerByEmail("a\uD800@x.io")?.id).toBe("cus_a");
      expect(s.findCustomerByEmail("a\uDC00@x.io")?.id).toBe("cus_b");
      expect(s.findCustomerByEmail("mixed.case@x.io")?.id).toBe("cus_c");
      expect(emailKey("Mixed.Case@X.io")).toBe("mixed.case@x.io");
      expect(s.db.get("SELECT email_key FROM customers WHERE id = 'cus_c'")).toEqual({ email_key: "mixed.case@x.io" });
      expect(() => s.insertCustomer(customerFixture({ id: "cus_d", email: "A\uD800@X.IO" }))).toThrow(ConflictError); // same email, other case
    } finally {
      s.close();
    }
  });
});

describe("BUG-17: the fake gateway refuses amounts a real gateway refuses", () => {
  const charge = (g: FakeGateway, amount: number, key: string) => g.charge({ customerId: "cus_1", amount, currency: "USD", description: "x", idempotencyKey: key });

  it.each([0, -1, -1000, 10.5, 0.1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])("refuses to charge %s (invalid_amount), without charging", async (amount) => {
    const g = new FakeGateway();
    expect(await charge(g, amount, `k-${amount}`)).toMatchObject({ ok: false, code: "invalid_amount" });
    expect(g.totalCharged()).toBe(0);
  });

  it("refuses refunds of zero, negative or fractional amounts, so refunds can never add up to more than the charge", async () => {
    const g = new FakeGateway();
    const ch = await charge(g, 1000, "c1");
    for (const [i, amount] of [0, -500, 0.5].entries()) expect(await g.refund({ chargeRef: ch.ref, amount, currency: "USD", idempotencyKey: `r${i}` })).toMatchObject({ ok: false, code: "invalid_amount" });
    expect(await g.refund({ chargeRef: ch.ref, amount: 1000, currency: "USD", idempotencyKey: "full" })).toMatchObject({ ok: true });
    expect(await g.refund({ chargeRef: ch.ref, amount: 1, currency: "USD", idempotencyKey: "one-more" })).toMatchObject({ ok: false, code: "amount_too_large" });
  });

  it("answers a repeated invalid request with the same refusal (idempotent), and still charges valid amounts", async () => {
    const g = new FakeGateway();
    const first = await charge(g, -5, "same");
    expect(await charge(g, -5, "same")).toEqual(first);
    expect(await charge(g, 1, "one-cent")).toMatchObject({ ok: true });
    expect(g.totalCharged()).toBe(1);
  });
});
