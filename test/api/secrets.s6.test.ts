/**
 * Secrets and card details never leak (SECURITY.md: "Billkeeper never stores card numbers: it only keeps the gateway's
 * reference for a charge. API keys are compared in constant time, ... errors never include stack traces").
 *
 * One scenario runs every flow of this slice through the real HTTP API: customers, subscriptions and collection
 * (including a gateway that times out and one that declines), payments, refunds (accepted, refused, and a gateway that
 * throws), webhook endpoints (create, list, disable, deliveries) and a dispatch to a local receiver. Three canaries are
 * planted: the API key, a webhook secret, and a card number with CVC that a misbehaving gateway puts into its error texts.
 * Everything is captured: every API response, everything written to the console and to stdout/stderr, every row of the
 * database, and every request the webhook receiver got.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { format } from "node:util";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { FakeGateway } from "../../src/gateway/fake.js";
import type { ChargeRequest, ChargeResult, PaymentGateway, RefundRequest, RefundResult } from "../../src/gateway/gateway.js";
import { API_KEY, serveApi, useBilling } from "../helpers/index.js";

const PAN = "4242424242424242";
const CVC = "cvc 737";

/** A gateway whose error texts contain card details, as badly written gateway SDKs sometimes do. */
class LeakyGateway implements PaymentGateway {
  readonly fake = new FakeGateway();
  readonly timesOut = new Set<string>();
  readonly declines = new Set<string>();
  async charge(r: ChargeRequest): Promise<ChargeResult> {
    if (this.timesOut.has(r.customerId)) {
      this.timesOut.delete(r.customerId);
      throw new Error(`socket hang up while charging card ${PAN} (${CVC})`);
    }
    if (this.declines.has(r.customerId)) return { ok: false, code: "card_declined", message: `card ${PAN} was declined`, ref: "ch_leaky_1" };
    return this.fake.charge(r);
  }
  async refund(r: RefundRequest): Promise<RefundResult> {
    if (r.amount === 111) throw new Error(`refund transport error for card ${PAN}`);
    if (r.amount === 222) return { ok: false, code: "refund_failed", message: `card ${PAN} cannot take refunds` };
    return this.fake.refund(r);
  }
}

