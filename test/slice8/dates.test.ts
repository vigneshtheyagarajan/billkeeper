import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mrrForecast } from "../../src/billing/forecast.js";
import { type TestServer, seed, startServer } from "../api/server.js";
import { fileEngine } from "./kit.js";

/**
 * Item 3: dates in scheduled changes. The API takes an instant (epoch milliseconds, or ISO-8601 with Z or an offset);
 * the engine works in UTC only, so a local zone's clock changes do not exist for it, and the process's own time zone
 * changes nothing.
 */

let t: TestServer;
let subId = "";
const path = () => `/v1/subscriptions/${subId}/scheduled-changes`;

beforeAll(async () => {
  t = await startServer(); // the clock reads 2025-01-31T09:00:00Z
  subId = (await seed(t)).subscription.id;
});
afterAll(async () => {
  await t.close();
});

async function at(effectiveAt: unknown, extra: Record<string, unknown> = { quantity: 3 }) {
  const r = await t.call("POST", path(), { effectiveAt, ...extra });
  if (r.status === 201) await t.call("POST", `${path()}/${r.body.id}/cancel`);
  return r;
}

describe("dates in scheduled changes", () => {
  it("year 0 and year 9999: refused with a plain reason, never stored", async () => {
    for (const d of ["0000-01-01T00:00:00Z", "0000-02-29T12:00:00Z", "0001-01-01T00:00:00+14:00"]) {
      const r = await at(d);
      expect(r.status, d).toBe(400);
      expect(r.body.error.message).toBe("effectiveAt must be in the future");
    }
    for (const d of ["9999-12-31T23:59:59Z", "9999-12-31T23:59:59.999-14:00", 253402300799999]) {
      const r = await at(d);
      expect(r.status).toBe(400);
      expect(r.body.error.message).toBe("effectiveAt may be at most five years ahead");
    }
    for (const d of ["10000-01-01T00:00:00Z", "+010000-01-01T00:00:00Z", "-000001-01-01T00:00:00Z"]) {
      const r = await at(d);
      expect(r.status).toBe(400);
      expect(r.body.error.message).toMatch(/effectiveAt must be an ISO-8601 time with a zone/);
    }
    expect((await at(8.64e15 + 1)).body.error.message).toBe("effectiveAt may be at most five years ahead");
    for (const d of [Number.MAX_SAFE_INTEGER + 2, 1e300]) {
      expect((await at(d)).body.error.message).toBe("effectiveAt must be a non-negative integer of milliseconds");
    }
    expect((await t.call("GET", `${path()}?status=pending`)).body.items).toEqual([]);
  });

  it("an offset instead of Z means the same instant; offsets that do not exist are refused", async () => {
    const z = await t.call("POST", path(), { effectiveAt: "2025-03-10T12:00:00Z", quantity: 3 });
    expect(z.status).toBe(201);
    // The same instant written with another offset clashes with it: it is the same moment.
    for (const same of ["2025-03-10T17:30:00+05:30", "2025-03-10T12:00:00+00:00", "2025-03-10T12:00:00-00:00", "2025-03-10T01:00:00-11:00", "2025-03-11T02:00:00+14:00"]) {
      const r = await t.call("POST", path(), { effectiveAt: same, quantity: 4 });
      expect(r.status, same).toBe(409);
      expect(r.body.error.code).toBe("conflict");
    }
    expect(z.body.effectiveAt).toBe(Date.UTC(2025, 2, 10, 12));
    await t.call("POST", `${path()}/${z.body.id}/cancel`);
    for (const [d, message] of [
      ["2025-03-10T12:00:00+15:00", "effectiveAt has an offset that does not exist: 2025-03-10T12:00:00+15:00"],
      ["2025-03-10T12:00:00+05:60", "effectiveAt has an offset that does not exist: 2025-03-10T12:00:00+05:60"],
      ["2025-03-10T12:00:00+14:30", "effectiveAt has an offset that does not exist: 2025-03-10T12:00:00+14:30"],
      ["2025-03-10T12:00:00-14:01", "effectiveAt has an offset that does not exist: 2025-03-10T12:00:00-14:01"],
      ["2025-03-10T12:00:00", /ISO-8601 time with a zone/],
      ["2025-03-10T12:00:00z", /ISO-8601 time with a zone/],
      ["2025-03-10 12:00:00Z", /ISO-8601 time with a zone/],
      ["2025-03-10T12:00:00 Z", /ISO-8601 time with a zone/],
      ["2025-03-10T12:00:00+0530", /ISO-8601 time with a zone/],
      ["2025-03-10T12:00:00Europe/Paris", /ISO-8601 time with a zone/],
      ["2025-03-10T24:00:00Z", "effectiveAt is not a real date or time: 2025-03-10T24:00:00Z"],
      ["2025-03-10T12:00:60Z", "effectiveAt is not a real date or time: 2025-03-10T12:00:60Z"],
    ] as const) {
      const r = await at(d);
      expect(r.status, d).toBe(400);
      if (typeof message === "string") expect(r.body.error.message).toBe(message);
      else expect(r.body.error.message).toMatch(message);
    }
  });

  it("a leap day is a real date in a leap year only", async () => {
    const r = await at("2028-02-29T12:00:00Z");
    expect(r.status).toBe(201);
    expect(r.body.effectiveAt).toBe(Date.UTC(2028, 1, 29, 12));
    for (const d of ["2027-02-29T12:00:00Z", "2029-02-29T00:00:00Z", "2025-02-30T00:00:00Z", "2025-04-31T00:00:00Z"]) {
      const x = await at(d);
      expect(x.status, d).toBe(400);
      expect(x.body.error.message).toBe(`effectiveAt is not a real date or time: ${d}`);
    }
  });

  it("a subscription anchored on 29 February renews on 28 February in other years, and a change at that renewal is not prorated", async () => {
    const e = fileEngine(":memory:", { start: Date.UTC(2028, 1, 29, 10) });
    const plan = e.billing.createPlan({ name: "Y", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "per_unit", unitAmount: 12000 } });
    const c = e.billing.createCustomer({ email: "leap@example.com", name: "Leap" });
    const s = (await e.billing.createSubscription({ customerId: c.id, planId: plan.id, quantity: 1 })).subscription;
    expect(new Date(s.currentPeriodEnd).toISOString()).toBe("2029-02-28T10:00:00.000Z");
    const ch = e.billing.scheduleChange(s.id, { atPeriodEnd: true, quantity: 2 });
    expect(ch.effectiveAt).toBe(s.currentPeriodEnd);
    e.clock.set(s.currentPeriodEnd);
    await e.billing.runDue();
    const invoices = e.store.listInvoicesForSubscription(s.id);
    expect(invoices.map((i) => i.total)).toEqual([12000, 24000]);
    expect(new Date(e.store.requireSubscription(s.id).currentPeriodEnd).toISOString()).toBe("2030-02-28T10:00:00.000Z");
  });

  it("the two days a year a local clock changes: with an offset every instant is unambiguous", async () => {
    // New York, 8 March 2026: 02:00 to 03:00 local does not exist. 02:30 written with -05:00 and with -04:00 are two
    // real instants an hour apart. 1 November 2026: 01:30 local happens twice; the offset says which one.
    const spring = [await t.call("POST", path(), { effectiveAt: "2026-03-08T02:30:00-05:00", quantity: 3 }), await t.call("POST", path(), { effectiveAt: "2026-03-08T02:30:00-04:00", quantity: 4 })];
    const autumn = [await t.call("POST", path(), { effectiveAt: "2026-11-01T01:30:00-04:00", quantity: 5 }), await t.call("POST", path(), { effectiveAt: "2026-11-01T01:30:00-05:00", quantity: 6 })];
    expect([...spring, ...autumn].map((r) => r.status)).toEqual([201, 201, 201, 201]);
    expect(spring.map((r) => new Date(r.body.effectiveAt).toISOString())).toEqual(["2026-03-08T07:30:00.000Z", "2026-03-08T06:30:00.000Z"]);
    expect(autumn.map((r) => new Date(r.body.effectiveAt).toISOString())).toEqual(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]);
    // Paris, 29 March 2026 02:30 local does not exist; 25 October 02:30 happens twice.
    const paris = [await t.call("POST", path(), { effectiveAt: "2026-03-29T02:30:00+01:00", quantity: 7 }), await t.call("POST", path(), { effectiveAt: "2026-10-25T02:30:00+02:00", quantity: 8 }), await t.call("POST", path(), { effectiveAt: "2026-10-25T02:30:00+01:00", quantity: 9 })];
    expect(paris.map((r) => new Date(r.body.effectiveAt).toISOString())).toEqual(["2026-03-29T01:30:00.000Z", "2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z"]);
    for (const r of [...spring, ...autumn, ...paris]) await t.call("POST", `${path()}/${r.body.id}/cancel`);
  });

  it("a date a second in the past, or exactly now, is refused; a millisecond ahead is accepted", async () => {
    const now = t.clock.now();
    for (const d of [now - 1000, new Date(now - 1000).toISOString(), now]) {
      const r = await at(d);
      expect(r.status).toBe(400);
      expect(r.body.error.message).toBe("effectiveAt must be in the future");
    }
    expect((await at(now + 1)).status).toBe(201);
  });
});

