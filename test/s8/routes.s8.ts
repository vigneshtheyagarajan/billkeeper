/**
 * Slice 8: every route of src/api/routes.ts, with what it takes to call it successfully.
 *
 * `prepare` makes a fresh target for each call (a new customer, subscription, open invoice, ...), so the cases of one
 * route never disturb each other. `body` says what the route does with a request body:
 *   - "none":     a GET; the server never reads a body;
 *   - "required": the body must be a JSON object;
 *   - "optional": no body means defaults; a body must be a JSON object;
 *   - "ignored":  the handler never looks at the body.
 * `unknownField` says whether a valid body with one extra, unknown field is refused (400) or accepted. Since the BUG-48
 * fix (slice 9, D57) every route that reads a body refuses it; before, only the two PATCH routes did.
 */
import type { Coupon } from "../../src/core/discounts.js";
import type { Invoice } from "../../src/core/invoice.js";
import type { Payment } from "../../src/core/payments.js";
import type { Plan } from "../../src/core/plans.js";
import type { Subscription } from "../../src/core/subscription.js";
import type { Customer } from "../../src/core/customer.js";
import type { FakeGateway } from "../../src/gateway/fake.js";
import type { PaymentGateway } from "../../src/gateway/gateway.js";
import { HOUR, type TestBilling, webhookFixture } from "../helpers/index.js";

export type BodyRole = "none" | "required" | "optional" | "ignored";

export interface Call {
  readonly path: string;
  readonly body?: unknown;
}

export interface RouteCase {
  readonly method: string;
  readonly pattern: string;
  /** Status of a successful call with the prepared body. */
  readonly ok: number;
  readonly body: BodyRole;
  readonly unknownField: "refused" | "accepted" | "n/a";
  readonly prepare: (w: World) => Promise<Call> | Call;
  /** Content type of a successful answer, when it is not JSON. */
  readonly contentType?: string;
}

let seq = 0;
const next = (): number => (seq += 1);

/** Factories for fresh objects, all made through the engine. */
export class World {
  constructor(readonly t: TestBilling<PaymentGateway>) {}

  /** The FakeGateway, also when it is wrapped (DelayedGateway, ControlledGateway). */
  get fake(): FakeGateway {
    const g = this.t.gateway as unknown as { inner?: FakeGateway; fake?: FakeGateway };
    return g.inner ?? g.fake ?? (this.t.gateway as unknown as FakeGateway);
  }

  customer(): Customer {
    return this.t.customer();
  }
  plan(extra: Record<string, unknown> = {}): Plan {
    return this.t.plan(extra);
  }
  coupon(): Coupon {
    return this.t.billing.createCoupon({ code: `C${next()}X`, kind: "percent", percentOff: "10", duration: "once" });
  }
  async active(plan: Record<string, unknown> = {}): Promise<{ customer: Customer; subscription: Subscription; invoice: Invoice }> {
    const s = await this.t.subscribe({ plan });
    return { customer: s.customer, subscription: s.subscription, invoice: s.invoice as Invoice };
  }
  async metered(): Promise<Subscription> {
    return (await this.active({ usage: { meter: "api_calls", pricing: { model: "per_unit", unitAmount: 1 } } })).subscription;
  }
  async open(): Promise<Invoice> {
    const c = this.t.customer();
    this.fake.decline(c.id, "insufficient_funds");
    const s = await this.t.subscribe({ customer: c });
    this.fake.accept(c.id);
    return this.t.store.requireInvoice((s.invoice as Invoice).id);
  }
  async payment(): Promise<Payment> {
    const { invoice } = await this.active();
    return this.t.store.listPaymentsForInvoice(invoice.id)[0] as Payment;
  }
  webhook(): string {
    const id = `whk_route${String(next()).padStart(10, "0")}`;
    // A private address: a dispatch (POST /v1/webhooks/dispatch uses the real fetch) never contacts it.
    this.t.store.putWebhook(webhookFixture({ id, url: "https://[fd00::1]/in" }));
    return id;
  }
}

const r = (method: string, pattern: string, ok: number, body: BodyRole, unknownField: RouteCase["unknownField"], prepare: RouteCase["prepare"], contentType?: string): RouteCase =>
  ({ method, pattern, ok, body, unknownField, prepare, ...(contentType ? { contentType } : {}) });

