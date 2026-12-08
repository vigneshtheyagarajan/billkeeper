import { CHANGE_KINDS } from "../billing/change-api.js";
import { EVENT_TYPES } from "../core/events.js";

/**
 * JSON schemas (the OpenAPI 3.0 dialect: `nullable` instead of type arrays) for every request and response of the
 * HTTP API. The OpenAPI document (/openapi.json) and the route reference in docs/api.md are generated from these and
 * the route table, and test/api/contract.test.ts checks real responses against them. Response objects are closed
 * (additionalProperties: false) so an undocumented field is caught as surely as a missing one.
 */

export type Schema = { readonly [k: string]: unknown };

export const str = (extra: Schema = {}): Schema => ({ type: "string", ...extra });
export const int = (extra: Schema = {}): Schema => ({ type: "integer", ...extra });
export const bool = (): Schema => ({ type: "boolean" });
/**
 * A schema that also allows null. OpenAPI 3.0 ignores siblings of $ref, so a nullable reference is written as
 * oneOf [the reference, null] (null spelled the 3.0.3 way: nullable with enum [null]).
 */
export const nullable = (s: Schema): Schema =>
  s["$ref"] !== undefined || s["oneOf"] !== undefined ? { oneOf: [s, { type: "object", nullable: true, enum: [null] }] } : { ...s, nullable: true };
export const arr = (items: Schema, extra: Schema = {}): Schema => ({ type: "array", items, ...extra });
export const oneOfStr = (values: readonly string[]): Schema => ({ type: "string", enum: [...values] });
export const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
export const map = (values: Schema): Schema => ({ type: "object", additionalProperties: values });
/** A closed object: every listed property is required unless named in `optional`. */
export function obj(props: Record<string, Schema>, optional: readonly string[] = []): Schema {
  return { type: "object", properties: props, required: Object.keys(props).filter((k) => !optional.includes(k)), additionalProperties: false };
}
/** An open object for request bodies of the routes that existed before 0.2: their parsers ignore unknown fields. */
export function body(props: Record<string, Schema>, required: readonly string[] = []): Schema {
  return { type: "object", properties: props, ...(required.length ? { required: [...required] } : {}) };
}

const ms = (description = "UTC milliseconds since the epoch"): Schema => int({ description });
const msOrIso = (): Schema => ({ oneOf: [int({ minimum: 0 }), str({ description: "ISO-8601 with a zone, such as 2026-03-01T00:00:00Z" })] });
const money = (description = "minor units"): Schema => int({ description });
const metadata = (): Schema => map(str());

const tier = obj({ upTo: nullable(int()), unitAmount: int(), flatAmount: int() });
const pricingModels = {
  flat: obj({ model: oneOfStr(["flat"]), amount: money() }),
  per_unit: obj({ model: oneOfStr(["per_unit"]), unitAmount: money() }),
  tiered_graduated: obj({ model: oneOfStr(["tiered_graduated"]), tiers: arr(tier) }),
  tiered_volume: obj({ model: oneOfStr(["tiered_volume"]), tiers: arr(tier) }),
  package: obj({ model: oneOfStr(["package"]), packageSize: int(), packageAmount: money() }),
};

const changeKinds = CHANGE_KINDS;

