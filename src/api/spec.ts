import { CHANGE_KINDS, SCHEDULE_CHANGE_BODY, type Schema, arr, bool, int, map, msOrIso, nullable, obj, oneOfStr, openBody, ref, str } from "./schemas.js";

/**
 * What each route takes and returns, keyed by "METHOD /pattern". Kept apart from the route table so the handlers
 * stay exactly as they are; test/api/docs.test.ts checks that every route has exactly one spec and the other way round.
 * /openapi.json and docs/api.md are generated from this.
 */

export interface ParamSpec {
  readonly schema: Schema;
  readonly description?: string;
  readonly required?: boolean;
}

export interface ResponseSpec {
  readonly status: number;
  readonly description: string;
  /** JSON body schema; absent for text responses. */
  readonly schema?: Schema;
  /** For non-JSON responses (CSV, HTML, text, Prometheus). */
  readonly contentType?: string;
}

export interface RouteSpec {
  readonly summary: string;
  readonly query?: Readonly<Record<string, ParamSpec>>;
  readonly body?: Schema;
  readonly bodyRequired?: boolean;
  readonly responses: readonly ResponseSpec[];
  /** Added in 0.2 (scheduled changes): these refuse unknown fields, repeated keys and dates that do not exist. */
  readonly strict?: boolean;
}

const page = (item: string, next: Schema = nullable(str({ description: "pass back as ?after= for the next page" }))) =>
  obj({ items: arr(ref(item)), next });
const items = (item: string) => obj({ items: arr(ref(item)) });
const limit = (max = 200, dflt = 50): ParamSpec => ({ schema: int({ minimum: 1, maximum: max, default: dflt }), description: `page size, 1 to ${max}` });
const after: ParamSpec = { schema: str(), description: "cursor: the `next` value of the previous page" };
const time = (description: string): ParamSpec => ({ schema: msOrIso(), description });
const ok = (schema: Schema, description = "OK"): ResponseSpec => ({ status: 200, description, schema });
const made = (schema: Schema, description = "Created"): ResponseSpec => ({ status: 201, description, schema });
const text = (contentType: string, description: string): ResponseSpec => ({ status: 200, description, contentType });

const customerFields = { email: str(), name: str(), country: str({ description: "two-letter code" }), region: str(), taxId: str(), business: bool(), metadata: map(str()) };
const byCurrency = map(int());
const changeResult = obj({ subscription: ref("Subscription"), invoice: nullable(ref("Invoice")) });

