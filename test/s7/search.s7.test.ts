/**
 * Slice 7, item 5: search (src/billing/search.ts and the two /v1/search routes).
 *
 * Invoices: every filter alone and combined, boundaries (from inclusive, to exclusive, totals inclusive, overdue
 * strictly after the due time), newest-first order with ties broken by id, the limit, and reading past the store's
 * 500-row pages. Customers: case-insensitive substring on name and email, exact tax id, deleted customers left out,
 * id order, the limit, very long text and text that looks like a query language.
 */
import { describe, expect, it } from "vitest";
import { searchCustomers, searchInvoices } from "../../src/billing/search.js";
import type { Invoice } from "../../src/core/invoice.js";
import { DAY, customerFixture, errorOf, invoiceFixture, serveApi, useBilling, utc } from "../helpers/index.js";
import { rows } from "./helpers.s7.js";

const START = "2026-01-15T09:30:00Z";
const ids = (xs: Array<{ id: string }>) => xs.map((x) => x.id);

/**
 * Eight invoices, two customers, all four statuses, totals 500 to 4000, issued on four different days. No billing run
 * happens, so nothing renews and b's declined invoices stay open.
 *   day 0:  a1 paid 1000, b1 open 2000, b2 open 500
 *   day 10: a2 paid 4000, b3 void 3000
 *   day 20: b4 uncollectible 1500
 *   day 25: a3 paid 1000 and a4 paid 4000, in the same millisecond (their order comes from their ids)
 */
async function world() {
  const t = useBilling({ start: START });
  const a = t.customer({ name: "Alice Able" });
  const b = t.customer({ name: "Bob Baker" });
  t.gateway.decline(b.id, "insufficient_funds");
  const plan = (amount: number) => t.plan({ currency: "EUR", pricing: { model: "flat", amount } });
  const buy = async (c: typeof a, amount: number) => (await t.subscribe({ customer: c, plan: plan(amount) })).invoice!;
  const a1 = await buy(a, 1000);
  const b1 = await buy(b, 2000);
  const b2 = await buy(b, 500);
  t.advanceDays(10);
  const a2 = await buy(a, 4000);
  const b3 = await buy(b, 3000);
  t.billing.voidInvoice(b3.id);
  t.advanceDays(10);
  const b4 = await buy(b, 1500);
  t.billing.markUncollectible(b4.id);
  t.advanceDays(5);
  const a3 = await buy(a, 1000);
  const a4 = await buy(a, 4000);
  const reload = (i: Invoice) => t.store.requireInvoice(i.id);
  return { t, a, b, inv: { a1: reload(a1), b1: reload(b1), b2: reload(b2), a2: reload(a2), b3: reload(b3), b4: reload(b4), a3: reload(a3), a4: reload(a4) } };
}

/** Newest first, ties by id descending: the documented order, computed independently. */
const newestFirst = (xs: Invoice[]) => [...xs].sort((x, y) => y.createdAt - x.createdAt || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));

