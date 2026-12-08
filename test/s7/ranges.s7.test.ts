/**
 * Slice 7, item 2: date ranges of the read side. Revenue, statements, invoice search and the CSV export all take a
 * half-open range [from, to) of UTC instants; over HTTP, `from` and `to` are ISO-8601 times with a zone.
 *
 * Boundary invoices are issued at 11:59:59.999 and 12:00:00.000 UTC on 10 March 2026 and around the 2026/2027 year
 * end, so every test below can say exactly which side of a boundary each invoice falls on.
 */
import { describe, expect, it } from "vitest";
import { revenueReport } from "../../src/billing/reports.js";
import { searchInvoices } from "../../src/billing/search.js";
import { customerStatement } from "../../src/billing/statements.js";
import { DAY, errorOf, serveApi, useBilling, utc } from "../helpers/index.js";

/** One customer, one EUR plan; invoices (paid at once) at the given instants, in order. */
async function invoicesAt(times: string[]) {
  const t = useBilling({ start: times[0] as string });
  const customer = t.customer();
  const ids: string[] = [];
  let amount = 100;
  for (const time of times) {
    t.at(time);
    const plan = t.plan({ currency: "EUR", pricing: { model: "flat", amount } });
    const { subscription, invoice } = await t.subscribe({ customer, plan });
    t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false }); // no renewals get in the way
    ids.push(invoice!.id);
    amount *= 2;
  }
  return { t, customer, ids };
}

const MIDDAY = ["2026-03-10T11:59:59.999Z", "2026-03-10T12:00:00.000Z"];
const YEAR_END = ["2026-12-31T23:59:59.999Z", "2027-01-01T00:00:00.000Z"];

describe("an empty range", () => {
  it("gives a revenue report with nothing in it, and a statement with no lines", async () => {
    const { t, customer } = await invoicesAt(MIDDAY);
    const at = utc("2026-03-10T12:00:00Z");
    expect(revenueReport(t.ctx, at, at)).toEqual({ from: at, to: at, invoiced: {}, collected: {}, refunded: {}, tax: {}, discounts: {}, invoices: 0 });
    // The statement still knows what was owed before the range: 100 invoiced and paid, so 0.
    expect(customerStatement(t.ctx, customer.id, at, at)).toMatchObject({ openingOwed: 0, closingOwed: 0, lines: [] });
  });

  it("is refused by invoice search, which requires from < to (D41: reports allow it)", async () => {
    const { t } = await invoicesAt(MIDDAY);
    const at = utc("2026-03-10T12:00:00Z");
    expect(() => searchInvoices(t.ctx, { from: at, to: at })).toThrow(expect.objectContaining({ code: "validation_failed" }));
  });

  it("finds nothing in a range before the first invoice or after the last one", async () => {
    const { t } = await invoicesAt(MIDDAY);
    expect(revenueReport(t.ctx, utc("2025-01-01T00:00:00Z"), utc("2026-01-01T00:00:00Z")).invoices).toBe(0);
    expect(revenueReport(t.ctx, utc("2026-03-10T12:00:00.001Z"), utc("2030-01-01T00:00:00Z")).invoices).toBe(0);
    expect(searchInvoices(t.ctx, { from: utc("2026-03-11T00:00:00Z") })).toEqual([]);
  });
});

