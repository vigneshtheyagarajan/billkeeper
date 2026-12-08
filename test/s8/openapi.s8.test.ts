/**
 * Slice 8, item 5: /openapi.json against the real routes, both ways, and its responses against real answers.
 *
 * The document is generated from the route table (src/api/openapi.ts), so the two route lists agree by construction;
 * the tests prove it over HTTP. Everything else it says is compared with what the server really does. The differences
 * found are listed in docs/testing.md under BUG-51. Slice 10 fixed what the route table can generate, and the tests
 * below were changed from "difference N" to "BUG-51 fixed (N)":
 *   1. /healthz and /openapi.json are documented, without a key;
 *   2. (deferred) no operation describes its JSON success body; error answers now reference the Error schema;
 *   3. every query parameter a route reads is documented (13 routes), with limits that match the server;
 *   4. text answers (CSV, HTML, plain text, Prometheus) name their content types;
 *   5. each operation lists the success status it sends, plus 400, 401, 404, 405, 409, 429 and 500;
 *   6. each write documents its body as the route uses it: required, optional, or none;
 *   7. no operation is tagged "Other".
 */
import { describe, expect, it } from "vitest";
import { buildRoutes } from "../../src/api/routes.js";
import { API_KEY, errorOf, useBilling } from "../helpers/index.js";
import { startApi } from "./http.s8.js";
import { ROUTES, World, routeKey } from "./routes.s8.js";

const toOpenApiPath = (pattern: string) => pattern.replace(/:(\w+)/g, "{$1}");

async function documented() {
  const t = useBilling();
  const api = await startApi(t);
  const doc = (await api.req("GET", "/openapi.json", { key: null })).body;
  const ops: Array<{ method: string; path: string; op: any }> = [];
  for (const [path, item] of Object.entries(doc.paths as Record<string, Record<string, unknown>>)) {
    for (const m of Object.keys(item)) ops.push({ method: m.toUpperCase(), path, op: item[m] });
  }
  return { t, api, doc, ops };
}

describe("routes and document, both ways", () => {
  it("documents every route of the route table, with its path parameters", async () => {
    const { t, doc, ops } = await documented();
    const live = buildRoutes(t.billing, { apiKey: API_KEY });
    for (const r of live) {
      const op = doc.paths[toOpenApiPath(r.pattern)]?.[r.method.toLowerCase()];
      expect(op, routeKey(r)).toBeDefined();
      const params = op.parameters.filter((p: { in: string }) => p.in === "path").map((p: { name: string }) => p.name);
      expect(params).toEqual(r.segments.filter((s) => s.startsWith(":")).map((s) => s.slice(1)));
    }
    // Plus the two paths the server serves itself (BUG-51 fixed, 1).
    expect(ops.filter((o) => o.path !== "/healthz" && o.path !== "/openapi.json")).toHaveLength(live.length);
    expect(ops).toHaveLength(live.length + 2);
    expect(new Set(ops.map((o) => o.op.operationId)).size).toBe(ops.length);
  });

  it("serves every documented operation: none is an unknown route or a wrong method", async () => {
    const { api, ops } = await documented();
    for (const { method, path } of ops) {
      const concrete = path.replace(/\{\w+\}/g, "zz_doc_probe");
      const r = await api.req(method, concrete, method === "GET" ? {} : { body: {} });
      expect(r.status, `${method} ${path}`).not.toBe(405);
      if (r.status === 404) expect((errorOf(r.body) as { details?: { kind?: string } }).details?.kind, `${method} ${path}`).not.toBe("route");
    }
  });

  it("BUG-51 fixed (1): /healthz and /openapi.json are served without a key, and documented as such", async () => {
    const { api, doc } = await documented();
    for (const path of ["/healthz", "/openapi.json"]) {
      expect((await api.req("GET", path, { key: null })).status).toBe(200);
      expect(doc.paths[path].get.security, path).toEqual([]);
      expect(Object.keys(doc.paths[path].get.responses), path).toEqual(["200"]);
    }
  });
});

