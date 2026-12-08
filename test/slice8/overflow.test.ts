import { afterEach, describe, expect, it } from "vitest";
import { type TestServer, startServer } from "../api/server.js";

/**
 * Item 6: money overflow. A huge quantity times a huge price, through a scheduled change, the upcoming-invoice preview
 * and the MRR forecast, over the HTTP API. Every answer is either exact or a clean error: no NaN, no Infinity, no null
 * where an amount belongs, and no number past 2^53 (where whole numbers stop being exact).
 */

let t: TestServer;
afterEach(async () => {
  await t?.close();
});

const MAX_PRICE = 10_000_000_000; // the largest amount a plan may have
const CAP = 1_000_000_000_000_000; // the most one period may cost

/** Every number anywhere in the JSON is a safe integer (or a non-amount like a version), and the text has no NaN. */
function expectExactNumbers(body: unknown, text: string) {
  expect(text).not.toMatch(/NaN|Infinity/);
  const walk = (v: unknown, path: string): void => {
    if (typeof v === "number") expect(Number.isSafeInteger(v), `${path} = ${v}`).toBe(true);
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
  };
  walk(body, "$");
}

async function setup(unitAmount = MAX_PRICE, unit: "month" | "year" = "month") {
  t = await startServer();
  const plan = (await t.call("POST", "/v1/plans", { name: "Big", currency: "USD", interval: { unit, count: 1 }, pricing: { model: "per_unit", unitAmount } })).body;
  const other = (await t.call("POST", "/v1/plans", { name: "Bigger", currency: "USD", interval: { unit, count: 1 }, pricing: { model: "tiered_graduated", tiers: [{ upTo: 10, unitAmount: MAX_PRICE, flatAmount: MAX_PRICE }, { upTo: null, unitAmount: MAX_PRICE }] } })).body;
  const c = (await t.call("POST", "/v1/customers", { email: "o@example.com", name: "O" })).body;
  const made = await t.call("POST", "/v1/subscriptions", { customerId: c.id, planId: plan.id, quantity: 1 });
  expect(made.status).toBe(201);
  return { plan, other, customer: c, sub: made.body.subscription };
}

describe("a scheduled change with a huge quantity and price", () => {
  it("1 000 000 x 10^10 is refused, at the renewal and mid-period; nothing is stored", async () => {
    const { sub } = await setup();
    const path = `/v1/subscriptions/${sub.id}/scheduled-changes`;
    for (const when of [{ atPeriodEnd: true }, { effectiveAt: "2025-02-10T00:00:00Z" }]) {
      const r = await t.call("POST", path, { ...when, quantity: 1_000_000 });
      expect(r.status).toBe(400);
      expect(r.body.error.message).toBe(`after this change, one period would cost more than ${CAP} minor units, the most one period may cost`);
      expectExactNumbers(r.body, r.text);
    }
    expect((await t.call("GET", path)).body.items).toEqual([]);
  });

  it("exactly at the limit is accepted and billed exactly: preview, forecast and the real invoice agree", async () => {
    const { sub } = await setup();
    const path = `/v1/subscriptions/${sub.id}/scheduled-changes`;
    expect((await t.call("POST", path, { atPeriodEnd: true, quantity: 100_000 })).status).toBe(201); // 10^15 exactly
    const preview = await t.call("GET", `/v1/subscriptions/${sub.id}/upcoming-invoice`);
    expect(preview.status).toBe(200);
    expect(preview.body.total).toBe(CAP);
    expectExactNumbers(preview.body, preview.text);
    const forecast = await t.call("GET", "/v1/reports/mrr-forecast?months=2");
    expect(forecast.status).toBe(200);
    expect(forecast.body.currencies[0].months.map((m: any) => m.closing)).toEqual([MAX_PRICE, CAP]);
    expectExactNumbers(forecast.body, forecast.text);
    t.clock.set(sub.currentPeriodEnd);
    expect((await t.call("POST", "/v1/run")).body.errors).toEqual([]);
    const invoices = (await t.call("GET", `/v1/subscriptions/${sub.id}/invoices`)).body.items;
    expect(invoices.map((i: any) => i.total).sort()).toEqual([MAX_PRICE, CAP].sort());
  });

  it("a later pending change is checked too: a quantity now that makes a later plan change unbillable is refused", async () => {
    const { sub, other } = await setup(1000);
    const path = `/v1/subscriptions/${sub.id}/scheduled-changes`;
    expect((await t.call("POST", path, { effectiveAt: "2025-03-20T00:00:00Z", planId: other.id })).status).toBe(201);
    const r = await t.call("POST", path, { effectiveAt: "2025-02-20T00:00:00Z", quantity: 200_000 });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toBe(`after the change scheduled for 2025-03-20T00:00:00.000Z, one period would cost more than ${CAP} minor units, the most one period may cost`);
    // On its own plan 200 000 seats are fine (2 x 10^8); a smaller quantity keeps the later change billable too.
    expect((await t.call("POST", path, { effectiveAt: "2025-02-20T00:00:00Z", quantity: 1000 })).status).toBe(201);
  });

  it("an immediate change is held to the same limit", async () => {
    const { sub } = await setup();
    const r = await t.call("PATCH", `/v1/subscriptions/${sub.id}`, { quantity: 1_000_000 });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toBe(`after the change, one period would cost more than ${CAP} minor units, the most one period may cost`);
    expect((await t.call("GET", `/v1/subscriptions/${sub.id}`)).body.quantity).toBe(1);
  });

  it("a tiered price that cannot even be computed exactly is the same clean error", async () => {
    const { sub, other } = await setup();
    const r = await t.call("POST", `/v1/subscriptions/${sub.id}/scheduled-changes`, { atPeriodEnd: true, planId: other.id, quantity: 1_000_000 });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toBe(`after this change, one period would cost more than ${CAP} minor units, the most one period may cost`);
  });
});

describe("the forecast and the reports with totals past 2^53", () => {
  it("the forecast answers 409 with a plain message, never a rounded total; the MRR report likewise", async () => {
    await setup(9_999_999_999);
    const plan = (await t.call("GET", "/v1/plans")).body.items.find((p: any) => p.name === "Big");
    for (let i = 0; i < 10; i++) {
      const c = (await t.call("POST", "/v1/customers", { email: `o${i}@example.com`, name: `O${i}` })).body;
      expect((await t.call("POST", "/v1/subscriptions", { customerId: c.id, planId: plan.id, quantity: 100_000 })).status).toBe(201);
    }
    const f = await t.call("GET", "/v1/reports/mrr-forecast?months=1");
    expect(f.status).toBe(409);
    expect(f.body.error).toMatchObject({ code: "invalid_state", message: expect.stringMatching(/too large to report exactly \(more than 9007199254740991 minor units\)/) });
    const m = await t.call("GET", "/v1/reports/mrr");
    expect(m.status).toBe(409);
    expect(m.body.error.message).toBe("the MRR in USD is too large to report exactly (more than 9007199254740991 minor units)");
    expect((await t.call("GET", "/metrics")).status).toBe(200);
  });

  it("a yearly plan at the largest price divides exactly: 12 x 10^10 / 12 with no float in between", async () => {
    await setup(MAX_PRICE, "year");
    const f = await t.call("GET", "/v1/reports/mrr-forecast?months=1");
    expect(f.body.currencies[0].opening).toBe(833_333_333);
    expectExactNumbers(f.body, f.text);
  });
});
