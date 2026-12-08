import { dispatchDue } from "../billing/dispatcher.js";
import type { Billing } from "../billing/engine.js";
import { verifyIntegrity } from "../billing/integrity.js";
import { customerStatement } from "../billing/statements.js";
import { searchCustomers, searchInvoices } from "../billing/search.js";
import { collectMetrics } from "../billing/metrics.js";
import { listCurrencies } from "../core/currencies.js";
import { exportCatalog, importCatalog } from "../billing/catalog.js";
import { agingReport, checkRange, mrrReport, overview, revenueReport } from "../billing/reports.js";
import { parseCouponActive } from "../core/discounts.js";
import { invoicesToCsv, renderInvoiceHtml, renderInvoiceText } from "../core/render.js";
import type { TaxConfig } from "../core/tax.js";
import { maskSecret, newSecret, parseWebhookActive, parseWebhookInput } from "../core/webhooks.js";
import { NotFoundError, StateError, ValidationError } from "../util/errors.js";
import { idFor } from "../util/ids.js";
import { fieldsOf, optEnum, optString, parseTimestamp, reqArray, reqInt, reqString } from "../util/validate.js";
import { type QueryParam, type Route, type RouteDoc, created, ok, parseLimit, route } from "./http.js";
import type { ServerOptions } from "./server.js";

function timeQuery(q: URLSearchParams, key: string, fallback: number): number {
  const raw = q.get(key);
  return raw === null ? fallback : parseTimestamp(raw, key);
}

function parseTaxConfig(body: unknown): TaxConfig {
  const o = fieldsOf(body, ["sellerCountry", "reverseChargeCountries", "rounding"]);
  const seller = optString(o, "sellerCountry", 2);
  const countries = o["reverseChargeCountries"] === undefined ? null : reqArray(o, "reverseChargeCountries", 100).map((c) => String(c).toUpperCase());
  if (countries && countries.some((c) => !/^[A-Z]{2}$/.test(c))) throw new ValidationError("reverseChargeCountries must be two-letter country codes");
  return {
    sellerCountry: seller === undefined ? null : seller.toUpperCase(),
    reverseChargeCountries: countries ?? [],
    rounding: optEnum(o, "rounding", ["per_line", "per_invoice"] as const) ?? "per_invoice",
  };
}

// ---- what the OpenAPI document says beyond method and path (BUG-51), by "METHOD pattern"
const LIMIT = (max: number, fallback: number): QueryParam => ({ name: "limit", type: "integer", minimum: 1, maximum: max, default: fallback, description: "How many items to return." });
const AFTER: QueryParam = { name: "after", type: "string", description: "The cursor: pass the `next` of the previous page." };
const TIME = (name: "from" | "to", description: string): QueryParam => ({ name, type: "string", format: "date-time", description: `${description} An ISO-8601 time with a zone.` });
const RANGE = [TIME("from", "Start of the range, included."), TIME("to", "End of the range, excluded.")];
const SUB_STATUS: QueryParam = { name: "status", type: "string", enum: ["trialing", "active", "past_due", "paused", "unpaid", "canceled"] };
const INV_STATUS: QueryParam = { name: "status", type: "string", enum: ["draft", "open", "paid", "void", "uncollectible"] };