describe("invoice search", () => {
  it("with no filter returns every invoice, newest first, ties broken by id", async () => {
    const { t } = await world();
    const all = rows<Invoice>(t, "invoices");
    expect(all).toHaveLength(8);
    expect(ids(searchInvoices(t.ctx, {}))).toEqual(ids(newestFirst(all)));
  });

  it("filters by each status", async () => {
    const { t, inv } = await world();
    const statuses = (s: string) => ids(searchInvoices(t.ctx, { status: s })).sort();
    expect(statuses("paid")).toEqual(ids([inv.a1, inv.a2, inv.a3, inv.a4]).sort());
    expect(statuses("open")).toEqual(ids([inv.b1, inv.b2]).sort());
    expect(statuses("void")).toEqual([inv.b3.id]);
    expect(statuses("uncollectible")).toEqual([inv.b4.id]);
    expect(statuses("draft")).toEqual([]);
    expect(statuses("no-such-status")).toEqual([]); // D43: not refused, just nothing matches
  });

  it("filters by customer, alone and with a status", async () => {
    const { t, a, b, inv } = await world();
    expect(ids(searchInvoices(t.ctx, { customerId: a.id })).sort()).toEqual(ids([inv.a1, inv.a2, inv.a3, inv.a4]).sort());
    expect(ids(searchInvoices(t.ctx, { customerId: b.id, status: "open" })).sort()).toEqual(ids([inv.b1, inv.b2]).sort());
    expect(searchInvoices(t.ctx, { customerId: "cus_nobody000000000" })).toEqual([]);
  });

  it("filters by issue time, from inclusive and to exclusive", async () => {
    const { t, inv } = await world();
    const day10 = utc(START) + 10 * DAY;
    expect(ids(searchInvoices(t.ctx, { from: day10, to: day10 + 1 })).sort()).toEqual(ids([inv.a2, inv.b3]).sort());
    expect(ids(searchInvoices(t.ctx, { to: day10 })).sort()).toEqual(ids([inv.a1, inv.b1, inv.b2]).sort());
    expect(ids(searchInvoices(t.ctx, { from: day10 + 1 })).sort()).toEqual(ids([inv.b4, inv.a3, inv.a4]).sort());
  });

  it("filters by total, both bounds inclusive", async () => {
    const { t, inv } = await world();
    expect(ids(searchInvoices(t.ctx, { minTotal: 1500, maxTotal: 3000 })).sort()).toEqual(ids([inv.b1, inv.b3, inv.b4]).sort());
    expect(ids(searchInvoices(t.ctx, { minTotal: 4000 })).sort()).toEqual(ids([inv.a2, inv.a4]).sort());
    expect(ids(searchInvoices(t.ctx, { maxTotal: 500 }))).toEqual([inv.b2.id]);
    expect(searchInvoices(t.ctx, { minTotal: 3001, maxTotal: 3999 })).toEqual([]);
    expect(searchInvoices(t.ctx, { minTotal: 5000, maxTotal: 100 })).toEqual([]); // crossed bounds: nothing, not an error
  });

  it("filters overdue invoices: open, and due strictly before the given time", async () => {
    const { t, inv } = await world();
    const due = inv.b1.dueAt as number; // b1 and b2 were issued together, so they are due together
    expect(searchInvoices(t.ctx, { overdueAt: due })).toEqual([]);
    expect(ids(searchInvoices(t.ctx, { overdueAt: due + 1 })).sort()).toEqual(ids([inv.b1, inv.b2]).sort());
    // b4 is past due too, but uncollectible: only open invoices count as overdue.
    expect(ids(searchInvoices(t.ctx, { overdueAt: utc("2030-01-01T00:00:00Z") })).sort()).toEqual(ids([inv.b1, inv.b2]).sort());
  });

  it("combines every filter with AND", async () => {
    const { t, b, inv } = await world();
    const f = { status: "open", customerId: b.id, from: utc(START), to: utc(START) + 1, minTotal: 1000, maxTotal: 2000, overdueAt: (inv.b1.dueAt as number) + 1 };
    expect(ids(searchInvoices(t.ctx, f))).toEqual([inv.b1.id]);
    for (const key of Object.keys(f) as Array<keyof typeof f>) {
      // Dropping any one filter can only widen the result.
      const wider = { ...f };
      delete wider[key];
      expect(ids(searchInvoices(t.ctx, wider))).toContain(inv.b1.id);
    }
  });

  it("applies the limit after sorting, from 1 to 1000", async () => {
    const { t } = await world();
    const all = ids(searchInvoices(t.ctx, {}));
    expect(ids(searchInvoices(t.ctx, {}, 3))).toEqual(all.slice(0, 3));
    expect(ids(searchInvoices(t.ctx, {}, 1))).toEqual(all.slice(0, 1));
    for (const bad of [0, -1, 1001]) expect(() => searchInvoices(t.ctx, {}, bad)).toThrow(expect.objectContaining({ code: "validation_failed" }));
    expect(() => searchInvoices(t.ctx, { from: 10, to: 10 })).toThrow(expect.objectContaining({ code: "validation_failed" }));
  });

  it("reads past the store's 500-row pages: the newest 1000 of 1,201 invoices", async () => {
    const t = useBilling({ start: START });
    const c = t.customer();
    t.store.tx(() => {
      for (let i = 0; i < 1201; i++) {
        t.store.putInvoice(invoiceFixture(100 + i, { id: `in_bulk${String(i).padStart(5, "0")}`, customerId: c.id, subscriptionId: null, status: "open", createdAt: utc(START) + i * 1000 }));
      }
    });
    const found = searchInvoices(t.ctx, { status: "open" }, 1000);
    expect(found).toHaveLength(1000);
    expect(found[0]?.id).toBe("in_bulk01200");
    expect(found.at(-1)?.id).toBe("in_bulk00201");
    expect(searchInvoices(t.ctx, { minTotal: 1299 }, 1000)).toHaveLength(2);
  });
});