export const SPECS: Readonly<Record<string, RouteSpec>> = {
  // ---- customers
  "POST /v1/customers": { summary: "Create a customer", body: openBody(customerFields, ["email", "name"]), bodyRequired: true, responses: [made(ref("Customer"))] },
  "GET /v1/customers": { summary: "List customers (by id)", query: { limit: limit(), after }, responses: [ok(page("Customer"))] },
  "GET /v1/customers/:id": { summary: "Get a customer", responses: [ok(ref("Customer"))] },
  "PATCH /v1/customers/:id": { summary: "Update a customer", body: openBody(customerFields), bodyRequired: true, responses: [ok(ref("Customer"))] },
  "DELETE /v1/customers/:id": { summary: "Delete a customer with no live subscription or open invoice", responses: [ok(ref("Customer"))] },
  "GET /v1/customers/:id/subscriptions": { summary: "A customer's subscriptions", responses: [ok(items("Subscription"))] },
  "GET /v1/customers/:id/invoices": { summary: "A customer's invoices", query: { status: { schema: str(), description: "invoice status" } }, responses: [ok(items("Invoice"))] },
  "GET /v1/customers/:id/balance": {
    summary: "A customer's credit balance and its ledger",
    responses: [ok(obj({ balance: int(), currency: nullable(str()), entries: arr(ref("BalanceEntry")) }))],
  },
  "POST /v1/customers/:id/balance": { summary: "Add or remove account credit", body: openBody({ amount: int(), reason: str({ maxLength: 200 }) }, ["amount", "reason"]), bodyRequired: true, responses: [ok(ref("Customer"))] },
  "GET /v1/customers/:id/credit-notes": { summary: "A customer's credit notes", responses: [ok(items("CreditNote"))] },
  "GET /v1/customers/:id/statement": { summary: "A customer's statement of account", query: { from: time("start (default: the beginning)"), to: time("end (default: now)") }, responses: [ok(ref("Statement"))] },

  // ---- plans, coupons, tax, policies
  "POST /v1/plans": {
    summary: "Create a plan",
    body: openBody({ name: str(), currency: str(), interval: ref("Interval"), pricing: ref("Pricing"), usage: ref("UsageSpec"), trialDays: int(), metadata: map(str()) }, ["name", "currency", "interval", "pricing"]),
    bodyRequired: true,
    responses: [made(ref("Plan"))],
  },
  "GET /v1/plans": { summary: "List plans", query: { active: { schema: oneOfStr(["true", "false"]), description: "true: only active plans" } }, responses: [ok(items("Plan"))] },
  "GET /v1/plans/:id": { summary: "Get a plan", responses: [ok(ref("Plan"))] },
  "PATCH /v1/plans/:id": { summary: "Rename, archive or restore a plan (prices never change)", body: openBody({ name: str(), active: bool(), metadata: map(str()) }), bodyRequired: true, responses: [ok(ref("Plan"))] },
  "POST /v1/coupons": {
    summary: "Create a coupon",
    body: openBody(
      {
        code: str(), name: str(), kind: oneOfStr(["percent", "fixed"]), percentOff: { oneOf: [str(), { type: "number" }] }, amountOff: int(), currency: str(),
        duration: oneOfStr(["once", "repeating", "forever"]), durationInvoices: int(), maxRedemptions: int(), expiresAt: msOrIso(), appliesToPlans: arr(str()), minSubtotal: int(),
      },
      ["code", "kind", "duration"],
    ),
    bodyRequired: true,
    responses: [made(ref("Coupon"))],
  },
  "GET /v1/coupons": { summary: "List coupons", responses: [ok(items("Coupon"))] },
  "GET /v1/coupons/:id": { summary: "Get a coupon", responses: [ok(ref("Coupon"))] },
  "PATCH /v1/coupons/:id": { summary: "Deactivate a coupon (active: false)", body: openBody({ active: bool() }, ["active"]), bodyRequired: true, responses: [ok(ref("Coupon"))] },
  "POST /v1/tax-rates": {
    summary: "Create a tax rate",
    body: openBody({ name: str(), country: str(), region: str(), percent: { oneOf: [str(), { type: "number" }] }, inclusive: bool() }, ["name", "country", "percent"]),
    bodyRequired: true,
    responses: [made(ref("TaxRate"))],
  },
  "GET /v1/tax-rates": { summary: "Tax rates and the tax configuration", responses: [ok(obj({ items: arr(ref("TaxRate")), config: ref("TaxConfig") }))] },
  "PUT /v1/tax-config": { summary: "Set the tax configuration", body: openBody({ sellerCountry: str(), reverseChargeCountries: arr(str()), rounding: oneOfStr(["per_line", "per_invoice"]) }), bodyRequired: true, responses: [ok(ref("TaxConfig"))] },
  "GET /v1/dunning-policy": { summary: "The dunning policy", responses: [ok(ref("DunningPolicy"))] },
  "PUT /v1/dunning-policy": { summary: "Set the dunning policy", body: openBody({ retryDays: arr({ type: "number" }), finalAction: oneOfStr(["cancel", "mark_unpaid", "pause"]) }, ["retryDays"]), bodyRequired: true, responses: [ok(ref("DunningPolicy"))] },

  // ---- subscriptions
  "POST /v1/subscriptions": {
    summary: "Start a subscription (and invoice its first period unless it starts with a trial)",
    body: openBody({ customerId: str(), planId: str(), quantity: int(), trialDays: int(), couponCode: str(), startAt: msOrIso(), metadata: map(str()) }, ["customerId", "planId"]),
    bodyRequired: true,
    responses: [made(obj({ subscription: ref("Subscription"), invoice: nullable(ref("Invoice")), collection: nullable(ref("CollectResult")) }))],
  },
  "GET /v1/subscriptions": { summary: "List subscriptions (by id)", query: { status: { schema: str(), description: "subscription status" }, limit: limit(), after }, responses: [ok(page("Subscription"))] },
  "GET /v1/subscriptions/:id": { summary: "Get a subscription", responses: [ok(ref("Subscription"))] },
  "PATCH /v1/subscriptions/:id": {
    summary: "Change the plan or quantity now, with proration",
    body: openBody({ planId: str(), quantity: int(), prorationBehavior: oneOfStr(["create_prorations", "none", "always_invoice"]) }),
    bodyRequired: true,
    responses: [ok(changeResult)],
  },
  "POST /v1/subscriptions/:id/cancel": {
    summary: "Cancel at period end (default) or now",
    body: openBody({ atPeriodEnd: bool(), reason: str(), creditUnused: bool() }),
    responses: [ok(obj({ subscription: ref("Subscription"), invoice: nullable(ref("Invoice")), credited: int() }))],
  },
  "POST /v1/subscriptions/:id/undo-cancel": { summary: "Withdraw a cancellation at period end", responses: [ok(ref("Subscription"))] },
  "POST /v1/subscriptions/:id/pause": { summary: "Pause, optionally until a date", body: openBody({ resumesAt: msOrIso() }), responses: [ok(ref("Subscription"))] },
  "POST /v1/subscriptions/:id/resume": { summary: "Resume a paused subscription now", responses: [ok(changeResult)] },
  "GET /v1/subscriptions/:id/upcoming-invoice": { summary: "The next invoice the billing run will issue, scheduled changes included (a draft)", responses: [ok(ref("Invoice"))] },
  "GET /v1/subscriptions/:id/invoices": { summary: "A subscription's invoices", responses: [ok(items("Invoice"))] },
  "POST /v1/subscriptions/:id/usage": {
    summary: "Record metered usage (201 the first time, 200 for a repeated idempotencyKey)",
    body: openBody({ meter: str(), quantity: int(), timestamp: msOrIso(), idempotencyKey: str() }, ["meter", "quantity", "idempotencyKey"]),
    bodyRequired: true,
    responses: [made(obj({ record: ref("UsageRecord"), duplicate: bool() })), ok(obj({ record: ref("UsageRecord"), duplicate: bool() }), "Already recorded")],
  },

  // ---- scheduled changes (0.2)
  "POST /v1/subscriptions/:id/scheduled-changes": {
    summary: "Schedule a plan, quantity or coupon change, or a cancellation",
    body: SCHEDULE_CHANGE_BODY,
    bodyRequired: true,
    strict: true,
    responses: [made(ref("ScheduledChange"))],
  },
  "GET /v1/subscriptions/:id/scheduled-changes": {
    summary: "A subscription's scheduled changes, by effective date",
    strict: true,
    query: {
      status: { schema: str(), description: "comma-separated: pending, applied, skipped, canceled" },
      kind: { schema: str(), description: `comma-separated: ${CHANGE_KINDS.join(", ")} (a change matches if it does any of them)` },
      from: time("effective at or after"),
      to: time("effective before"),
      limit: limit(),
      after: { schema: str(), description: "cursor: the `next` value of the previous page (stable when changes are added)" },
    },
    responses: [ok(page("ScheduledChange"))],
  },
  "GET /v1/subscriptions/:id/scheduled-changes/:changeId": { summary: "Get one scheduled change", strict: true, responses: [ok(ref("ScheduledChange"))] },
  "POST /v1/subscriptions/:id/scheduled-changes/:changeId/cancel": { summary: "Withdraw a pending scheduled change (it is kept, as canceled)", strict: true, responses: [ok(ref("ScheduledChange"))] },

  // ---- invoices and payments
  "GET /v1/invoices": { summary: "List invoices (by id)", query: { status: { schema: str(), description: "invoice status" }, limit: limit(), after }, responses: [ok(page("Invoice"))] },
  "GET /v1/invoices/:id": { summary: "Get an invoice", responses: [ok(ref("Invoice"))] },
  "GET /v1/invoices/:id/render": {
    summary: "An invoice as plain text or HTML",
    query: { format: { schema: oneOfStr(["text", "html"]), description: "text (default) or html" } },
    responses: [text("text/plain; charset=utf-8", "Plain text (format=text)"), text("text/html; charset=utf-8", "HTML (format=html)")],
  },
  "GET /v1/invoices/:id/payments": { summary: "An invoice's payments", responses: [ok(items("Payment"))] },
  "POST /v1/invoices/:id/pay": { summary: "Charge an open invoice now", responses: [ok(ref("CollectResult"))] },
  "POST /v1/invoices/:id/mark-paid": { summary: "Record a payment made another way", body: openBody({ reference: str({ maxLength: 100 }) }, ["reference"]), bodyRequired: true, responses: [ok(ref("Invoice"))] },
  "POST /v1/invoices/:id/void": { summary: "Void an open invoice", responses: [ok(ref("Invoice"))] },
  "POST /v1/invoices/:id/uncollectible": { summary: "Write off an open invoice", responses: [ok(ref("Invoice"))] },
  "POST /v1/refunds": {
    summary: "Refund a payment to the card or to the balance",
    body: openBody({ paymentId: str(), amount: int(), reason: str(), toBalance: bool() }, ["paymentId"]),
    bodyRequired: true,
    responses: [made(obj({ refund: ref("Refund"), creditNote: ref("CreditNote"), payment: ref("Payment") }))],
  },
  "GET /v1/exports/invoices.csv": { summary: "Invoices issued in a date range, as CSV", query: { from: time("start (default: 31 days before to)"), to: time("end (default: now)") }, responses: [text("text/csv; charset=utf-8", "CSV")] },

  // ---- operations and reports
  "POST /v1/run": {
    summary: "Bill everything that is due now",
    responses: [ok(obj({ processed: int(), invoices: int(), collected: arr(ref("CollectResult")), errors: arr(obj({ subscriptionId: str(), message: str() })) }))],
  },
  "GET /v1/reports/overview": { summary: "Subscriptions by status, MRR, open invoices", responses: [ok(obj({ subscriptionsByStatus: map(int()), mrr: byCurrency, openInvoices: int(), lastEventSeq: int() }))] },
  "GET /v1/reports/mrr": {
    summary: "Monthly recurring revenue by plan",
    responses: [ok(obj({ mrr: byCurrency, arr: byCurrency, subscriptions: int(), byPlan: arr(obj({ planId: str(), name: str(), currency: str(), subscriptions: int(), mrr: int() })) }))],
  },
  "GET /v1/reports/mrr-forecast": {
    summary: "What the MRR report will say on the first of each coming month (docs/mrr-forecast.md)",
    strict: true,
    query: {
      months: { schema: int({ minimum: 1, maximum: 24, default: 12 }), description: "how many months ahead, 1 to 24" },
      currency: { schema: str({ pattern: "^[A-Za-z]{3}$" }), description: "only this currency (a supported code)" },
    },
    responses: [ok(ref("MrrForecast"))],
  },
  "GET /v1/reports/aging": { summary: "Open invoices by how overdue they are", responses: [ok(obj({ buckets: arr(obj({ label: str(), invoices: int(), amount: byCurrency })) }))] },
  "GET /v1/reports/revenue": {
    summary: "Invoiced, collected, refunded, tax and discounts in a date range",
    query: { from: time("start (default: 31 days before to)"), to: time("end (default: now)") },
    responses: [ok(obj({ from: int(), to: int(), invoiced: byCurrency, collected: byCurrency, refunded: byCurrency, tax: byCurrency, discounts: byCurrency, invoices: int() }))],
  },
  "GET /v1/reports/integrity": {
    summary: "Re-check balances, invoice arithmetic, numbering and due times",
    responses: [ok(obj({
      ok: bool(),
      checked: obj({ customers: int(), invoices: int(), subscriptions: int(), payments: int() }),
      findings: arr(obj({ severity: oneOfStr(["error", "warning"]), check: str(), subject: str(), message: str() })),
    }))],
  },
  "GET /metrics": { summary: "Prometheus metrics", responses: [text("text/plain; version=0.0.4", "Prometheus text format")] },
  "GET /v1/catalog": {
    summary: "Export plans, coupons, tax rates and policies",
    responses: [ok(obj({ version: int(), exportedAt: int(), plans: arr(ref("Plan")), coupons: arr(ref("Coupon")), taxRates: arr(ref("TaxRate")), taxConfig: ref("TaxConfig"), dunning: ref("DunningPolicy") }))],
  },
  "POST /v1/catalog": {
    summary: "Import a catalog export (existing names and codes are skipped)",
    body: openBody({ version: int(), plans: arr({ type: "object" }), coupons: arr({ type: "object" }), taxRates: arr({ type: "object" }) }, ["version", "plans"]),
    bodyRequired: true,
    responses: [ok(obj({ plans: int(), coupons: int(), taxRates: int(), skipped: arr(str()) }))],
  },
  "GET /v1/currencies": { summary: "Supported currencies", responses: [ok(items("Currency"))] },
  "GET /v1/search/customers": { summary: "Find customers by name or email", query: { q: { schema: str({ minLength: 2 }), required: true, description: "at least 2 characters" }, limit: limit(200, 50) }, responses: [ok(items("Customer"))] },
  "GET /v1/search/invoices": {
    summary: "Find invoices",
    query: {
      status: { schema: str() }, customerId: { schema: str() }, minTotal: { schema: int() }, maxTotal: { schema: int() },
      from: time("created at or after"), to: time("created before"), overdue: { schema: oneOfStr(["true"]), description: "only overdue" }, limit: limit(1000, 100),
    },
    responses: [ok(items("Invoice"))],
  },

  // ---- events and webhooks
  "GET /v1/events": {
    summary: "The event log, in order",
    query: { after: { schema: int({ minimum: 0 }), description: "sequence number to start after" }, limit: limit(500, 100), type: { schema: str() }, customerId: { schema: str() } },
    responses: [ok(obj({ items: arr(ref("Event")), next: nullable(int({ description: "pass back as ?after= for the next page" })) }))],
  },
  "POST /v1/webhooks": { summary: "Add a webhook endpoint", body: openBody({ url: str(), events: arr(str()) }, ["url"]), bodyRequired: true, responses: [made(ref("Webhook"))] },
  "GET /v1/webhooks": { summary: "List webhook endpoints (secrets masked)", responses: [ok(items("Webhook"))] },
  "PATCH /v1/webhooks/:id": { summary: "Turn a webhook endpoint on or off", body: openBody({ active: bool() }, ["active"]), bodyRequired: true, responses: [ok(ref("Webhook"))] },
  "DELETE /v1/webhooks/:id": { summary: "Delete a webhook endpoint", responses: [ok(obj({ deleted: bool() }))] },
  "GET /v1/webhooks/:id/deliveries": { summary: "Recent deliveries to an endpoint", query: { limit: limit() }, responses: [ok(items("Delivery"))] },
  "POST /v1/webhooks/dispatch": { summary: "Send due webhook deliveries now", responses: [ok(obj({ attempted: int(), delivered: int(), retrying: int(), dead: int() }))] },
};
