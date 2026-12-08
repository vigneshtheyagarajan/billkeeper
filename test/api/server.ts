import type { AddressInfo } from "node:net";
import { createApp } from "../../src/api/server.js";
import { Billing } from "../../src/billing/engine.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";

export const KEY = "test-api-key-0123456789abcdef";

export interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly body: any;
}

/** A real HTTP server on an ephemeral port, with a manual clock. */
export async function startServer(opts: { path?: string; start?: number | string; rateLimitPerMinute?: number; billing?: Billing } = {}) {
  const clock = new ManualClock(opts.start ?? "2025-01-31T09:00:00Z");
  const gateway = new FakeGateway();
  const billing = opts.billing ?? new Billing(Store.open(opts.path ?? ":memory:"), gateway, clock);
  const { server, routes } = createApp(billing, { apiKey: KEY, rateLimitPerMinute: opts.rateLimitPerMinute ?? 0 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** Send a request; `body` is JSON-encoded unless it is already a string. */
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> => {
    const h: Record<string, string> = { authorization: `Bearer ${KEY}`, ...headers };
    const init: RequestInit = { method, headers: h };
    if (body !== undefined) {
      init.body = typeof body === "string" ? body : JSON.stringify(body);
      h["content-type"] ??= "application/json";
    }
    const r = await fetch(base + path, init);
    const text = await r.text();
    let parsed: unknown = text;
    if ((r.headers.get("content-type") ?? "").includes("json") && text !== "") parsed = JSON.parse(text);
    return { status: r.status, headers: r.headers, text, body: parsed };
  };
  const close = async () => {
    const closed = new Promise<void>((r) => server.close(() => r()));
    server.closeAllConnections(); // keep-alive connections would otherwise hold close() for seconds
    await closed;
  };
  return { billing, clock, gateway, server, routes, base, call, close, store: billing.store };
}

export type TestServer = Awaited<ReturnType<typeof startServer>>;

/** A customer on a monthly per-seat plan (and a second plan and coupon to change to), through the API. */
export async function seed(t: TestServer, email = "seed@example.com") {
  const seats = (await t.call("POST", "/v1/plans", { name: `Seats ${email}`, currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } })).body;
  const pro = (await t.call("POST", "/v1/plans", { name: `Pro ${email}`, currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } })).body;
  const customer = (await t.call("POST", "/v1/customers", { email, name: email })).body;
  const created = (await t.call("POST", "/v1/subscriptions", { customerId: customer.id, planId: seats.id, quantity: 2 })).body;
  return { seats, pro, customer, subscription: created.subscription };
}