describe("a range ending in the middle of the day", () => {
  it("includes an invoice 1 ms before `to` and leaves out the one at `to`", async () => {
    const { t, customer, ids } = await invoicesAt(MIDDAY);
    const to = utc("2026-03-10T12:00:00Z");
    expect(revenueReport(t.ctx, 0, to)).toMatchObject({ invoiced: { EUR: 100 }, invoices: 1 });
    expect(revenueReport(t.ctx, to, to + DAY)).toMatchObject({ invoiced: { EUR: 200 }, invoices: 1 });
    expect(searchInvoices(t.ctx, { to }).map((i) => i.id)).toEqual([ids[0]]);
    expect(searchInvoices(t.ctx, { from: to }).map((i) => i.id)).toEqual([ids[1]]);
    const s = customerStatement(t.ctx, customer.id, 0, to);
    expect(s.lines.map((l) => [l.kind, l.amount])).toEqual([["invoice", 100], ["payment", -100]]);
    expect(customerStatement(t.ctx, customer.id, to, to + 1).lines.map((l) => l.amount)).toEqual([200, -200]);
  });

  it("reads a zone offset as the same instant: 12:00Z is 01:45+13:45 the next day", async () => {
    const { t } = await invoicesAt(MIDDAY);
    const api = await serveApi(t);
    const utcRange = await api("GET", "/v1/reports/revenue?from=2026-03-10T00:00:00Z&to=2026-03-10T12:00:00Z");
    const offsetRange = await api("GET", "/v1/reports/revenue?from=2026-03-10T13:45:00%2B13:45&to=2026-03-11T01:45:00%2B13:45");
    expect(utcRange.body).toMatchObject({ invoiced: { EUR: 100 }, invoices: 1 });
    expect(offsetRange.body).toEqual(utcRange.body);
  });
});

describe("a range across the year end", () => {
  it("counts invoices from both years, numbered separately, and none twice", async () => {
    const { t, customer, ids } = await invoicesAt(YEAR_END);
    const from = utc("2026-12-01T00:00:00Z");
    const to = utc("2027-02-01T00:00:00Z");
    expect(t.store.requireInvoice(ids[0] as string).number).toBe("INV-2026-000001");
    expect(t.store.requireInvoice(ids[1] as string).number).toBe("INV-2027-000001");
    expect(revenueReport(t.ctx, from, to)).toMatchObject({ invoiced: { EUR: 300 }, invoices: 2 });
    const newYear = utc("2027-01-01T00:00:00Z");
    const before = revenueReport(t.ctx, from, newYear);
    const after = revenueReport(t.ctx, newYear, to);
    expect([before.invoiced, after.invoiced]).toEqual([{ EUR: 100 }, { EUR: 200 }]);
    expect(searchInvoices(t.ctx, { from, to }).map((i) => i.number)).toEqual(["INV-2027-000001", "INV-2026-000001"]);
    // A statement for January 2027 opens with what December left owing (nothing: both invoices were paid).
    const jan = customerStatement(t.ctx, customer.id, newYear, to);
    expect(jan).toMatchObject({ openingOwed: 0, closingOwed: 0 });
    expect(jan.lines.map((l) => l.reference)).toContain("INV-2027-000001");
  });

  it("carries an unpaid December invoice into January's opening balance", async () => {
    const t = useBilling({ start: "2026-12-31T23:00:00Z" });
    const customer = t.customer();
    t.gateway.decline(customer.id, "insufficient_funds");
    await t.subscribe({ customer, plan: { currency: "EUR", pricing: { model: "flat", amount: 4200 } } });
    t.at("2027-01-05T00:00:00Z");
    const s = customerStatement(t.ctx, customer.id, utc("2027-01-01T00:00:00Z"), utc("2027-02-01T00:00:00Z"));
    expect(s).toMatchObject({ openingOwed: 4200, closingOwed: 4200, lines: [] });
  });
});

