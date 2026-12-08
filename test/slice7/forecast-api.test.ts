import { Ajv } from "ajv";
import { afterEach, describe, expect, it } from "vitest";
import { mrrForecast } from "../../src/billing/forecast.js";
import { type TestServer, startServer } from "../api/server.js";

/** GET /v1/reports/mrr-forecast: the answer, the query checks, and that asking writes nothing. */

let t: TestServer;
afterEach(async () => {
  await t?.close();
});

const route = "/v1/reports/mrr-forecast";

async function world() {
  t = await startServer();
  const b = t.billing;
  const usd = b.createPlan({ name: "Seats", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
  const pro = b.createPlan({ name: "Pro", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });
  const eur = b.createPlan({ name: "Euro", currency: "EUR", interval: { unit: "year", count: 1 }, pricing: { model: "flat", amount: 29999 } });
  const c1 = b.createCustomer({ email: "a@example.com", name: "A" });
  const c2 = b.createCustomer({ email: "b@example.com", name: "B" });
  const s1 = (await b.createSubscription({ customerId: c1.id, planId: usd.id, quantity: 2 })).subscription;
  await b.createSubscription({ customerId: c2.id, planId: eur.id });
  b.scheduleChange(s1.id, { atPeriodEnd: true, planId: pro.id });
  return { usd, pro, eur };
}

function schema() {
  return new Ajv({ strict: false });
}

describe("GET /v1/reports/mrr-forecast", () => {
  it("answers with 12 months by default, per currency, opening at the MRR report's figure", async () => {
    await world();
    const r = await t.call("GET", route);
    expect(r.status).toBe(200);
    expect(r.body).toEqual(JSON.parse(JSON.stringify(mrrForecast(t.billing.ctx, { months: 12, currency: null }))));
    expect(r.body.asOf).toBe(t.clock.now());
    expect(r.body.months).toBe(12);
    const mrr = (await t.call("GET", "/v1/reports/mrr")).body;
    expect(r.body.currencies.map((c: any) => [c.currency, c.opening])).toEqual([["EUR", mrr.mrr.EUR], ["USD", mrr.mrr.USD]]);
    const usd = r.body.currencies[1];
    expect(usd.months[0]).toEqual({ month: "2025-02", at: Date.UTC(2025, 1, 1), opening: 2000, new: 0, expansion: 0, contraction: 0, churn: 0, closing: 2000, atRisk: 0, subscriptions: 1 });
    expect(usd.months[1]).toMatchObject({ month: "2025-03", expansion: 1000, closing: 3000 });
    // The published schema describes it (closed objects: no field more, none less).
    const doc = (await t.call("GET", "/openapi.json")).body;
    const validate = schema().compile({ $ref: "#/components/schemas/MrrForecast", components: doc.components });
    expect(validate(r.body), JSON.stringify(validate.errors)).toBe(true);
    expect(doc.paths["/v1/reports/mrr-forecast"].get["x-strict"]).toBe(true);
  });

  it("takes months (1 to 24) and one currency, in any case", async () => {
    await world();
    const r = await t.call("GET", `${route}?months=3&currency=usd`);
    expect(r.status).toBe(200);
    expect(r.body.months).toBe(3);
    expect(r.body.currencies.map((c: any) => c.currency)).toEqual(["USD"]);
    expect(r.body.currencies[0].months).toHaveLength(3);
    const one = await t.call("GET", `${route}?months=1`);
    expect(one.body.currencies.every((c: any) => c.months.length === 1)).toBe(true);
    const most = await t.call("GET", `${route}?months=24&currency=GBP`);
    expect(most.body.currencies).toHaveLength(1);
    expect(most.body.currencies[0].months).toHaveLength(24);
    expect(most.body.currencies[0].months.every((m: any) => m.closing === 0 && m.subscriptions === 0)).toBe(true);
  });

  const bad: Array<[string, RegExp]> = [
    ["months=0", /months must be a whole number from 1 to 24/],
    ["months=25", /months must be a whole number from 1 to 24/],
    ["months=-1", /months must be a whole number/],
    ["months=1.5", /months must be a whole number/],
    ["months=1e1", /months must be a whole number/],
    ["months=", /months must be a whole number/],
    ["months=%2012", /months must be a whole number/],
    ["months=12abc", /months must be a whole number/],
    ["months=%EF%BC%91%EF%BC%92", /months must be a whole number/],
    ["months=0x10", /months must be a whole number/],
    ["months=99999999999999999999", /months must be a whole number/],
    ["months=3&months=4", /months is given more than once/],
    ["currency=EUR&currency=USD", /currency is given more than once/],
    ["month=3", /unknown query parameter: month/],
    ["months=3&foo=1&bar=2", /unknown query parameters: foo, bar/],
    ["currency=US", /currency must be the three-letter code of a supported currency/],
    ["currency=XXX", /currency must be the three-letter code/],
    ["currency=EURO", /currency must be the three-letter code/],
    ["currency=", /currency must be the three-letter code/],
    ["currency=%E2%82%AC%E2%82%AC%E2%82%AC", /currency must be the three-letter code/],
    ["currency=__proto__", /currency must be the three-letter code/],
    ["__proto__=1", /unknown query parameter/],
  ];
  for (const [query, message] of bad) {
    it(`refuses ?${query}`, async () => {
      t = await startServer();
      const r = await t.call("GET", `${route}?${query}`);
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("validation_failed");
      expect(r.body.error.message).toMatch(message);
    });
  }

  it("keeps what it echoes short, however long the input", async () => {
    t = await startServer();
    const long = "9".repeat(5000);
    const r = await t.call("GET", `${route}?months=${long}&${"x".repeat(3000)}=1`);
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body).length).toBeLessThan(1000);
    const r2 = await t.call("GET", `${route}?currency=${"A".repeat(5000)}`);
    expect(r2.status).toBe(400);
    expect(JSON.stringify(r2.body).length).toBeLessThan(1000);
  });

  it("needs the API key, and only answers GET", async () => {
    t = await startServer();
    expect((await t.call("GET", route, undefined, { authorization: "Bearer wrong-key-0000000000" })).status).toBe(401);
    expect((await t.call("POST", route, {})).status).toBe(405);
  });

  it("writes nothing: no event, no change to any table", async () => {
    await world();
    const dump = () => ["subscriptions", "scheduled_changes", "invoices", "coupons", "customers", "events", "payments"].map((table) => t.store.db.all(`SELECT * FROM ${table} ORDER BY rowid`));
    const before = JSON.stringify(dump());
    for (const q of ["", "?months=24", "?currency=EUR", "?months=0"]) await t.call("GET", `${route}${q}`);
    expect(JSON.stringify(dump())).toBe(before);
  });
});
