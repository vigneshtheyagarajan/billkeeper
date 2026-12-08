/**
 * src/core/render.ts: invoices as plain text (emails, CLI), as HTML ("every dynamic value is escaped") and as CSV for
 * accountants ("fields are quoted and quote-escaped; formulas are neutralised").
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Customer } from "../../src/core/customer.js";
import { type Invoice, applyPayment, buildInvoice, finalize } from "../../src/core/invoice.js";
import { formatAmount } from "../../src/core/money.js";
import { invoicesToCsv, renderInvoiceHtml, renderInvoiceText } from "../../src/core/render.js";
import { DAY, buildArgs, couponFixture, lineFixture, taxRate, utc } from "../helpers/index.js";

const issued = utc("2026-03-01T20:00:00Z"); // already 2 March in the suite's local zone; invoices must say 1 Mar
const customer: Customer = {
  id: "cus_1", email: "anna@example.com", name: "Anna Example", currency: "EUR", country: "DE", region: null, taxId: "DE123456789",
  business: true, balance: 0, metadata: {}, createdAt: 0, deletedAt: null,
};

/** The demo invoice: 5 seats at 15.00, 20% off, 19% VAT, 10.00 of account credit, numbered. */
function demoInvoice(overrides: Partial<Parameters<typeof buildArgs>[0]> = {}): Invoice {
  const built = buildInvoice(buildArgs({
    currency: "EUR",
    now: issued,
    periodStart: issued,
    periodEnd: utc("2026-04-01T20:00:00Z"),
    lines: [lineFixture({ description: "Team x 5 (1 Mar 2026 to 1 Apr 2026)", quantity: 5, unitAmount: 1500, amount: 7500 })],
    coupon: couponFixture({ percentPpm: 200_000 }),
    taxRates: [taxRate({ name: "VAT", percentPpm: 190_000 })],
    creditAvailable: 1000,
    ...overrides,
  }));
  return finalize(built, "INV-2026-000001", issued);
}

/** Lines of text, trailing spaces removed. */
const linesOf = (text: string) => text.split("\n").map((l) => l.trimEnd());

describe("renderInvoiceText", () => {
  const text = renderInvoiceText(demoInvoice(), customer, "Acme Ltd");
  const rows = linesOf(text);

  it("starts with the seller, number, status, dates (in UTC), customer and period", () => {
    expect(rows.slice(0, 5)).toEqual([
      "Acme Ltd",
      "Invoice INV-2026-000001    status: open",
      "Date: 1 Mar 2026    Due: 15 Mar 2026",
      "Bill to: Anna Example <anna@example.com>   Tax id: DE123456789",
      "Period: 1 Mar 2026 to 1 Apr 2026",
    ]);
  });

  it("lists each line with its quantity, amount and discount", () => {
    expect(rows).toContainEqual(expect.stringMatching(/^Team x 5 \(1 Mar 2026 to 1 Apr 2026\)\s+5\s+75\.00$/));
    expect(rows).toContainEqual(expect.stringMatching(/^ {2}discount\s+-15\.00$/));
  });

  it("shows every total the invoice arithmetic produced", () => {
    expect(rows).toContainEqual(expect.stringMatching(/^Subtotal\s+75\.00$/));
    expect(rows).toContainEqual(expect.stringMatching(/^Discount\s+-15\.00$/));
    expect(rows).toContainEqual(expect.stringMatching(/^VAT 19%\s+11\.40$/));
    expect(rows).toContainEqual(expect.stringMatching(/^Total\s+71\.40$/));
    expect(rows).toContainEqual(expect.stringMatching(/^Credit applied\s+-10\.00$/));
    expect(rows).toContainEqual(expect.stringMatching(/^Amount due\s+61\.40$/));
  });

  it("right-aligns every amount in one column", () => {
    const amountRows = rows.filter((r) => /-?\d+\.\d{2}$/.test(r) && !r.startsWith("Date") && !r.startsWith("Period"));
    expect(amountRows.length).toBeGreaterThanOrEqual(7);
    expect(new Set(amountRows.map((r) => r.length)).size).toBe(1);
  });

  it("shows what is still due after partial payments", () => {
    const paidSome = applyPayment(demoInvoice(), 1000, issued + DAY);
    expect(linesOf(renderInvoiceText(paidSome, customer))).toContainEqual(expect.stringMatching(/^Amount due\s+51\.40$/));
  });

  it("marks included tax, reverse charge and credit to the balance", () => {
    const incl = demoInvoice({ taxRates: [taxRate({ name: "MwSt", percentPpm: 70_000, inclusive: true })], coupon: null, creditAvailable: 0 });
    expect(linesOf(renderInvoiceText(incl, customer))).toContainEqual(expect.stringMatching(/^MwSt 7% \(included\)\s+4\.91$/));
    const reverse = demoInvoice({ reverseCharge: true });
    expect(renderInvoiceText(reverse, customer)).toContain("Reverse charge: the customer accounts for the tax.");
    const credit = demoInvoice({ lines: [lineFixture({ kind: "proration_credit", description: "Unused time", amount: -5000 })], coupon: null, taxRates: [], creditAvailable: 0 });
    expect(linesOf(renderInvoiceText(credit, customer))).toContainEqual(expect.stringMatching(/^Credited to your balance\s+50\.00$/));
  });

  it("leaves out what is not there: number, customer, tax id, period, due date, discount, credit", () => {
    const plain = { ...buildInvoice(buildArgs({ now: issued, dueInMs: 0 })), dueAt: null };
    const out = renderInvoiceText(plain, { ...customer, taxId: null });
    expect(out).toContain("Invoice (draft)");
    expect(out).not.toMatch(/Tax id|Period:|Due:|Discount|Credit applied|Reverse charge|Credited/);
    expect(renderInvoiceText(plain, null)).not.toContain("Bill to");
    expect(renderInvoiceText(plain, null)).toMatch(/^Billkeeper\n/);
  });

  it("uses the currency's own decimals", () => {
    const yen = demoInvoice({ currency: "JPY", lines: [lineFixture({ amount: 7500 })], coupon: null, taxRates: [], creditAvailable: 0 });
    expect(linesOf(renderInvoiceText(yen, null))).toContainEqual(expect.stringMatching(/^Total\s+7500$/));
    expect(renderInvoiceText(yen, null)).toContain("Amount (JPY)");
  });
});

