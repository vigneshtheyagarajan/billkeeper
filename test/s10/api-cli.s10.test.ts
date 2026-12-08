/**
 * Slice 10, item 10: BUG-50, BUG-53, BUG-54, BUG-56, BUG-57 and BUG-58 fixed, and BUG-51 fixed as far as the route
 * table can say it (query parameters, success status, text content types, body use, error statuses, tags, the two
 * paths the server serves itself). Describing each JSON success body is deferred (docs/testing.md, "Deferred").
 */
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listen } from "../../src/api/server.js";
import { ROUTE_DOCS, buildRoutes } from "../../src/api/routes.js";
import { API_KEY, errorOf, makeBilling, useBilling, useTempDir, webhookFixture } from "../helpers/index.js";
import { runCli, spawnCli } from "../s8/cli.s8.js";
import { startApi } from "../s8/http.s8.js";
import { ROUTES, routeKey } from "../s8/routes.s8.js";

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

describe("BUG-50: the events cursor is called after in its errors", () => {
  it("names `after` for text, a negative number and a fraction, and pages correctly with a good one", async () => {
    const t = useBilling();
    const api = await startApi(t);
    for (let i = 0; i < 3; i++) t.customer();
    for (const [v, message] of [["x", "after must be an integer"], ["-2", "after must be between 0 and 9007199254740991"], ["0.5", "after must be an integer"]]) {
      const r = await api.req("GET", `/v1/events?after=${v}`);
      expect([r.status, errorOf(r.body).message], v).toEqual([400, message]);
    }
    const page = await api.req("GET", "/v1/events?after=1&limit=1");
    expect(page.body.items.map((e: { seq: number }) => e.seq)).toEqual([2]);
    expect(page.body.next).toBe(2);
  });
});

describe("BUG-56: deliveries of an endpoint that does not exist", () => {
  it("is a 404 for an unknown or deleted endpoint, and an empty list for a real endpoint without deliveries", async () => {
    const t = useBilling();
    const api = await startApi(t);
    t.store.tx(() => t.store.putWebhook(webhookFixture({ id: "whk_quiet" })));
    expect(await api.req("GET", "/v1/webhooks/whk_quiet/deliveries").then((r) => [r.status, r.body])).toEqual([200, { items: [] }]);
    await api.req("DELETE", "/v1/webhooks/whk_quiet");
    for (const id of ["whk_quiet", "whk_never"]) {
      const r = await api.req("GET", `/v1/webhooks/${id}/deliveries`);
      expect([r.status, errorOf(r.body).code], id).toEqual([404, "not_found"]);
    }
  });
});

describe("BUG-57: void and uncollectible in the wrong state are 409 invalid_state", () => {
  it("void of a void invoice, uncollectible of an uncollectible one, and both on a paid one: 409 with the status", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const decline = (c: { id: string }) => t.gateway.decline(c.id, "card_declined");
    const [a, b] = [t.customer(), t.customer()];
    decline(a);
    decline(b);
    const va = (await t.subscribe({ customer: a })).invoice!;
    const vb = (await t.subscribe({ customer: b })).invoice!;
    const paid = (await t.subscribe()).invoice!;
    expect((await api.req("POST", `/v1/invoices/${va.id}/void`)).status).toBe(200);
    expect((await api.req("POST", `/v1/invoices/${vb.id}/uncollectible`)).status).toBe(200);
    const cases: Array<[string, string, string]> = [[va.id, "void", "void"], [va.id, "uncollectible", "void"], [vb.id, "uncollectible", "uncollectible"], [vb.id, "void", "uncollectible"], [paid.id, "void", "paid"], [paid.id, "uncollectible", "paid"]];
    for (const [id, action, status] of cases) {
      const r = await api.req("POST", `/v1/invoices/${id}/${action}`);
      expect([r.status, errorOf(r.body).code, (errorOf(r.body) as { details?: unknown }).details], `${action} on ${status}`).toEqual([409, "invalid_state", { status }]);
    }
  });

  it("voiding an open invoice that has a payment on it stays a 400: the request, not the state, is what is wrong (refund instead)", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const c = t.customer();
    t.gateway.decline(c.id, "card_declined");
    const inv = (await t.subscribe({ customer: c, plan: { pricing: { model: "flat", amount: 1000 } } })).invoice!;
    t.store.putInvoice({ ...t.store.requireInvoice(inv.id), amountPaid: 100 });
    const r = await api.req("POST", `/v1/invoices/${inv.id}/void`);
    expect([r.status, errorOf(r.body).message]).toEqual([400, "an invoice with payments on it cannot be voided; refund it instead"]);
  });
});

describe("BUG-53: configuration errors from main() are one line and exit 1", () => {
  it.each([
    [{ BILLKEEPER_PORT: "70000" }, "error: validation_failed: BILLKEEPER_PORT must be a whole number from 1 to 65535\n"],
    [{ BILLKEEPER_DUE_DAYS: "soon" }, null],
  ])("%j", async (env, message) => {
    const r = await runCli(["overview"], { BILLKEEPER_DB: join(useTempDir(), "x.db"), ...env });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    if (message) expect(r.err).toBe(message);
    else expect(r.err).toMatch(/^error: [^\n]+\n$/);
  });

  it("an unopenable database file is one line too, and main() resolves instead of throwing", async () => {
    const r = await runCli(["overview"], { BILLKEEPER_DB: useTempDir() });
    expect(r).toMatchObject({ code: 1, out: "" });
    expect(r.err).toMatch(/^error: [^\n]*unable to open database file\n$/);
  });
});

