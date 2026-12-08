/**
 * Checks the test harness itself. If these fail, every other failure in the suite is suspect.
 */
import { describe, expect, it } from "vitest";
import { ControlledGateway, DEFAULT_START, makeBilling, useBilling, utc, ymd } from "./helpers/index.js";

describe("test environment", () => {
  it("runs in a time zone that is not UTC, so local-time mistakes change results", () => {
    const t = Date.UTC(2026, 0, 31, 20, 0, 0);
    expect(new Date(t).getTimezoneOffset()).not.toBe(0);
    // Pacific/Chatham (the default) is already on 1 February at 20:00 UTC on 31 January.
    if (process.env.BILLKEEPER_TEST_TZ === undefined) expect(new Date(t).getDate()).toBe(1);
  });
});

describe("time helpers", () => {
  it("utc() needs an explicit zone and a real calendar date", () => {
    expect(utc("2026-02-28T00:00:00Z")).toBe(Date.UTC(2026, 1, 28));
    expect(utc("2026-01-01T01:00:00+01:00")).toBe(Date.UTC(2026, 0, 1));
    expect(() => utc("2026-02-28T00:00:00")).toThrow(/zone/);
    expect(() => utc("2026-02-30T00:00:00Z")).toThrow(/calendar/);
  });

  it("ymd() takes 1-based months and refuses impossible dates", () => {
    expect(ymd(2024, 2, 29, 12)).toBe(Date.UTC(2024, 1, 29, 12));
    expect(() => ymd(2026, 2, 29)).toThrow(/calendar/);
  });
});

describe("useBilling", () => {
  it("gives a working engine on a manual clock, an in-memory database and a fake gateway", async () => {
    const t = useBilling();
    expect(t.now()).toBe(utc(DEFAULT_START));
    expect(t.store.db.schemaVersion()).toBe(4);

    const { subscription, invoice, customer, plan } = await t.subscribe();
    expect(plan.pricing).toEqual({ model: "flat", amount: 1000 });
    expect(subscription.status).toBe("active");
    expect(subscription.currentPeriodStart).toBe(t.now());
    expect(invoice?.status).toBe("paid");
    expect(invoice?.createdAt).toBe(t.now());
    expect(t.gateway.totalCharged(customer.id)).toBe(1000);
    expect(t.eventTypes()).toContain("invoice.paid");
    t.expectHealthy();
  });

  it("moves only when the test moves the clock", async () => {
    const t = useBilling({ start: "2026-03-31T23:00:00Z" });
    const before = t.now();
    await t.run();
    expect(t.now()).toBe(before);
    t.advanceDays(1);
    expect(t.now()).toBe(utc("2026-04-01T23:00:00Z"));
    t.at("2026-05-01T00:00:00Z");
    expect(t.now()).toBe(utc("2026-05-01T00:00:00Z"));
  });

  it("gives every test its own database", async () => {
    const a = useBilling();
    const b = useBilling();
    a.customer({ email: "same@example.test" });
    // The same email would conflict in a shared database.
    expect(() => b.customer({ email: "same@example.test" })).not.toThrow();
    expect(a.store.listCustomers(10, null).items).toHaveLength(1);
  });

  it("reuses stored customers and plans passed to subscribe()", async () => {
    const t = useBilling();
    const customer = t.customer();
    const plan = t.plan({ pricing: { model: "per_unit", unitAmount: 250 } });
    const first = await t.subscribe({ customer, plan, body: { quantity: 2 } });
    const second = await t.subscribe({ customer, plan });
    expect(first.customer.id).toBe(customer.id);
    expect(second.plan.id).toBe(plan.id);
    expect(first.invoice?.total).toBe(500);
    expect(t.store.listCustomers(10, null).items).toHaveLength(1);
  });

  it("run() fails the test when runDue reports an error, unless told otherwise", async () => {
    const t = useBilling();
    const { subscription } = await t.subscribe();
    // Break the subscription on purpose: point it at a plan that does not exist.
    t.store.putSubscription({ ...subscription, planId: "plan_missing" });
    t.advanceDays(40);
    await expect(t.run()).rejects.toThrow(/runDue reported errors/);
    const report = await t.run({ allowErrors: true });
    expect(report.errors[0]?.subscriptionId).toBe(subscription.id);
  });

  it("close() is idempotent and makeBilling() can be closed by hand", () => {
    const t = makeBilling();
    t.close();
    expect(() => t.close()).not.toThrow();
  });
});

describe("ControlledGateway", () => {
  it("holds a charge in flight until the test releases it", async () => {
    const gateway = new ControlledGateway();
    const t = useBilling({ gateway });
    const held = gateway.holdNextCharge();
    const pending = t.subscribe();
    const req = await held.reached;
    expect(req.amount).toBe(1000);
    expect(gateway.fake.charges).toHaveLength(0);
    held.release();
    const { invoice } = await pending;
    expect(invoice?.status).toBe("paid");
    expect(gateway.fake.charges).toHaveLength(1);
  });

  it("can make a held charge throw like a network failure", async () => {
    const gateway = new ControlledGateway();
    const t = useBilling({ gateway });
    const held = gateway.holdNextCharge();
    const pending = t.subscribe();
    await held.reached;
    held.fail();
    const { invoice, collection } = await pending;
    expect(collection?.outcome).toBe("error");
    expect(invoice?.status).toBe("open");
    expect(gateway.fake.charges).toHaveLength(0);
  });
});
