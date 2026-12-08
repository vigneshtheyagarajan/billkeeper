import type { Route } from "./http.js";

interface Doc {
  readonly openapi: "3.0.3";
  readonly info: { readonly title: string; readonly version: string; readonly description: string };
  readonly paths: Record<string, Record<string, unknown>>;
  readonly components: { readonly securitySchemes: Record<string, unknown> };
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
  "tax-rates": "Tax",
  "tax-config": "Tax",
  "dunning-policy": "Dunning",
};

/** An OpenAPI 3 description generated from the live route table, so the document can never list a route that is not served. */
export function buildOpenApi(routes: readonly Route[], version = "0.1.0"): Doc {
  const paths: Doc["paths"] = {};
  for (const r of routes) {
    const path = "/" + r.segments.map((s) => (s.startsWith(":") ? `{${s.slice(1)}}` : s)).join("/");
    const tag = SUMMARY[r.segments[1] ?? ""] ?? "Other";
    const params = r.segments
      .filter((s) => s.startsWith(":"))
      .map((s) => ({ name: s.slice(1), in: "path", required: true, schema: { type: "string" } }));
    const op: Record<string, unknown> = {
      tags: [tag],
      operationId: `${r.method.toLowerCase()}_${r.segments.map((s) => s.replace(/[^a-zA-Z0-9]/g, "_")).join("_")}`,
      parameters: params,
      responses: {
        "200": { description: "Success" },
        ...(r.method === "POST" ? { "201": { description: "Created" } } : {}),
        "400": { description: "Validation failed" },
        "401": { description: "Missing or invalid API key" },
        "404": { description: "Not found" },
        "409": { description: "Conflict with the current state" },
      },
    };
    if (r.write) {
      op["requestBody"] = { required: false, content: { "application/json": { schema: { type: "object" } } } };
      (op["parameters"] as unknown[]).push({ name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", minLength: 8, maxLength: 100 } });
    }
    (paths[path] ??= {})[r.method.toLowerCase()] = op;
  }
  return {
    openapi: "3.0.3",
    info: { title: "Billkeeper API", version, description: "Subscription billing: plans, subscriptions, invoices, payments and webhooks. Amounts are integers in minor units." },
    paths,
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
    security: [{ bearer: [] }],
  };
}
