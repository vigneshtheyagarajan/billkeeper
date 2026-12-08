/**
 * Idempotency keys (docs/api.md: "Writes accept an Idempotency-Key header (8-100 characters). Repeating a request with
 * the same key and body returns the first response with Idempotent-Replay: true; the same key with a different body is
 * a 409"). The logic lives in src/api/server.ts on top of Store.getIdempotent/putIdempotent, so it is tested through a
 * real HTTP server on a loopback port.
 */
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "../../src/api/server.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import type { PaymentGateway, RefundRequest, RefundResult } from "../../src/gateway/gateway.js";
import { ControlledGateway, type TestBilling, useBilling } from "../helpers/index.js";

const API_KEY = "test-api-key-0123456789";

/** The error object of an error response. Reads both shapes, so these tests stay about idempotency (BUG-20). */
const errorOf = (body: any): { code?: string } => body?.error?.error ?? body?.error ?? {};

interface Reply {
  status: number;
  body: any;
  replay: boolean;
}

async function serve<G extends PaymentGateway>(t: TestBilling<G>) {
  const { server } = createApp(t.billing, { apiKey: API_KEY, rateLimitPerMinute: 0 });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return async (method: string, path: string, body?: unknown, key?: string): Promise<Reply> => {
    const headers: Record<string, string> = { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" };
    if (key !== undefined) headers["idempotency-key"] = key;
    const res = await fetch(base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, replay: res.headers.get("idempotent-replay") === "true" };
  };
}

describe("idempotency keys", () => {
  it("store the first answer to a write", async () => {
    const t = useBilling();
    const call = await serve(t);
    const first = await call("POST", "/v1/customers", { email: "anna@example.test", name: "Anna" }, "create-anna-1");
    expect(first.status).toBe(201);
    expect(first.replay).toBe(false);
    const stored = t.store.getIdempotent("create-anna-1");
    expect(stored?.status).toBe(201);
    expect(JSON.parse(stored?.response ?? "null")).toEqual(first.body);
  });

  it("replay the first answer for the same request, without doing the work again", async () => {
    const t = useBilling();
    const call = await serve(t);
    const body = { email: "anna@example.test", name: "Anna" };
    const first = await call("POST", "/v1/customers", body, "create-anna-1");
    const again = await call("POST", "/v1/customers", body, "create-anna-1");
    expect(again).toEqual({ status: 201, body: first.body, replay: true });
    expect(t.store.listCustomers(10, null).items).toHaveLength(1);
    expect(t.events("customer.created")).toHaveLength(1);
  });

  it("replay the first answer even after the data has changed since", async () => {
    const t = useBilling();
    const call = await serve(t);
    const body = { email: "anna@example.test", name: "Anna" };
    const first = await call("POST", "/v1/customers", body, "create-anna-1");
    await call("PATCH", `/v1/customers/${first.body.id}`, { name: "Anna B." });
    const again = await call("POST", "/v1/customers", body, "create-anna-1");
    expect(again.body.name).toBe("Anna");
    expect(again.replay).toBe(true);
  });

  it("refuse the same key with a different body or a different path, and do nothing", async () => {
    const t = useBilling();
    const call = await serve(t);
    await call("POST", "/v1/customers", { email: "anna@example.test", name: "Anna" }, "key-00000001");
    const otherBody = await call("POST", "/v1/customers", { email: "ben@example.test", name: "Ben" }, "key-00000001");
    expect(otherBody.status).toBe(409);
    expect(errorOf(otherBody.body).code).toBe("conflict");
    const otherPath = await call("POST", "/v1/plans", { email: "anna@example.test", name: "Anna" }, "key-00000001");
    expect(otherPath.status).toBe(409);
    expect(t.store.listCustomers(10, null).items.map((c) => c.email)).toEqual(["anna@example.test"]);
  });

  it("are one key space for the whole account: a key used for one customer is refused for another, never replayed", async () => {
    const t = useBilling();
    const { customer: a } = await t.subscribe({ customer: { email: "a@example.test" } });
    const { customer: b } = await t.subscribe({ customer: { email: "b@example.test" } });
    const call = await serve(t);
    const forA = await call("POST", `/v1/customers/${a.id}/balance`, { amount: 500, reason: "goodwill" }, "goodwill-0001");
    expect(forA.status).toBe(200);
    const forB = await call("POST", `/v1/customers/${b.id}/balance`, { amount: 500, reason: "goodwill" }, "goodwill-0001");
    expect(forB.status).toBe(409);
    expect(JSON.stringify(forB.body)).not.toContain(a.id);
    expect(t.store.requireCustomer(b.id).balance).toBe(0);
    expect(t.store.requireCustomer(a.id).balance).toBe(500);
  });

  it("are what makes a repeat a repeat: the same request under a new key runs again", async () => {
    const t = useBilling();
    const { customer } = await t.subscribe();
    const call = await serve(t);
    await call("POST", `/v1/customers/${customer.id}/balance`, { amount: 500, reason: "goodwill" }, "goodwill-0001");
    await call("POST", `/v1/customers/${customer.id}/balance`, { amount: 500, reason: "goodwill" }, "goodwill-0002");
    expect(t.store.requireCustomer(customer.id).balance).toBe(1000);
  });

  it.each([["seven", "1234567"], ["101 characters", "k".repeat(101)]])("must be 8 to 100 characters (refused: %s)", async (_what, key) => {
    const t = useBilling();
    const call = await serve(t);
    const r = await call("POST", "/v1/customers", { email: "anna@example.test", name: "Anna" }, key);
    expect(r.status).toBe(400);
    expect(t.store.listCustomers(10, null).items).toEqual([]);
  });

  it("are accepted at exactly 8 and 100 characters, and ignored on reads", async () => {
    const t = useBilling();
    const call = await serve(t);
    expect((await call("POST", "/v1/customers", { email: "a@example.test", name: "A" }, "k".repeat(8))).status).toBe(201);
    expect((await call("POST", "/v1/customers", { email: "b@example.test", name: "B" }, "k".repeat(100))).status).toBe(201);
    expect((await call("GET", "/v1/customers", undefined, "k".repeat(8))).replay).toBe(false);
  });

  it("do not store a request that was refused with an error, so a corrected request can use the key", async () => {
    const t = useBilling();
    const call = await serve(t);
    const bad = await call("POST", "/v1/customers", { email: "not-an-email", name: "Anna" }, "create-anna-1");
    expect(bad.status).toBe(400);
    expect(t.store.getIdempotent("create-anna-1")).toBeUndefined();
    const fixed = await call("POST", "/v1/customers", { email: "anna@example.test", name: "Anna" }, "create-anna-1");
    expect(fixed.status).toBe(201);
  });

  it("do not store a server error, so the retry runs again", async () => {
    class BrokenRefunds extends FakeGateway {
      broken = true;
      override async refund(r: RefundRequest): Promise<RefundResult> {
        if (this.broken) throw new Error("connection reset");
        return super.refund(r);
      }
    }
    const gateway = new BrokenRefunds();
    const t = useBilling({ gateway });
    const { invoice } = await t.subscribe();
    const payment = t.store.listPaymentsForInvoice(invoice?.id as string)[0];
    const call = await serve(t);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {}); // the server logs unexpected errors
    const failed = await call("POST", "/v1/refunds", { paymentId: payment?.id, amount: 100 }, "refund-0001");
    expect(logged).toHaveBeenCalled();
    expect(failed.status).toBe(500);
    expect(errorOf(failed.body).code).toBe("internal_error");
    expect(t.store.getIdempotent("refund-0001")).toBeUndefined();
    gateway.broken = false;
    const retried = await call("POST", "/v1/refunds", { paymentId: payment?.id, amount: 100 }, "refund-0001");
    expect(retried.status).toBe(201);
    expect(retried.replay).toBe(false);
  });

  // BUG-14 (docs/testing.md): the key is looked up before the handler runs and stored only after it finishes. A client
  // that retries while the first request is still waiting on the gateway (exactly what the key is for) gets past the
  // lookup too: two subscriptions are created and the customer is charged twice.
  it("BUG-14: charge once when a retry with the same key arrives while the first request is still running", async () => {
    const gateway = new ControlledGateway();
    const t = useBilling({ gateway });
    const customer = t.customer({ email: "anna@example.test" });
    const plan = t.plan({ pricing: { model: "flat", amount: 4900 } });
    const call = await serve(t);
    const body = { customerId: customer.id, planId: plan.id };
    const held = gateway.holdNextCharge();
    const first = call("POST", "/v1/subscriptions", body, "subscribe-anna-1");
    await held.reached; // the first request is waiting for the gateway
    const retry = await call("POST", "/v1/subscriptions", body, "subscribe-anna-1");
    held.release();
    await first;
    expect(t.store.listSubscriptionsForCustomer(customer.id)).toHaveLength(1);
    expect(gateway.fake.totalCharged(customer.id)).toBe(4900);
    expect(retry.replay || retry.status === 409).toBe(true);
  });
});