export const ROUTE_DOCS: Readonly<Record<string, RouteDoc>> = {
  "POST /v1/customers": { status: 201 },
  "GET /v1/customers": { query: [LIMIT(200, 50), AFTER] },
  "DELETE /v1/customers/:id": { body: "ignored" },
  "GET /v1/customers/:id/invoices": { query: [INV_STATUS] },
  "GET /v1/customers/:id/statement": { query: RANGE },
  "POST /v1/plans": { status: 201 },
  "GET /v1/plans": { query: [{ name: "active", type: "boolean", description: "true lists only the active plans." }] },
  "POST /v1/coupons": { status: 201 },
  "POST /v1/tax-rates": { status: 201 },
  "POST /v1/subscriptions": { status: 201 },
  "GET /v1/subscriptions": { query: [SUB_STATUS, LIMIT(200, 50), AFTER] },
  "POST /v1/subscriptions/:id/cancel": { body: "optional" },
  "POST /v1/subscriptions/:id/undo-cancel": { body: "ignored" },
  "POST /v1/subscriptions/:id/pause": { body: "optional" },
  "POST /v1/subscriptions/:id/resume": { body: "ignored" },
  "POST /v1/subscriptions/:id/usage": { status: 201 },
  "GET /v1/invoices": { query: [INV_STATUS, LIMIT(200, 50), AFTER] },
  "GET /v1/invoices/:id/render": { query: [{ name: "format", type: "string", enum: ["text", "html"], default: "text" }], produces: ["text/plain; charset=utf-8", "text/html; charset=utf-8"] },
  "POST /v1/invoices/:id/pay": { body: "ignored" },
  "POST /v1/invoices/:id/void": { body: "ignored" },
  "POST /v1/invoices/:id/uncollectible": { body: "ignored" },
  "POST /v1/refunds": { status: 201 },
  "GET /v1/exports/invoices.csv": { query: RANGE, produces: ["text/csv; charset=utf-8"] },
  "POST /v1/run": { body: "ignored" },
  "GET /v1/reports/revenue": { query: RANGE },
  "GET /metrics": { produces: ["text/plain; version=0.0.4"] },
  "GET /v1/search/customers": { query: [{ name: "q", type: "string", description: "Text to look for in email and name." }, LIMIT(200, 50)] },
  "GET /v1/search/invoices": {
    query: [
      INV_STATUS, { name: "customerId", type: "string" }, { name: "minTotal", type: "integer", description: "In minor units." }, { name: "maxTotal", type: "integer", description: "In minor units." },
      ...RANGE, { name: "overdue", type: "boolean", description: "true keeps only open invoices past their due date." }, LIMIT(1000, 100),
    ],
  },
  "GET /v1/events": {
    query: [{ name: "after", type: "integer", minimum: 0, default: 0, description: "The cursor: the last event number seen." }, LIMIT(500, 100), { name: "type", type: "string" }, { name: "customerId", type: "string" }],
  },
  "POST /v1/webhooks": { status: 201 },
  "DELETE /v1/webhooks/:id": { body: "ignored" },
  "GET /v1/webhooks/:id/deliveries": { query: [LIMIT(200, 50)] },
  "POST /v1/webhooks/dispatch": { body: "ignored" },
};

export function buildRoutes(b: Billing, options: ServerOptions): Route[] {
  return routeTable(b, options).map((r) => ({ ...r, doc: ROUTE_DOCS[`${r.method} ${r.pattern}`] ?? r.doc }));
}