const planBody = () => ({ name: `Plan ${next()}`, currency: "USD", interval: { unit: "month" }, pricing: { model: "flat", amount: 1000 } });

export const ROUTES: RouteCase[] = [
  // customers
  r("POST", "/v1/customers", 201, "required", "refused", () => ({ path: "/v1/customers", body: { email: `route-${next()}@example.test`, name: "Route" } })),
  r("GET", "/v1/customers", 200, "none", "n/a", () => ({ path: "/v1/customers" })),
  r("GET", "/v1/customers/:id", 200, "none", "n/a", (w) => ({ path: `/v1/customers/${w.customer().id}` })),
  r("PATCH", "/v1/customers/:id", 200, "required", "refused", (w) => ({ path: `/v1/customers/${w.customer().id}`, body: { name: "Renamed" } })),
  r("DELETE", "/v1/customers/:id", 200, "ignored", "n/a", (w) => ({ path: `/v1/customers/${w.customer().id}` })),
  r("GET", "/v1/customers/:id/subscriptions", 200, "none", "n/a", (w) => ({ path: `/v1/customers/${w.customer().id}/subscriptions` })),
  r("GET", "/v1/customers/:id/invoices", 200, "none", "n/a", (w) => ({ path: `/v1/customers/${w.customer().id}/invoices` })),
  r("GET", "/v1/customers/:id/balance", 200, "none", "n/a", (w) => ({ path: `/v1/customers/${w.customer().id}/balance` })),
  r("POST", "/v1/customers/:id/balance", 200, "required", "refused", async (w) => ({ path: `/v1/customers/${(await w.active()).customer.id}/balance`, body: { amount: 500, reason: "goodwill" } })),
  r("GET", "/v1/customers/:id/credit-notes", 200, "none", "n/a", (w) => ({ path: `/v1/customers/${w.customer().id}/credit-notes` })),
  r("GET", "/v1/customers/:id/statement", 200, "none", "n/a", (w) => ({ path: `/v1/customers/${w.customer().id}/statement` })),
  // plans, coupons, tax, policies
  r("POST", "/v1/plans", 201, "required", "refused", () => ({ path: "/v1/plans", body: planBody() })),
  r("GET", "/v1/plans", 200, "none", "n/a", () => ({ path: "/v1/plans" })),
  r("GET", "/v1/plans/:id", 200, "none", "n/a", (w) => ({ path: `/v1/plans/${w.plan().id}` })),
  r("PATCH", "/v1/plans/:id", 200, "required", "refused", (w) => ({ path: `/v1/plans/${w.plan().id}`, body: { name: "Renamed" } })),
  r("POST", "/v1/coupons", 201, "required", "refused", () => ({ path: "/v1/coupons", body: { code: `NEW${next()}`, kind: "percent", percentOff: "5", duration: "once" } })),
  r("GET", "/v1/coupons", 200, "none", "n/a", () => ({ path: "/v1/coupons" })),
  r("GET", "/v1/coupons/:id", 200, "none", "n/a", (w) => ({ path: `/v1/coupons/${w.coupon().id}` })),
  r("PATCH", "/v1/coupons/:id", 200, "required", "refused", (w) => ({ path: `/v1/coupons/${w.coupon().id}`, body: { active: false } })),
  r("POST", "/v1/tax-rates", 201, "required", "refused", () => ({ path: "/v1/tax-rates", body: { name: "VAT", country: "DE", percent: "19" } })),
  r("GET", "/v1/tax-rates", 200, "none", "n/a", () => ({ path: "/v1/tax-rates" })),
  r("PUT", "/v1/tax-config", 200, "required", "refused", () => ({ path: "/v1/tax-config", body: { sellerCountry: "DE", rounding: "per_line" } })),
  r("GET", "/v1/dunning-policy", 200, "none", "n/a", () => ({ path: "/v1/dunning-policy" })),
  r("PUT", "/v1/dunning-policy", 200, "required", "refused", () => ({ path: "/v1/dunning-policy", body: { retryDays: [1, 2], finalAction: "cancel" } })),
  // subscriptions
  r("POST", "/v1/subscriptions", 201, "required", "refused", (w) => ({ path: "/v1/subscriptions", body: { customerId: w.customer().id, planId: w.plan().id } })),
  r("GET", "/v1/subscriptions", 200, "none", "n/a", () => ({ path: "/v1/subscriptions" })),
  r("GET", "/v1/subscriptions/:id", 200, "none", "n/a", async (w) => ({ path: `/v1/subscriptions/${(await w.active()).subscription.id}` })),
  r("PATCH", "/v1/subscriptions/:id", 200, "required", "refused", async (w) => ({ path: `/v1/subscriptions/${(await w.active()).subscription.id}`, body: { quantity: 2 } })),
  r("POST", "/v1/subscriptions/:id/cancel", 200, "optional", "refused", async (w) => ({ path: `/v1/subscriptions/${(await w.active()).subscription.id}/cancel`, body: { atPeriodEnd: true } })),
  r("POST", "/v1/subscriptions/:id/undo-cancel", 200, "ignored", "n/a", async (w) => {
    const { subscription } = await w.active();
    w.t.billing.cancelSubscription(subscription.id, { atPeriodEnd: true });
    return { path: `/v1/subscriptions/${subscription.id}/undo-cancel` };
  }),
  r("POST", "/v1/subscriptions/:id/pause", 200, "optional", "refused", async (w) => ({ path: `/v1/subscriptions/${(await w.active()).subscription.id}/pause`, body: {} })),
  r("POST", "/v1/subscriptions/:id/resume", 200, "ignored", "n/a", async (w) => {
    const { subscription } = await w.active();
    w.t.billing.pauseSubscription(subscription.id, {});
    w.t.advance(HOUR); // D26: a resume in the pause's own millisecond collides with the invoiced period
    return { path: `/v1/subscriptions/${subscription.id}/resume` };
  }),
  r("GET", "/v1/subscriptions/:id/upcoming-invoice", 200, "none", "n/a", async (w) => ({ path: `/v1/subscriptions/${(await w.active()).subscription.id}/upcoming-invoice` })),
  r("GET", "/v1/subscriptions/:id/invoices", 200, "none", "n/a", async (w) => ({ path: `/v1/subscriptions/${(await w.active()).subscription.id}/invoices` })),
  r("GET", "/v1/subscriptions/:id/scheduled-changes", 200, "none", "refused", async (w) => ({ path: `/v1/subscriptions/${(await w.active()).subscription.id}/scheduled-changes` })),
  r("GET", "/v1/subscriptions/:id/scheduled-changes/:changeId", 200, "none", "n/a", async (w) => {
    const { subscription } = await w.active();
    const change = w.t.billing.scheduleChange(subscription.id, { effectiveAt: w.t.now() + 10 * 24 * HOUR, quantity: 2 });
    return { path: `/v1/subscriptions/${subscription.id}/scheduled-changes/${change.id}` };
  }),
  r("POST", "/v1/subscriptions/:id/scheduled-changes", 201, "required", "refused", async (w) => ({ path: `/v1/subscriptions/${(await w.active()).subscription.id}/scheduled-changes`, body: { effectiveAt: w.t.now() + 10 * 24 * HOUR, quantity: 2 } })),
  r("POST", "/v1/subscriptions/:id/scheduled-changes/:changeId/cancel", 200, "optional", "refused", async (w) => {
    const { subscription } = await w.active();
    const change = w.t.billing.scheduleChange(subscription.id, { effectiveAt: w.t.now() + 10 * 24 * HOUR, quantity: 2 });
    return { path: `/v1/subscriptions/${subscription.id}/scheduled-changes/${change.id}/cancel`, body: {} };
  }),
  r("POST", "/v1/subscriptions/:id/usage", 201, "required", "refused", async (w) => ({ path: `/v1/subscriptions/${(await w.metered()).id}/usage`, body: { meter: "api_calls", quantity: 5, idempotencyKey: `u-${next()}` } })),
  // invoices and payments
  r("GET", "/v1/invoices", 200, "none", "n/a", () => ({ path: "/v1/invoices" })),
  r("GET", "/v1/invoices/:id", 200, "none", "n/a", async (w) => ({ path: `/v1/invoices/${(await w.open()).id}` })),
  r("GET", "/v1/invoices/:id/render", 200, "none", "n/a", async (w) => ({ path: `/v1/invoices/${(await w.open()).id}/render` }), "text/plain; charset=utf-8"),
  r("GET", "/v1/invoices/:id/payments", 200, "none", "n/a", async (w) => ({ path: `/v1/invoices/${(await w.open()).id}/payments` })),
  r("POST", "/v1/invoices/:id/pay", 200, "ignored", "n/a", async (w) => ({ path: `/v1/invoices/${(await w.open()).id}/pay` })),
  r("POST", "/v1/invoices/:id/mark-paid", 200, "required", "refused", async (w) => ({ path: `/v1/invoices/${(await w.open()).id}/mark-paid`, body: { reference: "wire-1" } })),
  r("POST", "/v1/invoices/:id/void", 200, "ignored", "n/a", async (w) => ({ path: `/v1/invoices/${(await w.open()).id}/void` })),
  r("POST", "/v1/invoices/:id/uncollectible", 200, "ignored", "n/a", async (w) => ({ path: `/v1/invoices/${(await w.open()).id}/uncollectible` })),
  r("POST", "/v1/refunds", 201, "required", "refused", async (w) => ({ path: "/v1/refunds", body: { paymentId: (await w.payment()).id, amount: 100 } })),
  r("GET", "/v1/exports/invoices.csv", 200, "none", "n/a", () => ({ path: "/v1/exports/invoices.csv" }), "text/csv; charset=utf-8"),
  // operations
  r("POST", "/v1/run", 200, "ignored", "n/a", () => ({ path: "/v1/run" })),
  r("GET", "/v1/reports/overview", 200, "none", "n/a", () => ({ path: "/v1/reports/overview" })),
  r("GET", "/v1/reports/mrr", 200, "none", "n/a", () => ({ path: "/v1/reports/mrr" })),
  r("GET", "/v1/reports/mrr-forecast", 200, "none", "refused", () => ({ path: "/v1/reports/mrr-forecast" })),
  r("GET", "/v1/reports/aging", 200, "none", "n/a", () => ({ path: "/v1/reports/aging" })),
  r("GET", "/v1/reports/revenue", 200, "none", "n/a", () => ({ path: "/v1/reports/revenue" })),
  r("GET", "/v1/catalog", 200, "none", "n/a", () => ({ path: "/v1/catalog" })),
  r("POST", "/v1/catalog", 200, "required", "refused", () => ({ path: "/v1/catalog", body: { version: 1, plans: [planBody()] } })),
  r("GET", "/v1/currencies", 200, "none", "n/a", () => ({ path: "/v1/currencies" })),
  r("GET", "/metrics", 200, "none", "n/a", () => ({ path: "/metrics" }), "text/plain; version=0.0.4"),
  r("GET", "/v1/reports/integrity", 200, "none", "n/a", () => ({ path: "/v1/reports/integrity" })),
  r("GET", "/v1/search/customers", 200, "none", "n/a", () => ({ path: "/v1/search/customers?q=customer" })),
  r("GET", "/v1/search/invoices", 200, "none", "n/a", () => ({ path: "/v1/search/invoices" })),
  // events and webhooks
  r("GET", "/v1/events", 200, "none", "n/a", () => ({ path: "/v1/events" })),
  r("POST", "/v1/webhooks", 201, "required", "refused", () => ({ path: "/v1/webhooks", body: { url: "https://172.16.0.1/new" } })), // private: accepted, never contacted (D33)
  r("GET", "/v1/webhooks", 200, "none", "n/a", () => ({ path: "/v1/webhooks" })),
  r("PATCH", "/v1/webhooks/:id", 200, "required", "refused", (w) => ({ path: `/v1/webhooks/${w.webhook()}`, body: { active: false } })),
  r("DELETE", "/v1/webhooks/:id", 200, "ignored", "n/a", (w) => ({ path: `/v1/webhooks/${w.webhook()}` })),
  r("GET", "/v1/webhooks/:id/deliveries", 200, "none", "n/a", (w) => ({ path: `/v1/webhooks/${w.webhook()}/deliveries` })),
  r("POST", "/v1/webhooks/dispatch", 200, "ignored", "n/a", () => ({ path: "/v1/webhooks/dispatch" })),
];

/** "METHOD /pattern" for every route of the catalogue. */
export const routeKey = (rc: { method: string; pattern: string }): string => `${rc.method} ${rc.pattern}`;

/** A method the route does not answer on the same path: GET for writes, DELETE for reads (no path has every method). */
export function wrongMethod(rc: RouteCase): string {
  const used = new Set(ROUTES.filter((x) => x.pattern === rc.pattern).map((x) => x.method));
  return ["PUT", "DELETE", "PATCH", "POST", "GET"].find((m) => !used.has(m)) as string;
}