describe("invalid ranges over HTTP", () => {
  const endpoints = ["/v1/reports/revenue", "/v1/search/invoices", "/v1/exports/invoices.csv"];

  it("refuses times that are not ISO-8601 with a zone, with a 400 naming the parameter", async () => {
    const { t, customer } = await invoicesAt(MIDDAY);
    const api = await serveApi(t);
    for (const path of [...endpoints, `/v1/customers/${customer.id}/statement`]) {
      for (const bad of ["yesterday", "2026-03-10", "2026-03-10T12:00:00", "1773144000000", "2026-03-10T12:00:00+13:45"]) {
        // The last one is a raw "+" in a query string, which arrives as a space: it must be sent as %2B.
        const r = await api("GET", `${path}?from=${bad}`);
        expect(r.status, `${path} from=${bad}`).toBe(400);
        expect(errorOf(r.body)).toMatchObject({ code: "validation_failed" });
        expect(errorOf(r.body).message).toMatch(/^from /);
      }
    }
  });

  it("refuses a reversed range in search", async () => {
    const { t } = await invoicesAt(MIDDAY);
    const api = await serveApi(t);
    const r = await api("GET", "/v1/search/invoices?from=2026-04-01T00:00:00Z&to=2026-03-01T00:00:00Z");
    expect(r.status).toBe(400);
    expect(errorOf(r.body).message).toBe("from must be before to");
  });

  it("BUG-40 fixed: over HTTP a reversed range is a 400 for the revenue report and the statement, an empty one still a 200", async () => {
    const { t, customer } = await invoicesAt(MIDDAY);
    const api = await serveApi(t);
    const rev = await api("GET", "/v1/reports/revenue?from=2026-04-01T00:00:00Z&to=2026-03-01T00:00:00Z");
    expect([rev.status, errorOf(rev.body).code]).toEqual([400, "validation_failed"]); // was 200 with an empty report
    const st = await api("GET", `/v1/customers/${customer.id}/statement?from=2026-04-01T00:00:00Z&to=2026-03-01T00:00:00Z`);
    expect([st.status, errorOf(st.body).code]).toEqual([400, "validation_failed"]); // was 200 with no lines
    const empty = await api("GET", "/v1/reports/revenue?from=2026-04-01T00:00:00Z&to=2026-04-01T00:00:00Z");
    expect(empty.status).toBe(200); // D41
  });

  it("BUG-40: a reversed range is refused by the revenue report, as search refuses it", async () => {
    const { t } = await invoicesAt(MIDDAY);
    const api = await serveApi(t);
    const r = await api("GET", "/v1/reports/revenue?from=2026-04-01T00:00:00Z&to=2026-03-01T00:00:00Z");
    expect(r.status).toBe(400);
  });

  it("BUG-40: a reversed range is refused by the customer statement", async () => {
    const { t, customer } = await invoicesAt(MIDDAY);
    expect(() => customerStatement(t.ctx, customer.id, utc("2026-04-01T00:00:00Z"), utc("2026-03-01T00:00:00Z"))).toThrow(
      expect.objectContaining({ code: "validation_failed" }),
    );
  });

  it("BUG-4: an impossible date in a report range is refused (today 30 February is read as 2 March)", async () => {
    const { t } = await invoicesAt(MIDDAY);
    const api = await serveApi(t);
    const r = await api("GET", "/v1/reports/revenue?from=2026-02-30T00:00:00Z&to=2026-04-01T00:00:00Z");
    expect(r.status).toBe(400);
  });

  it("uses the documented defaults: revenue and CSV cover the last 31 days up to now, statements everything up to now", async () => {
    const { t, customer } = await invoicesAt(["2026-02-01T00:00:00Z", "2026-03-10T12:00:00Z"]);
    t.at("2026-03-10T12:00:00Z"); // the second invoice was issued this very millisecond: `to` = now + 1 includes it
    const api = await serveApi(t);
    expect((await api("GET", "/v1/reports/revenue")).body).toMatchObject({ invoiced: { EUR: 200 }, invoices: 1 });
    const csv = (await api("GET", "/v1/exports/invoices.csv")).text.trim().split("\n");
    expect(csv).toHaveLength(2); // header and the March invoice; 1 February is more than 31 days back
    const st = (await api("GET", `/v1/customers/${customer.id}/statement`)).body;
    expect(st).toMatchObject({ from: 0, to: t.now() + 1 });
    expect(st.lines).toHaveLength(4);
  });
});