describe("renderInvoiceHtml", () => {
  it("shows the same totals as the text version", () => {
    const html = renderInvoiceHtml(demoInvoice(), customer, "Acme Ltd");
    for (const cell of ["75.00", "-15.00", "11.40", "71.40", "-10.00", "61.40"]) expect(html).toContain(`<td class="n">${cell}</td>`);
    expect(html).toContain("VAT 19%");
    expect(html).toContain("Invoice <strong>INV-2026-000001</strong>");
    expect(html).toContain("Date: 1 Mar 2026");
    expect(html).toMatch(/^<!doctype html>/);
  });

  it("escapes every dynamic value", () => {
    const evil = `<script>alert("x")</script>&'`;
    const inv = demoInvoice({ lines: [lineFixture({ description: evil, amount: 100 })], taxRates: [taxRate({ name: evil })] });
    const html = renderInvoiceHtml({ ...inv, number: evil }, { ...customer, name: evil, email: `${evil}@x.io` }, evil);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain(`"x"`);
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;");
  });

  it("escapes any text put into it (property)", () => {
    // An independent escaper: the five characters that matter in HTML text and attributes.
    const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    const escape = (t: string) => [...t].map((c) => ENTITIES[c] ?? c).join("");
    // Each value is wrapped in markers that fc.string() never produces, so its rendered form can be cut out exactly.
    const mark = (t: string) => `\u0001${t}\u0002`;
    const renderedValues = (html: string) => [...html.matchAll(/\u0001([^\u0001\u0002]*)\u0002/g)].map((m) => m[1]);
    fc.assert(
      fc.property(fc.string(), fc.string(), fc.string(), (description, name, seller) => {
        const inv = demoInvoice({ lines: [lineFixture({ description: mark(description), amount: 100 })], coupon: null, taxRates: [], creditAvailable: 0 });
        const html = renderInvoiceHtml(inv, { ...customer, name: mark(name) }, mark(seller));
        const values = renderedValues(html);
        expect(values).toContain(escape(description));
        expect(values).toContain(escape(name));
        expect(values).toContain(escape(seller));
        // Remove the template's own markup; what is left must contain no raw markup characters.
        const text = html.replace(/<\/?[a-z0-9]+(\s+[a-z-]+="[^"]*")*\s*>/g, "").replace(/<!doctype html>/, "");
        expect(text).not.toMatch(/[<>]/);
      }),
    );
  });

  // BUG-10 (docs/testing.md): the HTML invoice leaves out the reverse-charge statement, the customer's tax id and the
  // "credited to your balance" line that the text invoice shows. For an EU reverse-charge invoice the statement and the
  // buyer's VAT number are required on the invoice itself.
  it("BUG-10: shows the reverse-charge statement and the customer's tax id", () => {
    const html = renderInvoiceHtml(demoInvoice({ reverseCharge: true }), customer);
    expect(html).toContain("Reverse charge");
    expect(html).toContain("DE123456789");
  });

  it("BUG-10: shows credit given to the customer's balance", () => {
    const credit = demoInvoice({ lines: [lineFixture({ kind: "proration_credit", amount: -5000 })], coupon: null, taxRates: [], creditAvailable: 0 });
    const html = renderInvoiceHtml(credit, customer);
    expect(html).toContain("<td class=\"n\">-50.00</td>"); // the credit line itself is shown today
    expect(html).toMatch(/balance/i); // but nothing tells the customer the 50.00 went to their balance
  });
});

// ---------------------------------------------------------------- CSV

/** An RFC 4180 parser, written independently of the code under test. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const HEADER = ["invoice", "status", "customer", "currency", "line", "kind", "quantity", "amount", "discount", "tax", "period_start", "period_end"];

describe("invoicesToCsv", () => {
  it("writes a header and one row per invoice line", () => {
    // 20% off 75.00 + 60.00 = 27.00, split 15.00 / 12.00; 19% VAT on 60.00 + 48.00 = 20.52, split 11.40 / 9.12.
    const a = demoInvoice({ lines: [lineFixture({ description: "Seats", quantity: 5, amount: 7500, periodStart: issued, periodEnd: issued + 31 * DAY }), lineFixture({ kind: "usage", description: "API calls", quantity: 6000, amount: 6000 })] });
    const b = buildInvoice(buildArgs({ id: "inv_draft", currency: "USD", lines: [lineFixture({ description: "Basic", amount: 1000 })] }));
    const rows = parseCsv(invoicesToCsv([a, b]));
    expect(rows[0]).toEqual(HEADER);
    expect(rows.slice(1)).toEqual([
      ["INV-2026-000001", "open", "cus_fixture", "EUR", "Seats", "subscription", "5", "75.00", "15.00", "11.40", "2026-03-01T20:00:00.000Z", "2026-04-01T20:00:00.000Z"],
      ["INV-2026-000001", "open", "cus_fixture", "EUR", "API calls", "usage", "6000", "60.00", "12.00", "9.12", "", ""],
      ["inv_draft", "open", "cus_fixture", "USD", "Basic", "subscription", "1", "10.00", "0.00", "0.00", "", ""],
    ]);
  });

  it("quotes every field, doubles quotes, and keeps commas and newlines inside the field", () => {
    const inv = demoInvoice({ lines: [lineFixture({ description: 'Plan "Pro", annual\nsecond line', amount: 100 })] });
    const csv = invoicesToCsv([inv]);
    expect(csv).toContain('"Plan ""Pro"", annual\nsecond line"');
    expect(parseCsv(csv)[1]?.[4]).toBe('Plan "Pro", annual\nsecond line');
    expect(csv.endsWith("\n")).toBe(true);
  });

  it.each(["=HYPERLINK(\"http://x\")", "+1+1", "-2+3", "@SUM(A1)", "\tcmd", "\rcmd"])("neutralises a formula in a text field: %j", (description) => {
    const inv = demoInvoice({ lines: [lineFixture({ description, amount: 100 })] });
    expect(parseCsv(invoicesToCsv([inv]))[1]?.[4]).toBe(`'${description}`);
  });

  it("writes only the header when there are no invoices", () => {
    expect(invoicesToCsv([])).toBe(`${HEADER.join(",")}\n`);
  });

  // BUG-5 (docs/testing.md): amounts go through the formula guard as text, so every negative amount (credit lines,
  // negative tax) comes out as "'-12.34" and a spreadsheet reads it as text, not a number.
  it("BUG-5: writes negative amounts as plain numbers", () => {
    const inv = demoInvoice({ lines: [lineFixture({ kind: "proration_credit", description: "Unused time", amount: -1234 }), lineFixture({ amount: 5000 })], coupon: null, creditAvailable: 0 });
    const row = parseCsv(invoicesToCsv([inv]))[1] as string[];
    expect(row[7]).toBe("-12.34");
    expect(row[9]).toMatch(/^-\d+\.\d{2}$/);
  });

  it("round-trips any descriptions and non-negative amounts through a standard CSV parser (property)", () => {
    fc.assert(
      fc.property(fc.array(fc.record({ description: fc.string(), amount: fc.integer({ min: 0, max: 1e9 }), quantity: fc.nat({ max: 1e6 }) }), { minLength: 1, maxLength: 6 }), (specs) => {
        const inv = buildInvoice(buildArgs({ lines: specs.map((s) => lineFixture(s)) }));
        const rows = parseCsv(invoicesToCsv([inv]));
        expect(rows).toHaveLength(specs.length + 1);
        specs.forEach((s, i) => {
          const row = rows[i + 1] as string[];
          expect(row).toHaveLength(HEADER.length);
          expect(row[4]).toBe(/^[=+\-@\t\r]/.test(s.description) ? `'${s.description}` : s.description);
          expect(row[6]).toBe(String(s.quantity));
          expect(row[7]).toBe(formatAmount(s.amount, "USD"));
        });
      }),
    );
  });
});