async function scenario() {
  const logs: string[] = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void logs.push(format(...args)));
  const out = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => (logs.push(String(chunk)), true)) as never);
  const err = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => (logs.push(String(chunk)), true)) as never);
  onTestFinished(() => {
    out.mockRestore();
    err.mockRestore();
  });

  const received: string[] = [];
  const receiver = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      received.push(JSON.stringify(req.headers) + body);
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => receiver.close(() => resolve())));

  const gateway = new LeakyGateway();
  const t = useBilling({ gateway });
  const call = await serveApi(t, { allowPrivateWebhookHosts: true });
  const responses: string[] = [];
  const api = async (method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const r = await call(method, path, body, headers);
    responses.push(`${r.status} ${JSON.stringify(Object.fromEntries(r.headers))} ${r.text}`);
    return r;
  };

  await api("GET", "/v1/customers", undefined, { authorization: "Bearer wrong-key-0000000000000" });
  await api("GET", "/v1/customers", undefined, { authorization: `Bearer ${API_KEY.slice(0, -1)}X` });
  const hook = (await api("POST", "/v1/webhooks", { url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/h` })).body;
  const plan = (await api("POST", "/v1/plans", { name: "Pro", currency: "USD", interval: { unit: "month" }, pricing: { model: "flat", amount: 1000 } })).body;
  const custs: Array<{ id: string }> = [];
  for (const name of ["ok", "timeout", "declined"]) custs.push((await api("POST", "/v1/customers", { email: `${name}@example.test`, name })).body);
  const [okCustomer, timeoutCustomer, declinedCustomer] = custs as [{ id: string }, { id: string }, { id: string }];
  gateway.timesOut.add(timeoutCustomer.id);
  gateway.declines.add(declinedCustomer.id);
  for (const c of custs) await api("POST", "/v1/subscriptions", { customerId: c.id, planId: plan.id });
  const invoices = (await api("GET", "/v1/invoices")).body.items;
  for (const inv of invoices) {
    await api("GET", `/v1/invoices/${inv.id}`);
    await api("GET", `/v1/invoices/${inv.id}/payments`);
    await api("POST", `/v1/invoices/${inv.id}/pay`);
  }
  await api("POST", "/v1/run");
  const okInvoice = invoices.find((i: { customerId: string }) => i.customerId === okCustomer.id);
  const payment = (await api("GET", `/v1/invoices/${okInvoice.id}/payments`)).body.items[0];
  for (const amount of [100, 111, 222]) await api("POST", "/v1/refunds", { paymentId: payment.id, amount });
  await api("GET", "/v1/webhooks");
  await api("POST", "/v1/webhooks/dispatch");
  await api("GET", `/v1/webhooks/${hook.id}/deliveries`);
  await api("PATCH", `/v1/webhooks/${hook.id}`, { active: false });
  await api("GET", "/v1/events?limit=500");
  await api("GET", "/v1/reports/integrity");
  for (const c of custs) {
    await api("GET", `/v1/customers/${c.id}/invoices`);
    await api("GET", `/v1/customers/${c.id}/statement`);
  }

  const tables = ["customers", "plans", "subscriptions", "invoices", "payments", "refunds", "credit_notes", "events", "webhooks", "deliveries", "settings", "idempotency_keys", "balance_entries"];
  const db: Record<string, string> = {};
  for (const table of tables) db[table] = JSON.stringify(t.store.db.all(`SELECT * FROM ${table}`));
  return { responses, logs, db, received, secret: hook.secret as string, webhookId: hook.id as string };
}

const where = (haystacks: Record<string, string | string[]>, needle: string) =>
  Object.entries(haystacks).filter(([, h]) => (Array.isArray(h) ? h.some((x) => x.includes(needle)) : h.includes(needle))).map(([name]) => name);

describe("secrets", () => {
  it("the API key is never written to a response, a log line or the database", async () => {
    const s = await scenario();
    expect(s.responses.length).toBeGreaterThan(30);
    expect(where({ responses: s.responses, logs: s.logs, received: s.received, ...s.db }, API_KEY)).toEqual([]);
  });

  it("a webhook secret is shown in exactly one response (its creation), stored only with its endpoint, and never logged or sent", async () => {
    const s = await scenario();
    expect(s.responses.filter((r) => r.includes(s.secret))).toHaveLength(1);
    expect(s.responses.find((r) => r.includes(s.secret))).toMatch(/^201 /);
    expect(where({ logs: s.logs, received: s.received, ...s.db }, s.secret)).toEqual(["webhooks"]);
  });

  it("a 500 answer hides the error: no message from the gateway, no stack trace", async () => {
    const s = await scenario();
    const fiveHundreds = s.responses.filter((r) => r.startsWith("500 "));
    expect(fiveHundreds).toHaveLength(1); // the refund whose gateway call threw
    expect(fiveHundreds[0]).toContain(`"code":"internal_error"`);
    expect(fiveHundreds[0]).not.toMatch(/\bat .+:\d+:\d+|\.ts:\d+|node:internal/);
  });
});

// BUG-35 (docs/testing.md): gateway texts are kept and passed on verbatim. A card number in a gateway error or decline
// message is returned by the API (the collection result, the invoice's lastError, the payment's failureMessage, a refused
// refund's error message), stored in the database, and logged by the server when the gateway throws during a refund.
describe("card details (BUG-35)", () => {
  it("BUG-35: are never returned by the API", async () => {
    const s = await scenario();
    expect(s.responses.filter((r) => r.includes(PAN))).toEqual([]);
  });

  it("BUG-35: are never stored in the database", async () => {
    const s = await scenario();
    expect(where(s.db, PAN)).toEqual([]);
  });

  it("BUG-35: are never written to the logs", async () => {
    const s = await scenario();
    expect(s.logs.filter((l) => l.includes(PAN) || l.includes(CVC))).toEqual([]);
  });

  it("are never sent to webhook receivers (events carry no gateway text)", async () => {
    const s = await scenario();
    expect(s.received.length).toBeGreaterThan(0);
    expect(s.received.filter((r) => r.includes(PAN))).toEqual([]);
  });
});