function routeTable(b: Billing, options: ServerOptions): Route[] {
  const s = b.store;
  return [
    // ---- customers
    route("POST", "/v1/customers", (r) => created(b.createCustomer(r.body))),
    route("GET", "/v1/customers", (r) => ok(s.listCustomers(parseLimit(r.query), r.query.get("after")))),
    route("GET", "/v1/customers/:id", (r) => ok(s.requireCustomer(r.params["id"] as string))),
    route("PATCH", "/v1/customers/:id", (r) => ok(b.updateCustomer(r.params["id"] as string, r.body))),
    route("DELETE", "/v1/customers/:id", (r) => ok(b.deleteCustomer(r.params["id"] as string))),
    route("GET", "/v1/customers/:id/subscriptions", (r) => ok({ items: s.listSubscriptionsForCustomer(s.requireCustomer(r.params["id"] as string).id) })),
    route("GET", "/v1/customers/:id/invoices", (r) => ok({ items: s.listInvoicesForCustomer(s.requireCustomer(r.params["id"] as string).id, r.query.get("status")) })),
    route("GET", "/v1/customers/:id/balance", (r) => {
      const c = s.requireCustomer(r.params["id"] as string);
      return ok({ balance: c.balance, currency: c.currency, entries: s.listBalanceEntries(c.id) });
    }),
    route("POST", "/v1/customers/:id/balance", (r) => {
      const o = fieldsOf(r.body, ["amount", "reason"]);
      return ok(b.adjustBalance(r.params["id"] as string, reqInt(o, "amount"), reqString(o, "reason", 200)));
    }),
    route("GET", "/v1/customers/:id/credit-notes", (r) => ok({ items: s.listCreditNotesForCustomer(s.requireCustomer(r.params["id"] as string).id) })),

    // ---- plans, coupons, tax, policies
    route("POST", "/v1/plans", (r) => created(b.createPlan(r.body))),
    route("GET", "/v1/plans", (r) => ok({ items: s.listPlans(r.query.get("active") === "true") })),
    route("GET", "/v1/plans/:id", (r) => ok(s.requirePlan(r.params["id"] as string))),
    route("PATCH", "/v1/plans/:id", (r) => ok(b.updatePlan(r.params["id"] as string, r.body))),
    route("POST", "/v1/coupons", (r) => created(b.createCoupon(r.body))),
    route("GET", "/v1/coupons", () => ok({ items: s.listCoupons() })),
    route("GET", "/v1/coupons/:id", (r) => ok(s.requireCoupon(r.params["id"] as string))),
    route("PATCH", "/v1/coupons/:id", (r) => {
      if (parseCouponActive(r.body)) throw new StateError("a deactivated coupon cannot be turned back on; create a new one");
      return ok(b.deactivateCoupon(r.params["id"] as string));
    }),
    route("POST", "/v1/tax-rates", (r) => created(b.createTaxRate(r.body))),
    route("GET", "/v1/tax-rates", () => ok({ items: s.listTaxRates(false), config: s.taxConfig() })),
    route("PUT", "/v1/tax-config", (r) => ok(b.setTaxConfig(parseTaxConfig(r.body)))),
    route("GET", "/v1/dunning-policy", () => ok(s.dunningPolicy())),
    route("PUT", "/v1/dunning-policy", (r) => ok(b.setDunningPolicy(r.body))),

    // ---- subscriptions
    route("POST", "/v1/subscriptions", async (r) => created(await b.createSubscription(r.body))),
    route("GET", "/v1/subscriptions", (r) => ok(s.listSubscriptions(r.query.get("status"), parseLimit(r.query), r.query.get("after")))),
    route("GET", "/v1/subscriptions/:id", (r) => ok(s.requireSubscription(r.params["id"] as string))),
    route("PATCH", "/v1/subscriptions/:id", async (r) => ok(await b.changeSubscription(r.params["id"] as string, r.body))),
    route("POST", "/v1/subscriptions/:id/cancel", (r) => ok(b.cancelSubscription(r.params["id"] as string, r.body))),
    route("POST", "/v1/subscriptions/:id/undo-cancel", (r) => ok(b.undoCancel(r.params["id"] as string))),
    route("POST", "/v1/subscriptions/:id/pause", (r) => ok(b.pauseSubscription(r.params["id"] as string, r.body))),
    route("POST", "/v1/subscriptions/:id/resume", async (r) => ok(await b.resumeSubscription(r.params["id"] as string))),
    route("GET", "/v1/subscriptions/:id/upcoming-invoice", (r) => ok(b.previewNextInvoice(r.params["id"] as string))),
    route("GET", "/v1/subscriptions/:id/invoices", (r) => ok({ items: s.listInvoicesForSubscription(s.requireSubscription(r.params["id"] as string).id) })),
    route("POST", "/v1/subscriptions/:id/usage", (r) => {
      const out = b.recordUsage(r.params["id"] as string, r.body);
      return out.duplicate ? ok(out) : created(out);
    }),

    // ---- invoices and payments
    route("GET", "/v1/invoices", (r) => ok(s.listInvoices(r.query.get("status"), parseLimit(r.query), r.query.get("after")))),
    route("GET", "/v1/invoices/:id", (r) => ok(s.requireInvoice(r.params["id"] as string))),
    route("GET", "/v1/invoices/:id/render", (r) => {
      const inv = s.requireInvoice(r.params["id"] as string);
      const customer = s.getCustomer(inv.customerId) ?? null;
      const format = r.query.get("format") ?? "text";
      if (format === "html") return { status: 200, body: null, text: { contentType: "text/html; charset=utf-8", content: renderInvoiceHtml(inv, customer, b.ctx.options.sellerName) } };
      if (format === "text") return { status: 200, body: null, text: { contentType: "text/plain; charset=utf-8", content: renderInvoiceText(inv, customer, b.ctx.options.sellerName) } };
      throw new ValidationError("format must be text or html");
    }),
    route("GET", "/v1/invoices/:id/payments", (r) => ok({ items: s.listPaymentsForInvoice(s.requireInvoice(r.params["id"] as string).id) })),
    route("POST", "/v1/invoices/:id/pay", async (r) => ok(await b.collectInvoice(r.params["id"] as string))),
    route("POST", "/v1/invoices/:id/mark-paid", (r) => ok(b.payManually(r.params["id"] as string, reqString(fieldsOf(r.body, ["reference"]), "reference", 100)))),
    route("POST", "/v1/invoices/:id/void", (r) => ok(b.voidInvoice(r.params["id"] as string))),
    route("POST", "/v1/invoices/:id/uncollectible", (r) => ok(b.markUncollectible(r.params["id"] as string))),
    route("POST", "/v1/refunds", async (r) => created(await b.refundPayment(r.body))),
    route("GET", "/v1/exports/invoices.csv", (r) => {
      const to = timeQuery(r.query, "to", b.clock.now() + 1);
      const from = timeQuery(r.query, "from", to - 31 * 86_400_000);
      checkRange(from, to);
      return { status: 200, body: null, text: { contentType: "text/csv; charset=utf-8", content: invoicesToCsv(s.listInvoicesBetween(from, to)) } };
    }),

    // ---- operations
    route("POST", "/v1/run", async () => ok(await b.runDue())),
    route("GET", "/v1/reports/overview", () => ok(overview(b.ctx))),
    route("GET", "/v1/reports/mrr", () => ok(mrrReport(b.ctx))),
    route("GET", "/v1/reports/aging", () => ok({ buckets: agingReport(b.ctx, b.clock.now()) })),
    route("GET", "/v1/reports/revenue", (r) => {
      const to = timeQuery(r.query, "to", b.clock.now() + 1);
      const from = timeQuery(r.query, "from", to - 31 * 86_400_000);
      return ok(revenueReport(b.ctx, from, to));
    }),

    route("GET", "/v1/catalog", () => ok(exportCatalog(b.ctx))),
    route("POST", "/v1/catalog", (r) => ok(importCatalog(b.ctx, r.body))),
    route("GET", "/v1/currencies", () => ok({ items: listCurrencies() })),
    route("GET", "/metrics", () => ({ status: 200, body: null, text: { contentType: "text/plain; version=0.0.4", content: collectMetrics(b.ctx) } })),
    route("GET", "/v1/reports/integrity", () => ok(verifyIntegrity(b.ctx))),
    route("GET", "/v1/customers/:id/statement", (r) => {
      const to = timeQuery(r.query, "to", b.clock.now() + 1);
      return ok(customerStatement(b.ctx, r.params["id"] as string, timeQuery(r.query, "from", 0), to));
    }),
    route("GET", "/v1/search/customers", (r) => ok({ items: searchCustomers(b.ctx, r.query.get("q") ?? "", parseLimit(r.query)) })),
    route("GET", "/v1/search/invoices", (r) => {
      const num = (k: string): number | undefined => {
        const raw = r.query.get(k);
        if (raw === null) return undefined;
        // A whole number of minor units; anything else is refused, never silently dropped.
        if (!/^-?\d{1,15}$/.test(raw)) throw new ValidationError(`${k} must be a whole number of minor units`);
        return Number(raw);
      };
      const f: Record<string, unknown> = {};
      for (const k of ["status", "customerId"]) if (r.query.get(k)) f[k] = r.query.get(k);
      for (const k of ["minTotal", "maxTotal"]) if (num(k) !== undefined) f[k] = num(k);
      if (r.query.get("from")) f["from"] = timeQuery(r.query, "from", 0);
      if (r.query.get("to")) f["to"] = timeQuery(r.query, "to", 0);
      if (r.query.get("overdue") === "true") f["overdueAt"] = b.clock.now();
      return ok({ items: searchInvoices(b.ctx, f, parseLimit(r.query, 100, 1000)) });
    }),

    // ---- events and webhooks
    route("GET", "/v1/events", (r) => {
      const after = r.query.get("after") === null ? 0 : reqInt({ after: Number(r.query.get("after")) }, "after", 0); // BUG-50: name the real field
      const items = s.listEvents(after, parseLimit(r.query, 100, 500), r.query.get("type"), r.query.get("customerId"));
      return ok({ items, next: items.length > 0 ? items[items.length - 1]?.seq ?? null : null });
    }),
    route("POST", "/v1/webhooks", (r) => {
      const input = parseWebhookInput(r.body);
      if (!options.allowPrivateWebhookHosts) {
        // Refuse obviously private targets up front; delivery re-checks, since DNS can change.
        const host = new URL(input.url).hostname;
        if (host === "localhost" || /^(127\.|10\.|192\.168\.)/.test(host)) throw new ValidationError("webhook endpoints must be public addresses");
      }
      const hook = { id: idFor("webhook"), url: input.url, secret: newSecret(), events: input.events, active: true, createdAt: b.clock.now() };
      b.store.tx(() => s.putWebhook(hook));
      // The secret is shown once: a replay of this creation gets it masked, and only the masked form is kept (BUG-49).
      return { ...created(hook), replayBody: { ...hook, secret: maskSecret(hook.secret) } };
    }),
    route("GET", "/v1/webhooks", () => ok({ items: s.listWebhooks().map((w) => ({ ...w, secret: maskSecret(w.secret) })) })),
    route("PATCH", "/v1/webhooks/:id", (r) => {
      const hook = s.getWebhook(r.params["id"] as string);
      if (!hook) throw new NotFoundError("webhook", r.params["id"] as string);
      const next = { ...hook, active: parseWebhookActive(r.body) };
      s.putWebhook(next);
      return ok({ ...next, secret: maskSecret(next.secret) });
    }),
    route("DELETE", "/v1/webhooks/:id", (r) => {
      if (!s.deleteWebhook(r.params["id"] as string)) throw new NotFoundError("webhook", r.params["id"] as string);
      return ok({ deleted: true });
    }),
    route("GET", "/v1/webhooks/:id/deliveries", (r) => {
      // An endpoint that does not exist is a 404, like every other route with an id (BUG-56).
      if (!s.getWebhook(r.params["id"] as string)) throw new NotFoundError("webhook", r.params["id"] as string);
      return ok({ items: s.listDeliveries(r.params["id"] as string, parseLimit(r.query)) });
    }),
    route("POST", "/v1/webhooks/dispatch", async () => ok(await dispatchDue(b.ctx, { allowPrivateHosts: options.allowPrivateWebhookHosts ?? false }))),
  ];
}