describe("the process's time zone changes nothing", () => {
  const original = process.env["TZ"];
  afterEach(() => {
    if (original === undefined) delete process.env["TZ"];
    else process.env["TZ"] = original;
  });

  async function scenario() {
    const e = fileEngine(":memory:", { start: Date.UTC(2026, 2, 7, 23, 0) }); // just before New York's clock change
    const p = e.billing.createPlan({ name: "M", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
    const c = e.billing.createCustomer({ email: "tz@example.com", name: "TZ" });
    const s = (await e.billing.createSubscription({ customerId: c.id, planId: p.id, quantity: 2 })).subscription;
    e.billing.scheduleChange(s.id, { effectiveAt: "2026-03-08T02:30:00-05:00", quantity: 3 });
    e.billing.scheduleChange(s.id, { atPeriodEnd: true, quantity: 4 });
    const preview = e.billing.previewNextInvoice(s.id);
    const forecast = mrrForecast(e.billing.ctx, { months: 3, currency: null });
    e.clock.set(Date.UTC(2026, 3, 8));
    await e.billing.runDue();
    // Invoices issued by the same run have the same time; their ids are random, so sort them by content.
    const invoices = e.store.listInvoicesForSubscription(s.id).map((i) => JSON.stringify({ total: i.total, periodStart: i.periodStart, periodEnd: i.periodEnd, lines: i.lines.map((l) => [l.description, l.amount]) })).sort();
    return JSON.stringify({ preview: [preview.total, preview.periodStart, preview.periodEnd, preview.lines.map((l) => l.description)], forecast, invoices, sub: e.store.requireSubscription(s.id).currentPeriodEnd });
  }

  it("UTC, New York, Chatham (+12:45/+13:45) and Kathmandu (+05:45) give the same invoices, preview and forecast", async () => {
    process.env["TZ"] = "UTC";
    const utc = await scenario();
    for (const zone of ["America/New_York", "Pacific/Chatham", "Asia/Kathmandu"]) {
      process.env["TZ"] = zone;
      expect(new Date(Date.UTC(2026, 0, 1)).getHours(), zone).not.toBe(0); // the zone really is in effect
      expect(await scenario(), zone).toBe(utc);
    }
  });
});
