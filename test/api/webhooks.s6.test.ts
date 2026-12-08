/**
 * Webhook endpoints over the HTTP API (docs/api.md: POST/GET /v1/webhooks, PATCH/DELETE /v1/webhooks/:id,
 * /deliveries, POST /v1/webhooks/dispatch): creating, listing, disabling, secrets, event filters, and what happens to
 * queued deliveries when an endpoint is disabled or deleted.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { dispatchDue } from "../../src/billing/dispatcher.js";
import { type ApiCall, errorOf, serveApi, useBilling } from "../helpers/index.js";

const ok200 = { fetcher: async () => ({ status: 200 }) };

async function create(call: ApiCall, body: Record<string, unknown>) {
  const r = await call("POST", "/v1/webhooks", body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; url: string; secret: string; events: string[]; active: boolean };
}

describe("creating endpoints", () => {
  it("returns the endpoint once with its full secret, active, listening to everything by default", async () => {
    const t = useBilling();
    const call = await serveApi(t);
    const hook = await create(call, { url: "https://Hooks.Example.com" });
    expect(hook).toMatchObject({ url: "https://hooks.example.com/", events: ["*"], active: true, createdAt: t.now() });
    expect(hook.id).toMatch(/^whk_/);
    expect(hook.secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    expect(t.store.getWebhook(hook.id)?.secret).toBe(hook.secret);
  });

  it("gives every endpoint its own secret", async () => {
    const t = useBilling();
    const call = await serveApi(t);
    const secrets = new Set<string>();
    for (let i = 0; i < 5; i++) secrets.add((await create(call, { url: `https://h${i}.example.com/x` })).secret);
    expect(secrets.size).toBe(5);
  });

  it("keeps event filters, de-duplicated, and refuses unknown ones", async () => {
    const t = useBilling();
    const call = await serveApi(t);
    expect((await create(call, { url: "https://h.example.com", events: ["invoice.*", "subscription.canceled", "invoice.*"] })).events).toEqual(["invoice.*", "subscription.canceled"]);
    for (const events of [[], ["invoice.exploded"], ["orders.*"], "invoice.*"]) {
      const r = await call("POST", "/v1/webhooks", { url: "https://h.example.com", events });
      expect(r.status).toBe(400);
      expect(errorOf(r.body).code).toBe("validation_failed");
    }
  });

  it.each(["http://localhost/h", "http://127.0.0.1:9/h", "http://10.1.2.3/h", "http://192.168.0.10/h"])("refuses the private target %s by default", async (url) => {
    const t = useBilling();
    const call = await serveApi(t);
    const r = await call("POST", "/v1/webhooks", { url });
    expect(r.status).toBe(400);
    expect(t.store.listWebhooks()).toEqual([]);
  });

  it("accepts private targets when explicitly allowed (development)", async () => {
    const t = useBilling();
    const call = await serveApi(t, { allowPrivateWebhookHosts: true });
    expect((await create(call, { url: "http://127.0.0.1:8080/h" })).active).toBe(true);
  });

  it("only pre-checks a few private ranges at creation; the rest is left to delivery time, which never sends to them", async () => {
    const t = useBilling();
    const call = await serveApi(t);
    const hook = await create(call, { url: "http://172.16.5.5/h" }); // accepted by the pre-check
    t.customer();
    const sent: string[] = [];
    await dispatchDue(t.ctx, { fetcher: async (url) => (sent.push(url), { status: 200 }) });
    expect(sent).toEqual([]);
    expect(t.store.listDeliveries(hook.id, 10)[0]).toMatchObject({ status: "pending", lastError: "the endpoint points at a private address" });
  });

  it("refuses bad URLs and credentials in URLs", async () => {
    const t = useBilling();
    const call = await serveApi(t);
    for (const url of ["not a url", "ftp://h.example.com", "https://user:pass@h.example.com/x"]) {
      expect((await call("POST", "/v1/webhooks", { url })).status).toBe(400);
    }
  });
});

describe("listing endpoints and their deliveries", () => {
  it("never shows the full secret again, only its first ten characters", async () => {
    const t = useBilling();
    const call = await serveApi(t);
    const a = await create(call, { url: "https://a.example.com/h" });
    const b = await create(call, { url: "https://b.example.com/h", events: ["invoice.*"] });
    const list = await call("GET", "/v1/webhooks");
    expect(list.status).toBe(200);
    expect(list.body.items.map((w: { id: string }) => w.id)).toEqual([a.id, b.id].sort());
    for (const w of list.body.items) expect(w.secret).toMatch(/^whsec_[0-9a-f]{4}\*\*\*$/);
    expect(list.text).not.toContain(a.secret);
    expect(list.text).not.toContain(b.secret);
  });

  it("lists an endpoint's deliveries newest first, with a limit", async () => {
    const t = useBilling();
    const call = await serveApi(t);
    const hook = await create(call, { url: "https://a.example.com/h" });
    for (let i = 0; i < 3; i++) {
      t.customer();
      t.advance(1000);
    }
    const r = await call("GET", `/v1/webhooks/${hook.id}/deliveries?limit=2`);
    expect(r.body.items).toHaveLength(2);
    expect(r.body.items[0].eventSeq).toBeGreaterThan(r.body.items[1].eventSeq);
  });

  it("queues deliveries only for the events an endpoint listens to", async () => {
    const t = useBilling();
    const call = await serveApi(t);
    const invoices = await create(call, { url: "https://a.example.com/h", events: ["invoice.*"] });
    const cancels = await create(call, { url: "https://b.example.com/h", events: ["subscription.canceled"] });
    const { subscription } = await t.subscribe();
    t.billing.cancelSubscription(subscription.id, { atPeriodEnd: false });
    const typesFor = (id: string) => t.store.listDeliveries(id, 100).map((d) => t.store.getEvent(d.eventSeq)?.type).sort();
    expect(typesFor(invoices.id)).toEqual(["invoice.created", "invoice.finalized", "invoice.paid"]);
    expect(typesFor(cancels.id)).toEqual(["subscription.canceled"]);
  });
});

describe("disabling, re-enabling and deleting endpoints", () => {
  it("disables and re-enables through PATCH, answering with the masked secret", async () => {
    const t = useBilling();
    const call = await serveApi(t);
    const hook = await create(call, { url: "https://a.example.com/h" });
    const off = await call("PATCH", `/v1/webhooks/${hook.id}`, { active: false });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ id: hook.id, active: false });
    expect(off.text).not.toContain(hook.secret);
    expect((await call("PATCH", `/v1/webhooks/${hook.id}`, { active: true })).body.active).toBe(true);
    expect((await call("PATCH", `/v1/webhooks/${hook.id}`, {})).status).toBe(400);
    expect((await call("PATCH", "/v1/webhooks/whk_missing", { active: false })).status).toBe(404);
  });

  it("queues nothing for a disabled endpoint", async () => {
    const t = useBilling();
    const call = await serveApi(t);
    const hook = await create(call, { url: "https://a.example.com/h" });
    await call("PATCH", `/v1/webhooks/${hook.id}`, { active: false });
    t.customer();
    expect(t.store.listDeliveries(hook.id, 10)).toEqual([]);
  });

  // Q8 (docs/testing.md): pinned as the code behaves. Deliveries queued before an endpoint is disabled are marked dead
  // at the next dispatch, without an attempt; re-enabling does not bring them back, and there is no redelivery.
  it("marks deliveries queued before disabling dead at the next dispatch, for good (Q8, current behaviour)", async () => {
    const t = useBilling();
    const call = await serveApi(t);
    const hook = await create(call, { url: "https://a.example.com/h" });
    t.customer();
    await call("PATCH", `/v1/webhooks/${hook.id}`, { active: false });
    const sent: string[] = [];
    const report = await dispatchDue(t.ctx, { fetcher: async (url) => (sent.push(url), { status: 200 }) });
    expect(report).toEqual({ attempted: 1, delivered: 0, retrying: 0, dead: 1 });
    expect(sent).toEqual([]);
    expect(t.store.listDeliveries(hook.id, 10)[0]).toMatchObject({ status: "dead", attempts: 0, lastError: "endpoint or event no longer exists" });
    await call("PATCH", `/v1/webhooks/${hook.id}`, { active: true });
    expect(await dispatchDue(t.ctx, ok200)).toEqual({ attempted: 0, delivered: 0, retrying: 0, dead: 0 });
  });

  it("delivers normally again after re-enabling, for events from then on", async () => {
    const t = useBilling();
    const call = await serveApi(t);
    const hook = await create(call, { url: "https://a.example.com/h" });
    await call("PATCH", `/v1/webhooks/${hook.id}`, { active: false });
    await call("PATCH", `/v1/webhooks/${hook.id}`, { active: true });
    t.customer();
    expect(await dispatchDue(t.ctx, ok200)).toMatchObject({ attempted: 1, delivered: 1 });
  });

  it("deletes an endpoint with its deliveries, and 404s the second time", async () => {
    const t = useBilling();
    const call = await serveApi(t);
    const hook = await create(call, { url: "https://a.example.com/h" });
    t.customer();
    expect((await call("DELETE", `/v1/webhooks/${hook.id}`)).body).toEqual({ deleted: true });
    expect(t.store.listDeliveries(hook.id, 10)).toEqual([]);
    expect((await call("DELETE", `/v1/webhooks/${hook.id}`)).status).toBe(404);
    expect(await dispatchDue(t.ctx, ok200)).toMatchObject({ attempted: 0 });
  });

  it("dispatches due deliveries through POST /v1/webhooks/dispatch (to a local receiver; tests never use the network)", async () => {
    const received: string[] = [];
    const receiver = createServer((req, res) => {
      received.push(String(req.headers["billkeeper-event"]));
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => receiver.close(() => resolve())));
    const t = useBilling();
    const call = await serveApi(t, { allowPrivateWebhookHosts: true });
    await create(call, { url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/h` });
    t.customer();
    const r = await call("POST", "/v1/webhooks/dispatch");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ attempted: 1, delivered: 1, retrying: 0, dead: 0 });
    expect(received).toEqual(["customer.created"]);
  });
});
