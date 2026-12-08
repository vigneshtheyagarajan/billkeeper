import type { Route } from "./http.js";
import { COMPONENTS, type Schema, ref } from "./schemas.js";
import { SPECS, type RouteSpec } from "./spec.js";

interface Doc {
  readonly openapi: "3.0.3";
  readonly info: { readonly title: string; readonly version: string; readonly description: string };
  readonly paths: Record<string, Record<string, unknown>>;
  readonly components: { readonly securitySchemes: Record<string, unknown>; readonly schemas: Record<string, Schema> };
  readonly security: Array<Record<string, string[]>>;
}

const SUMMARY: Record<string, string> = {
  customers: "Customers",
  plans: "Plans",
  coupons: "Coupons",
  subscriptions: "Subscriptions",
  invoices: "Invoices",
  refunds: "Refunds",
  webhooks: "Webhooks",
  reports: "Reports",
  events: "Events",
  exports: "Exports",
  run: "Operations",
  metrics: "Operations",
  search: "Search",
  catalog: "Catalog",
  currencies: "Catalog",
  "tax-rates": "Tax",
  "tax-config": "Tax",
  "dunning-policy": "Dunning",
};

/** The spec of a route; every route has one (test/api/docs.test.ts). */
export function specOf(r: Pick<Route, "method" | "pattern">): RouteSpec {
  const spec = SPECS[`${r.method} ${r.pattern}`];
  if (!spec) throw new Error(`no spec for ${r.method} ${r.pattern}`);
  return spec;
}

export function openApiPath(r: Pick<Route, "segments">): string {
  return "/" + r.segments.map((s) => (s.startsWith(":") ? `{${s.slice(1)}}` : s)).join("/");
}

const ERRORS: Record<string, string> = {
  "400": "Validation failed (error.code validation_failed)",
  "401": "Missing or invalid API key (unauthorized)",
  "404": "Not found (not_found)",
  "409": "Conflict with the current state (conflict or invalid_state)",
  "429": "Too many requests (rate_limited)",
  "500": "Something went wrong on our side (internal_error)",
  "503": "The database is busy (busy): nothing was written; send the same request again after Retry-After seconds",
};

/** An OpenAPI 3 description generated from the live route table, so the document can never list a route that is not served. */
export function buildOpenApi(routes: readonly Route[], version = "0.1.0"): Doc {
  const paths: Doc["paths"] = {};
  for (const r of routes) {
    const spec = specOf(r);
    const path = openApiPath(r);
    const tag = SUMMARY[(r.segments[0] === "v1" ? r.segments[1] : r.segments[0]) ?? ""] ?? "Other";
    const params: unknown[] = r.segments
      .filter((s) => s.startsWith(":"))
      .map((s) => ({ name: s.slice(1), in: "path", required: true, schema: { type: "string" } }));
    for (const [name, p] of Object.entries(spec.query ?? {})) {
      params.push({ name, in: "query", required: p.required ?? false, schema: p.schema, ...(p.description ? { description: p.description } : {}) });
    }
    const responses: Record<string, unknown> = {};
    for (const res of spec.responses) {
      const content = res.contentType ? { [res.contentType]: { schema: { type: "string" } } } : { "application/json": { schema: res.schema } };
      const key = String(res.status);
      const prev = responses[key] as { description: string; content: Record<string, unknown> } | undefined;
      responses[key] = prev ? { description: `${prev.description}; ${res.description}`, content: { ...prev.content, ...content } } : { description: res.description, content };
    }
    for (const [status, description] of Object.entries(ERRORS)) responses[status] = { description, content: { "application/json": { schema: ref("Error") } } };
    const op: Record<string, unknown> = {
      tags: [tag],
      summary: spec.summary,
      operationId: `${r.method.toLowerCase()}_${r.segments.map((s) => s.replace(/[^a-zA-Z0-9]/g, "_")).join("_")}`,
      parameters: params,
      responses,
      ...(spec.strict ? { "x-strict": true } : {}),
    };
    if (r.write) {
      if (spec.body) op["requestBody"] = { required: spec.bodyRequired ?? false, content: { "application/json": { schema: spec.body } } };
      else op["requestBody"] = { required: false, content: { "application/json": { schema: { type: "object" } } } };
      (op["parameters"] as unknown[]).push({ name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", minLength: 8, maxLength: 100 } });
    }
    (paths[path] ??= {})[r.method.toLowerCase()] = op;
  }
  // Served by the server itself, without a key.
  const open = (operationId: string, description: string) => ({
    tags: ["Operations"], operationId, security: [], parameters: [],
    responses: { "200": { description } },
  });
  paths["/healthz"] = { get: open("get_healthz", "The server is up: {\"ok\": true}") };
  paths["/openapi.json"] = { get: open("get_openapi_json", "This document") };
  return {
    openapi: "3.0.3",
    info: { title: "Billkeeper API", version, description: "Subscription billing: plans, subscriptions, invoices, payments and webhooks. Amounts are integers in minor units." },
    paths,
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, schemas: COMPONENTS },
    security: [{ bearer: [] }],
  };
}