describe("BUG-54: the command line lists every row", () => {
  it("invoices: 205 of them, all listed once, in id order", async () => {
    const path = join(useTempDir(), "many.db");
    const t = makeBilling({ dbPath: path });
    const plan = t.plan();
    const ids: string[] = [];
    for (let i = 0; i < 205; i++) ids.push((await t.subscribe({ plan })).invoice!.number as string);
    t.close();
    const lines = (await runCli(["invoices"], { BILLKEEPER_DB: path })).out.split("\n").filter(Boolean);
    expect(lines).toHaveLength(206);
    expect(new Set(lines.slice(1).map((l) => l.split(/\s+/)[0])).size).toBe(205);
    expect(lines.slice(1).map((l) => l.split(/\s+/)[0]).sort()).toEqual([...ids].sort());
    expect((await runCli(["invoices", "--status", "paid"], { BILLKEEPER_DB: path })).out.split("\n").filter(Boolean)).toHaveLength(206);
  }, 30_000);
});

describe("BUG-58: serve and listen report binding honestly", () => {
  it("a second server on a busy port says so in one line and exits 1, while the first keeps answering", async () => {
    const port = await freePort();
    const db = join(useTempDir(), "serve.db");
    const env = { BILLKEEPER_DB: db, BILLKEEPER_API_KEY: API_KEY, BILLKEEPER_PORT: String(port), BILLKEEPER_TICK_MS: "3600000" };
    const first = spawnCli(["serve"], env);
    try {
      await first.waitFor(`listening on http://127.0.0.1:${port}`);
      const second = spawnCli(["serve"], env);
      expect(await second.code).toBe(1);
      expect(second.output().out).toBe("");
      expect(second.output().err).toMatch(/^error: listen EADDRINUSE[^\n]*\n$/);
      expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    } finally {
      first.kill("SIGTERM");
    }
    expect(await first.code).toBe(0);
  }, 30_000);

  it("listen().ready resolves once bound, and rejects with the bind error (no unhandled rejection when nobody waits)", async () => {
    const t = useBilling();
    const port = await freePort();
    const a = listen(t.billing, { apiKey: API_KEY, port, tickMs: 3_600_000 });
    await a.ready;
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    const b = listen(t.billing, { apiKey: API_KEY, port, tickMs: 3_600_000 });
    await expect(b.ready).rejects.toMatchObject({ code: "EADDRINUSE" });
    const c = listen(t.billing, { apiKey: API_KEY, port, tickMs: 3_600_000 }); // nobody waits on c.ready
    await once(c.server, "error"); // the bind failed...
    await new Promise((r) => setImmediate(r)); // ...and an unhandled rejection would have been reported by now
    await Promise.all([a.stop(), b.stop(), c.stop()]);
  });
});

describe("BUG-51: what the route table now says in the OpenAPI document", () => {
  it("every entry of ROUTE_DOCS belongs to a real route (no stale entries), and every catalogued route is served", () => {
    const t = useBilling();
    const live = new Set(buildRoutes(t.billing, { apiKey: API_KEY }).map((r) => `${r.method} ${r.pattern}`));
    for (const key of Object.keys(ROUTE_DOCS)) expect(live.has(key), key).toBe(true);
    for (const rc of ROUTES) expect(live.has(routeKey(rc)), routeKey(rc)).toBe(true);
  });

  it("the success status in the route table is the one each route really answers", async () => {
    const t = useBilling();
    const live = buildRoutes(t.billing, { apiKey: API_KEY });
    for (const rc of ROUTES) {
      const r = live.find((x) => x.method === rc.method && x.pattern === rc.pattern);
      expect(r?.doc.status ?? 200, routeKey(rc)).toBe(rc.ok);
      expect(r?.doc.produces?.[0], routeKey(rc)).toBe(rc.contentType);
      if (rc.method !== "GET") expect(r?.doc.body ?? "required", routeKey(rc)).toBe(rc.body);
    }
  });

  it("documents the events cursor as an integer and the list cursor as a string, with their limits", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const doc = (await api.req("GET", "/openapi.json", { key: null })).body;
    const q = (path: string, name: string) => doc.paths[path].get.parameters.find((p: { name: string }) => p.name === name);
    expect(q("/v1/events", "after").schema).toEqual({ type: "integer", minimum: 0, default: 0 });
    expect(q("/v1/events", "limit").schema).toEqual({ type: "integer", minimum: 1, maximum: 500, default: 100 });
    expect(q("/v1/customers", "after").schema).toEqual({ type: "string" });
    expect(q("/v1/search/invoices", "limit").schema.maximum).toBe(1000);
    expect(q("/v1/invoices", "status").schema.enum).toEqual(["draft", "open", "paid", "void", "uncollectible"]);
  });
});