/** Named schemas, published under components.schemas. */
export const COMPONENTS: Record<string, Schema> = {
  Error: obj({
    error: obj(
      {
        code: str({ description: "stable, safe to branch on: validation_failed, not_found, conflict, invalid_state, unauthorized, method_not_allowed, rate_limited, internal_error, gateway_error" }),
        message: str(),
        details: map({}),
        error: {
          ...obj({ code: str(), message: str(), details: map({}) }, ["details"]),
          description: "Deprecated: the same error, where versions before 0.2 put it. Read error.code instead.",
        },
      },
      ["details", "error"],
    ),
  }),
  Interval: obj({ unit: oneOfStr(["day", "week", "month", "year"]), count: int() }),
  Pricing: { oneOf: Object.values(pricingModels) },
  UsagePricing: { oneOf: [pricingModels.per_unit, pricingModels.tiered_graduated, pricingModels.tiered_volume, pricingModels.package] },
  UsageSpec: obj({ meter: str(), aggregation: oneOfStr(["sum", "max", "last"]), pricing: ref("UsagePricing"), includedUnits: int() }),
  Customer: obj({
    id: str(), email: str(), name: str(), currency: nullable(str()), country: nullable(str()), region: nullable(str()),
    taxId: nullable(str()), business: bool(), balance: money("credit the customer holds"), metadata: metadata(),
    createdAt: ms(), deletedAt: nullable(ms()),
  }),
  Plan: obj({
    id: str(), name: str(), currency: str(), interval: ref("Interval"), pricing: ref("Pricing"), usage: nullable(ref("UsageSpec")),
    trialDays: int(), active: bool(), metadata: metadata(), createdAt: ms(),
  }),
  Coupon: obj({
    id: str(), code: str(), name: str(), kind: oneOfStr(["percent", "fixed"]), percentPpm: nullable(int()), amountOff: nullable(money()),
    currency: nullable(str()), duration: oneOfStr(["once", "repeating", "forever"]), durationInvoices: nullable(int()),
    maxRedemptions: nullable(int()), redeemedCount: int(), expiresAt: nullable(ms()), appliesToPlans: nullable(arr(str())),
    minSubtotal: money(), active: bool(), createdAt: ms(),
  }),
  TaxRate: obj({ id: str(), name: str(), country: str(), region: nullable(str()), percentPpm: int(), inclusive: bool(), active: bool(), createdAt: ms() }),
  TaxConfig: obj({ sellerCountry: nullable(str()), reverseChargeCountries: arr(str()), rounding: oneOfStr(["per_line", "per_invoice"]) }),
  DunningPolicy: obj({ retryDelaysMs: arr(int()), finalAction: oneOfStr(["cancel", "mark_unpaid", "pause"]) }),
  Subscription: obj({
    id: str(), customerId: str(), planId: str(), quantity: int(),
    status: oneOfStr(["trialing", "active", "past_due", "unpaid", "paused", "canceled"]),
    anchor: ms(), currentPeriodStart: ms(), currentPeriodEnd: ms(), trialStart: nullable(ms()), trialEnd: nullable(ms()),
    cancelAtPeriodEnd: bool(), canceledAt: nullable(ms()), cancelReason: nullable(str()), endedAt: nullable(ms()),
    pausedAt: nullable(ms()), resumesAt: nullable(ms()), couponId: nullable(str()), billingCycles: int(), version: int(),
    metadata: metadata(), createdAt: ms(),
  }),
  InvoiceLine: obj({
    id: str(), kind: oneOfStr(["subscription", "usage", "proration_credit", "proration_charge", "adjustment"]), description: str(),
    quantity: int(), unitAmount: money(), amount: money(), discountAmount: money(), taxAmount: money(), taxable: bool(),
    discountable: bool(), planId: nullable(str()), periodStart: nullable(ms()), periodEnd: nullable(ms()),
    scheduledChangeId: str({ description: "present when the line exists because of a scheduled change" }),
  }, ["scheduledChangeId"]),
  TaxBreakdown: obj({ rateId: str(), name: str(), percentPpm: int(), inclusive: bool(), taxableAmount: money(), taxAmount: money() }),
  Invoice: obj({
    id: str(), number: nullable(str()), customerId: str(), subscriptionId: nullable(str()), currency: str(),
    status: oneOfStr(["draft", "open", "paid", "void", "uncollectible"]), lines: arr(ref("InvoiceLine")), subtotal: money(),
    discountTotal: money(), couponId: nullable(str()), taxExclusive: money(), taxInclusive: money(), taxBreakdown: arr(ref("TaxBreakdown")),
    reverseCharge: bool(), total: money(), balanceCredited: money(), creditApplied: money(), amountDue: money(), amountPaid: money(),
    periodStart: nullable(ms()), periodEnd: nullable(ms()), createdAt: ms(), finalizedAt: nullable(ms()), dueAt: nullable(ms()),
    paidAt: nullable(ms()), voidedAt: nullable(ms()), attemptCount: int(), nextAttemptAt: nullable(ms()), lastError: nullable(str()),
  }),
  Payment: obj({
    id: str(), invoiceId: str(), customerId: str(), amount: money(), currency: str(), status: oneOfStr(["succeeded", "failed", "duplicate"]),
    gatewayRef: str(), failureCode: nullable(str()), failureMessage: nullable(str()), refunded: money(), attempt: int(), createdAt: ms(),
  }),
  Refund: obj({ id: str(), paymentId: str(), invoiceId: str(), customerId: str(), amount: money(), currency: str(), reason: nullable(str()), gatewayRef: str(), createdAt: ms() }),
  CreditNote: obj({ id: str(), number: str(), invoiceId: str(), customerId: str(), amount: money(), currency: str(), kind: oneOfStr(["refund", "balance"]), reason: nullable(str()), createdAt: ms() }),
  UsageRecord: obj({ id: str(), subscriptionId: str(), meter: str(), quantity: int(), timestamp: ms(), idempotencyKey: str(), createdAt: ms() }),
  BalanceEntry: obj({ id: int(), customerId: str(), amount: money(), balanceAfter: money(), reason: str(), ref: nullable(str()), createdAt: ms() }),
  CollectResult: obj({ outcome: oneOfStr(["paid", "retry_scheduled", "gave_up", "skipped", "error"]), invoice: ref("Invoice"), message: str() }, ["message"]),
  Event: obj({ id: str(), seq: int(), type: oneOfStr(EVENT_TYPES), subject: str(), customerId: nullable(str()), data: map({}), createdAt: ms() }),
  Webhook: obj({ id: str(), url: str(), secret: str({ description: "shown in full once, when the endpoint is created; masked afterwards" }), events: arr(str()), active: bool(), createdAt: ms() }),
  Delivery: obj({
    id: str(), webhookId: str(), eventSeq: int(), status: oneOfStr(["pending", "delivered", "dead"]), attempts: int(),
    nextAttemptAt: nullable(ms()), lastStatusCode: nullable(int()), lastError: nullable(str()), createdAt: ms(), deliveredAt: nullable(ms()),
  }),
  Currency: obj({ code: str(), exponent: int(), name: str(), symbol: str() }),
  StatementLine: obj(
    {
      at: ms(), kind: oneOfStr(["invoice", "payment", "refund", "credit", "credit_used", "scheduled_change"]), reference: str(), description: str(),
      amount: money(), balanceOwed: money(), scheduledChangeId: str({ description: "on scheduled_change lines, and on invoices a scheduled change caused or shaped" }),
    },
    ["scheduledChangeId"],
  ),
  Statement: obj({ customerId: str(), currency: nullable(str()), from: ms(), to: ms(), openingOwed: money(), closingOwed: money(), creditBalance: money(), lines: arr(ref("StatementLine")) }),
  ScheduledAction: {
    oneOf: [
      obj({
        type: oneOfStr(["update"]), planId: nullable(str()), quantity: nullable(int()),
        coupon: nullable({ oneOf: [obj({ type: oneOfStr(["set"]), couponId: str() }), obj({ type: oneOfStr(["remove"]) })] }),
        prorationBehavior: oneOfStr(["create_prorations", "none", "always_invoice"]),
      }),
      obj({ type: oneOfStr(["cancel"]), reason: nullable(str()), creditUnused: bool() }),
    ],
  },
  ScheduledChange: obj({
    id: str(), subscriptionId: str(), effectiveAt: ms(), action: ref("ScheduledAction"),
    alignedToRenewal: bool(),
    status: oneOfStr(["pending", "applied", "skipped", "canceled"]), note: nullable(str()), createdAt: ms(), settledAt: nullable(ms()),
    kinds: { ...arr(oneOfStr(changeKinds)), description: "what the change does, for filtering: plan, quantity, coupon, cancel" },
    landsOnRenewal: { ...nullable(bool()), description: "pending changes only: true if effectiveAt is exactly the current period end (nothing is prorated)" },
  }),
  MrrForecast: obj({
    asOf: ms("the instant the forecast starts from"),
    months: int({ minimum: 1, maximum: 24 }),
    currencies: arr(obj({
      currency: str(),
      opening: money("the MRR now (what GET /v1/reports/mrr says)"),
      subscriptions: int({ description: "subscriptions counted now" }),
      months: arr(obj({
        month: str({ description: "YYYY-MM: the row is as of 00:00 UTC on the first of this month" }),
        at: ms("that instant; what the billing run does at exactly this instant is included"),
        opening: money(),
        new: money("never negative"),
        expansion: money("never negative"),
        contraction: money("never positive"),
        churn: money("never positive"),
        closing: money("opening + new + expansion + contraction + churn"),
        atRisk: money("the part of closing from past-due subscriptions"),
        subscriptions: int({ description: "subscriptions counted in closing" }),
      })),
    })),
  }),
};

export { CHANGE_KINDS };

/** Request body of POST /v1/subscriptions/:id/scheduled-changes. Closed: unknown fields are refused. */
export const SCHEDULE_CHANGE_BODY: Schema = {
  type: "object",
  additionalProperties: false,
  properties: {
    effectiveAt: { ...msOrIso(), description: "when it takes effect; give this or atPeriodEnd" },
    atPeriodEnd: { ...bool(), description: "at the end of the current period (the renewal)" },
    planId: str({ maxLength: 60 }),
    quantity: int({ minimum: 1, maximum: 1_000_000 }),
    couponCode: str({ maxLength: 40 }),
    removeCoupon: bool(),
    prorationBehavior: oneOfStr(["create_prorations", "none", "always_invoice"]),
    cancel: bool(),
    reason: str({ maxLength: 200 }),
    creditUnused: bool(),
  },
};

export { body as openBody, msOrIso };