describe("invoice search over HTTP", () => {
  it("passes every filter through, with overdue=true meaning overdue now", async () => {
    const { t, a, b, inv } = await world();
    const api = await serveApi(t);
    const q = async (query: string) => ((await api("GET", `/v1/search/invoices?${query}`)).body.items as Invoice[]).map((i) => i.id).sort();
    expect(await q(`status=paid&customerId=${a.id}`)).toEqual(ids([inv.a1, inv.a2, inv.a3, inv.a4]).sort());
    expect(await q("minTotal=1500&maxTotal=3000")).toEqual(ids([inv.b1, inv.b3, inv.b4]).sort());
    expect(await q("from=2026-01-25T09:30:00Z&to=2026-01-25T09:30:00.001Z")).toEqual(ids([inv.a2, inv.b3]).sort());
    expect(await q(`overdue=true&customerId=${b.id}`)).toEqual(ids([inv.b1, inv.b2]).sort());
    expect(await q("overdue=false")).toHaveLength(8); // anything but "true" is no filter
    expect(await q("limit=2")).toHaveLength(2);
    for (const bad of ["limit=0", "limit=1001", "limit=abc", "limit=2.5"]) expect((await api("GET", `/v1/search/invoices?${bad}`)).status, bad).toBe(400);
  });

  it("BUG-42 fixed: a total that is not a whole number is refused with the field named, never silently dropped", async () => {
    const { t } = await world();
    const api = await serveApi(t);
    // Before the fix all four answered 200: "abc" became NaN (no filter, all 8 invoices) and "maxTotal=" became 0.
    for (const [bad, field] of [["minTotal=abc", "minTotal"], ["maxTotal=ten", "maxTotal"], ["minTotal=1e999", "minTotal"], ["maxTotal=", "maxTotal"]]) {
      const r = await api("GET", `/v1/search/invoices?${bad}`);
      expect([r.status, errorOf(r.body).message], bad).toEqual([400, `${field} must be a whole number of minor units`]);
    }
  });

  it("BUG-42: a total that is not a whole number is refused with 400", async () => {
    const { t } = await world();
    const api = await serveApi(t);
    for (const bad of ["minTotal=abc", "maxTotal=ten", "minTotal=12.5", "maxTotal="]) {
      expect((await api("GET", `/v1/search/invoices?${bad}`)).status, bad).toBe(400);
    }
  });
});