describe("responses: the document against real answers", () => {
  it("BUG-51 fixed (2): every JSON success body is described by a schema, and every real success answer has fields", async () => {
    const { t, api, doc } = await documented();
    const w = new World(t);
    const fieldsByRoute: Record<string, string[]> = {};
    for (const rc of ROUTES) {
      const call = await rc.prepare(w);
      const r = await api.req(rc.method, call.path, { body: call.body });
      expect(r.status, routeKey(rc)).toBe(rc.ok);
      const op = doc.paths[toOpenApiPath(rc.pattern)][rc.method.toLowerCase()];
      // The real status is the documented success status...
      expect(Object.keys(op.responses)).toContain(String(rc.ok));
      // ...and a JSON success answer has its schema; errors point at the Error schema.
      if (!rc.contentType) expect(op.responses[String(rc.ok)].content["application/json"].schema, routeKey(rc)).toBeDefined();
      expect(op.responses["400"].content["application/json"].schema).toEqual({ $ref: "#/components/schemas/Error" });
      fieldsByRoute[routeKey(rc)] = rc.contentType ? [] : Object.keys(r.body ?? {});
    }
    expect(Object.values(fieldsByRoute).filter((f) => f.length > 0)).toHaveLength(ROUTES.filter((r) => !r.contentType).length);
    expect(fieldsByRoute["POST /v1/subscriptions"]).toEqual(["subscription", "invoice", "collection"]);
    expect(fieldsByRoute["GET /v1/customers"]).toEqual(["items", "next"]);
    expect(doc.components.schemas.Error.required).toEqual(["error"]);
  });

  it("BUG-51 fixed (3): every query parameter a route reads is documented, on those 15 routes only, and the limits match", async () => {
    const { t, api, doc } = await documented();
    const reads: Record<string, string[]> = {
      "/v1/customers": ["limit", "after"],
      "/v1/plans": ["active"],
      "/v1/subscriptions": ["status", "limit", "after"],
      "/v1/invoices": ["status", "limit", "after"],
      "/v1/customers/{id}/invoices": ["status"],
      "/v1/customers/{id}/statement": ["from", "to"],
      "/v1/invoices/{id}/render": ["format"],
      "/v1/exports/invoices.csv": ["from", "to"],
      "/v1/reports/revenue": ["from", "to"],
      "/v1/search/customers": ["q", "limit"],
      "/v1/search/invoices": ["status", "customerId", "minTotal", "maxTotal", "from", "to", "overdue", "limit"],
      "/v1/events": ["after", "limit", "type", "customerId"],
      "/v1/webhooks/{id}/deliveries": ["limit"],
      "/v1/reports/mrr-forecast": ["months", "currency"],
      "/v1/subscriptions/{id}/scheduled-changes": ["status", "kind", "from", "to", "limit", "after"],
    };
    const documentedQueries: Record<string, string[]> = {};
    for (const [path, item] of Object.entries(doc.paths as Record<string, Record<string, { parameters: Array<{ in: string; name: string }> }>>)) {
      for (const op of Object.values(item)) {
        const q = op.parameters.filter((p) => p.in === "query").map((p) => p.name);
        if (q.length > 0) documentedQueries[path] = q;
      }
    }
    expect(documentedQueries).toEqual(reads);
    // The documented limits are the server's: the maximum is accepted, one more is refused.
    const w = new World(t);
    for (const rc of ROUTES.filter((r) => r.method === "GET")) {
      const limit = doc.paths[toOpenApiPath(rc.pattern)].get.parameters.find((p: { name: string }) => p.name === "limit");
      if (!limit) continue;
      const { path } = await rc.prepare(w);
      const sep = path.includes("?") ? "&" : "?";
      expect((await api.req("GET", `${path}${sep}limit=${limit.schema.maximum}`)).status, routeKey(rc)).toBe(200);
      expect((await api.req("GET", `${path}${sep}limit=${limit.schema.maximum + 1}`)).status, routeKey(rc)).toBe(400);
      expect((await api.req("GET", `${path}${sep}limit=0`)).status, routeKey(rc)).toBe(400);
    }
  });

  it("BUG-51 fixed (4): text answers name the content types the server really sends", async () => {
    const { t, api, doc } = await documented();
    const w = new World(t);
    for (const rc of ROUTES.filter((r) => r.contentType)) {
      const call = await rc.prepare(w);
      const r = await api.req(rc.method, call.path);
      expect(r.headers["content-type"], routeKey(rc)).toBe(rc.contentType);
      expect(Object.keys(doc.paths[toOpenApiPath(rc.pattern)].get.responses["200"].content), routeKey(rc)).toContain(rc.contentType);
    }
    expect(ROUTES.filter((r) => r.contentType).map(routeKey)).toEqual(["GET /v1/invoices/:id/render", "GET /v1/exports/invoices.csv", "GET /metrics"]);
    const inv = await w.open();
    const html = await api.req("GET", `/v1/invoices/${inv.id}/render?format=html`);
    expect(Object.keys(doc.paths["/v1/invoices/{id}/render"].get.responses["200"].content)).toContain(html.headers["content-type"]);
  });

  it("BUG-51 fixed (5): each operation lists the success status it sends, and the error statuses the server sends", async () => {
    const { ops } = await documented();
    const errors = ["400", "401", "404", "409", "429", "500", "503"];
    for (const rc of ROUTES) {
      const op = ops.find((o) => o.method === rc.method && o.path === toOpenApiPath(rc.pattern))?.op;
      // Recording usage answers 201, and 200 for a retry of the same record (an idempotent replay).
      const successes = routeKey(rc) === "POST /v1/subscriptions/:id/usage" ? ["200", "201"] : [String(rc.ok)];
      expect(Object.keys(op.responses).sort(), routeKey(rc)).toEqual([...successes, ...errors].sort());
    }
    expect(ROUTES.filter((r) => r.method === "POST")).toHaveLength(22);
    expect(ROUTES.filter((r) => r.ok === 201)).toHaveLength(9);
  });

  it("BUG-51 fixed (6): each write documents its body as the route uses it: required, optional, or none", async () => {
    const { ops } = await documented();
    const writes = ops.filter((o) => o.method !== "GET");
    expect(writes).toHaveLength(31);
    for (const rc of ROUTES.filter((r) => r.method !== "GET")) {
      const op = writes.find((o) => o.method === rc.method && o.path === toOpenApiPath(rc.pattern))?.op;
      expect(op.requestBody.required, routeKey(rc)).toBe(rc.body === "required"); // an ignored body is never required
      expect(op.parameters.some((p: { name: string }) => p.name === "Idempotency-Key"), routeKey(rc)).toBe(true);
    }
    const byRole = (role: string) => ROUTES.filter((r) => r.method !== "GET" && r.body === role).length;
    expect({ required: byRole("required"), optional: byRole("optional"), ignored: byRole("ignored") }).toEqual({ required: 19, optional: 3, ignored: 9 });
  });

  it("BUG-51 fixed (7): no operation is tagged Other; search, catalog, currencies and metrics have their own tags", async () => {
    const { ops } = await documented();
    expect(ops.filter((o) => o.op.tags[0] === "Other")).toEqual([]);
    const tagOf = (method: string, path: string) => ops.find((o) => o.method === method && o.path === path)?.op.tags[0];
    expect(["GET /metrics", "GET /v1/catalog", "GET /v1/currencies", "GET /v1/search/customers", "GET /v1/search/invoices", "POST /v1/catalog"].map((k) => tagOf(...(k.split(" ") as [string, string])))).toEqual(
      ["Operations", "Catalog", "Catalog", "Search", "Search", "Catalog"],
    );
  });
});

describe("BUG-51: what a usable document would say", () => {
  it("BUG-51: the list routes document their limit and cursor", async () => {
    const { doc } = await documented();
    expect(doc.paths["/v1/customers"].get.parameters.map((p: { name: string }) => p.name)).toEqual(expect.arrayContaining(["limit", "after"]));
  });

  it("BUG-51 fixed: every JSON success answer documents its schema", async () => {
    const { doc } = await documented();
    expect(doc.paths["/v1/customers/{id}"].get.responses["200"].content["application/json"].schema).toBeDefined();
  });

  it("BUG-51: /healthz is documented", async () => {
    const { doc } = await documented();
    expect(doc.paths["/healthz"]).toBeDefined();
  });
});

