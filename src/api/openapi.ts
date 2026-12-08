import type { Route } from "./http.js";

interface Doc {
  readonly openapi: "3.0.3";
  readonly info: { readonly title: string; readonly version: string; readonly description: string };
  readonly paths: Record<string, Record<string, unknown>>;
  readonly components: { readonly securitySchemes: Record<string, unknown>; readonly schemas: Record<string, unknown> };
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

const ERROR = { $ref: "#/components/schemas/Error" };
const errorResponse = (description: string) => ({ description, content: { "application/json": { schema: ERROR } } });

/** The error answers every authenticated operation can give; the server sends each of them. */
const ERRORS = {
  "400": errorResponse("Validation failed"),
  "401": errorResponse("Missing or invalid API key"),
  "404": errorResponse("Not found"),
  "405": errorResponse("The path exists, but not with this method"),
  "409": errorResponse("Conflict with the current state, or an idempotency key in use"),
  "429": errorResponse("Rate limited; see the retry-after header"),
  "500": errorResponse("Internal error"),
};

/**
 * An OpenAPI 3 description generated from the live route table, so the document can never list a route that is not
 * served. Query parameters, success status, text content types and what a write does with its body come from each
 * route's `doc` (src/api/routes.ts); the JSON success bodies are not described yet (BUG-51, deferred).
 */
export function buildOpenApi(routes: readonly Route[], version = "0.1.0"): Doc {
  const paths: Doc["paths"] = {};
  for (const r of routes) {
    const path = "/" + r.segments.map((s) => (s.startsWith(":") ? `{${s.slice(1)}}` : s)).join("/");
    const section = r.segments[0] === "v1" ? r.segments[1] ?? "" : r.segments[0] ?? "";
    const tag = SUMMARY[section] ?? "Other";
    const params: unknown[] = r.segments
      .filter((s) => s.startsWith(":"))
      .map((s) => ({ name: s.slice(1), in: "path", required: true, schema: { type: "string" } }));
    for (const q of r.doc.query ?? []) {
      const { name, description, type, ...rest } = q;
      params.push({ name, in: "query", required: false, ...(description ? { description } : {}), schema: { type, ...rest } });
    }
    const success = r.doc.status ?? 200;
    // Text answers name their content types; JSON bodies are not described yet (BUG-51, deferred).
    const content = r.doc.produces ? { content: Object.fromEntries(r.doc.produces.map((t) => [t, { schema: { type: "string" } }])) } : {};
    const op: Record<string, unknown> = {
      tags: [tag],
      operationId: `${r.method.toLowerCase()}_${r.segments.map((s) => s.replace(/[^a-zA-Z0-9]/g, "_")).join("_")}`,
      parameters: params,
      responses: { [String(success)]: { description: success === 201 ? "Created" : "Success", ...content }, ...ERRORS },
    };
    if (r.write) {
      const body = r.doc.body ?? "required";
      if (body !== "ignored") op["requestBody"] = { required: body === "required", content: { "application/json": { schema: { type: "object" } } } };
      params.push({ name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", minLength: 8, maxLength: 100 } });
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
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: { error: { type: "object", required: ["code", "message"], properties: { code: { type: "string" }, message: { type: "string" }, details: { type: "object" } } } },
        },
      },
    },
    security: [{ bearer: [] }],
  };
}