describe("customer search", () => {
  async function people() {
    const t = useBilling({ start: START });
    const made = {
      anna: t.customer({ name: "Anna Schmidt", email: "anna@firma.example" }),
      bert: t.customer({ name: "Bert O'Brien", email: "bert.obrien@example.test" }),
      ecole: t.customer({ name: "ÉCOLE Supérieure", email: "contact@ecole.example" }),
      pure: t.customer({ name: "100% Pure_Co", email: "hello@pure.example" }),
      taxed: t.customer({ name: "Taxed GmbH", email: "billing@taxed.example", country: "DE", business: true, taxId: "de 123 456 789" }),
      gone: t.customer({ name: "Anna Gone", email: "anna.gone@example.test" }),
    };
    t.billing.deleteCustomer(made.gone.id);
    return { t, ...made };
  }
  const found = (list: Array<{ id: string }>) => ids(list).sort();

  it("matches a substring of the name or the email, ignoring case, and leaves deleted customers out", async () => {
    const { t, anna, bert } = await people();
    expect(found(searchCustomers(t.ctx, "ANNA"))).toEqual([anna.id]);
    expect(found(searchCustomers(t.ctx, "  schmidt  "))).toEqual([anna.id]); // trimmed
    expect(found(searchCustomers(t.ctx, "FIRMA.EXAMPLE"))).toEqual([anna.id]);
    expect(found(searchCustomers(t.ctx, "o'b"))).toEqual([bert.id]);
    expect(found(searchCustomers(t.ctx, "bert.obrien@"))).toEqual([bert.id]);
    expect(searchCustomers(t.ctx, "gone")).toEqual([]);
  });

  it("matches an exact tax id in its stored form, not a part of it (D43: spaces are not stripped from the query)", async () => {
    const { t, taxed } = await people();
    expect(taxed.taxId).toBe("DE123456789");
    expect(found(searchCustomers(t.ctx, "de123456789"))).toEqual([taxed.id]);
    expect(searchCustomers(t.ctx, "DE1234")).toEqual([]);
    expect(searchCustomers(t.ctx, "de 123 456 789")).toEqual([]);
  });

  it("lower-cases accented capitals, and does not normalize Unicode forms (D43)", async () => {
    const { t, ecole } = await people();
    expect(found(searchCustomers(t.ctx, "école"))).toEqual([ecole.id]);
    expect(found(searchCustomers(t.ctx, "supÉrieure"))).toEqual([ecole.id]);
    expect(searchCustomers(t.ctx, "e\u0301cole")).toEqual([]); // "é" as e + combining accent
  });

  it("treats query-language text literally", async () => {
    const { t, pure, bert } = await people();
    expect(found(searchCustomers(t.ctx, "0%"))).toEqual([pure.id]);
    expect(found(searchCustomers(t.ctx, "e_c"))).toEqual([pure.id]);
    expect(found(searchCustomers(t.ctx, "'b"))).toEqual([bert.id]);
    for (const q of ["%%", "__", "' OR '1'='1", "'; DROP TABLE customers; --", ".*", "(?:)", "[a-z]", "\\\\", "$where", "*:*", "a\u0000b", "🙂🙂"]) {
      expect(searchCustomers(t.ctx, q), q).toEqual([]);
    }
    expect(t.store.listCustomers(100, null).items).toHaveLength(5); // nothing was dropped
  });

  it("refuses fewer than 2 characters after trimming, and accepts very long text", async () => {
    const { t } = await people();
    for (const q of ["", " ", "a", "  a  ", "\n\t"]) expect(() => searchCustomers(t.ctx, q), JSON.stringify(q)).toThrow(expect.objectContaining({ code: "validation_failed" }));
    expect(searchCustomers(t.ctx, "an")).toHaveLength(1);
    const started = performance.now();
    expect(searchCustomers(t.ctx, "x".repeat(1_000_000))).toEqual([]);
    expect(searchCustomers(t.ctx, "anna".repeat(10_000))).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("returns matches in id order and stops at the limit, across the store's 500-row pages", async () => {
    const t = useBilling({ start: START });
    t.store.tx(() => {
      for (let i = 0; i < 1201; i++) t.store.putCustomer(customerFixture({ id: `cus_bulk${String(i).padStart(5, "0")}`, name: i % 2 === 0 ? "Even Bulk" : "Odd Bulk" }));
    });
    const evens = searchCustomers(t.ctx, "even", 1000);
    expect(evens).toHaveLength(601);
    expect(ids(evens)).toEqual([...ids(evens)].sort());
    expect(ids(searchCustomers(t.ctx, "bulk", 3))).toEqual(["cus_bulk00000", "cus_bulk00001", "cus_bulk00002"]);
    expect(searchCustomers(t.ctx, "bulk", 1200)).toHaveLength(1200);
  });

  it("over HTTP: q is required, the limit is 1 to 200 (default 50), long and odd text is answered", async () => {
    const { t, anna, pure } = await people();
    const api = await serveApi(t);
    const q = async (query: string) => api("GET", `/v1/search/customers?${query}`);
    expect(ids((await q("q=anna")).body.items)).toEqual([anna.id]);
    expect(ids((await q(`q=${encodeURIComponent("100% Pure_Co")}`)).body.items)).toEqual([pure.id]);
    expect(ids((await q(`q=${encodeURIComponent("q=anna&limit=5")}`)).body.items)).toEqual([]);
    expect((await q(`q=${"y".repeat(4000)}`)).body.items).toEqual([]);
    const missing = await q("");
    expect(missing.status).toBe(400);
    expect(errorOf(missing.body).message).toMatch(/at least 2 characters/);
    for (const bad of ["q=an&limit=0", "q=an&limit=201", "q=an&limit=x"]) expect((await q(bad)).status, bad).toBe(400);
  });

  it("D43: called directly with limit 0, the function still returns the first match (only the route checks the limit)", async () => {
    const { t } = await people();
    expect(searchCustomers(t.ctx, "example", 0)).toHaveLength(1);
  });
});
