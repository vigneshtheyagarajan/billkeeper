/**
 * Plain-data builders for core tests: no database, no clock. Values go through the real validators where one exists,
 * so a fixture can never describe something the engine itself would refuse.
 */
import type { Coupon } from "../../src/core/discounts.js";
import type { TaxConfig, TaxContext, TaxRate } from "../../src/core/tax.js";
import type { UsageRecord } from "../../src/core/usage.js";
import type { Customer } from "../../src/core/customer.js";
import type { Payment } from "../../src/core/payments.js";
import type { Delivery, Webhook } from "../../src/core/webhooks.js";
import type { BuildArgs, Invoice, LineInput } from "../../src/core/invoice.js";
import { buildInvoice } from "../../src/core/invoice.js";
import { type Subscription, type SubscriptionStatus, startSubscription } from "../../src/core/subscription.js";
import type { Pricing, Plan, Tier, UsagePricing, UsageSpec } from "../../src/core/plans.js";
import { validatePricing } from "../../src/core/plans.js";
import { type Interval, validateInterval } from "../../src/core/time.js";

export const MS = 1;
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/**
 * A UTC instant from an ISO string that must carry an explicit zone, e.g. "2026-01-31T10:00:00Z".
 * Throws on anything Date.parse would read as local time or would roll over (Feb 30).
 */
export function utc(iso: string): number {
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(iso)) throw new Error(`utc() needs an explicit zone: ${iso}`);
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) throw new Error(`not a valid time: ${iso}`);
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (m && iso.endsWith("Z")) {
    const d = new Date(t);
    if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() + 1 !== Number(m[2]) || d.getUTCDate() !== Number(m[3])) {
      throw new Error(`${iso} is not a real calendar date`);
    }
  }
  return t;
}

/** A UTC instant from calendar parts with a 1-based month (so tests read like dates: ymd(2026, 2, 28)). */
export function ymd(year: number, month1: number, day: number, hour = 0, minute = 0, second = 0, ms = 0): number {
  const t = Date.UTC(year, month1 - 1, day, hour, minute, second, ms);
  const d = new Date(t);
  if (d.getUTCMonth() !== month1 - 1 || d.getUTCDate() !== day) throw new Error(`${year}-${month1}-${day} is not a real calendar date`);
  return t;
}

/** ISO string of an instant (UTC); handy in assertion messages. */
export function isoOf(t: number): string {
  return new Date(t).toISOString();
}

export const MONTHLY: Interval = { unit: "month", count: 1 };
export const YEARLY: Interval = { unit: "year", count: 1 };
export const WEEKLY: Interval = { unit: "week", count: 1 };
export const DAILY: Interval = { unit: "day", count: 1 };

export function interval(unit: Interval["unit"], count = 1): Interval {
  return validateInterval({ unit, count });
}

export function tier(upTo: number | null, unitAmount: number, flatAmount = 0): Tier {
  return { upTo, unitAmount, flatAmount };
}

export const flat = (amount: number): Pricing => validatePricing({ model: "flat", amount });
export const perUnit = (unitAmount: number): UsagePricing => validatePricing({ model: "per_unit", unitAmount }) as UsagePricing;
export const graduated = (...tiers: Tier[]): UsagePricing => validatePricing({ model: "tiered_graduated", tiers }) as UsagePricing;
export const volume = (...tiers: Tier[]): UsagePricing => validatePricing({ model: "tiered_volume", tiers }) as UsagePricing;
export const pkg = (packageSize: number, packageAmount: number): UsagePricing =>
  validatePricing({ model: "package", packageSize, packageAmount }) as UsagePricing;

export function usageSpec(overrides: Partial<UsageSpec> = {}): UsageSpec {
  return { meter: "api_calls", aggregation: "sum", pricing: perUnit(1), includedUnits: 0, ...overrides };
}

let planSeq = 0;

/** A Plan value as the store would hold it. Defaults: "Basic", USD, monthly, flat 10.00, no usage, no trial. */
export function planFixture(overrides: Partial<Plan> = {}): Plan {
  planSeq += 1;
  const p: Plan = {
    id: `plan_fixture${String(planSeq).padStart(8, "0")}`,
    name: "Basic",
    currency: "USD",
    interval: MONTHLY,
    pricing: flat(1000),
    usage: null,
    trialDays: 0,
    active: true,
    metadata: {},
    createdAt: utc("2026-01-01T00:00:00Z"),
    ...overrides,
  };
  validateInterval(p.interval);
  validatePricing(p.pricing);
  return p;
}

// ---------------------------------------------------------------- coupons, tax, usage (slice 2)


let fixtureSeq = 0;
const nextId = (prefix: string): string => {
  fixtureSeq += 1;
  return `${prefix}_fixture${String(fixtureSeq).padStart(8, "0")}`;
};

/** A stored Coupon value. Defaults: 20% off, once, active, no limits. */
export function couponFixture(overrides: Partial<Coupon> = {}): Coupon {
  return {
    id: nextId("cpn"),
    code: "SAVE20",
    name: "Save 20%",
    kind: "percent",
    percentPpm: 200_000,
    amountOff: null,
    currency: null,
    duration: "once",
    durationInvoices: null,
    maxRedemptions: null,
    redeemedCount: 0,
    expiresAt: null,
    appliesToPlans: null,
    minSubtotal: 0,
    active: true,
    createdAt: utc("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

/** A fixed-amount coupon: `amountOff` minor units in `currency` (USD by default). */
export function fixedCoupon(amountOff: number, overrides: Partial<Coupon> = {}): Coupon {
  return couponFixture({ kind: "fixed", percentPpm: null, amountOff, currency: "USD", code: "TENOFF", name: "Ten off", ...overrides });
}

/** A stored TaxRate value. Defaults: "VAT" 19% exclusive in DE, whole country, active. */
export function taxRate(overrides: Partial<TaxRate> = {}): TaxRate {
  return { id: nextId("tax"), name: "VAT", country: "DE", region: null, percentPpm: 190_000, inclusive: false, active: true, createdAt: 0, ...overrides };
}

export function taxContext(overrides: Partial<TaxContext> = {}): TaxContext {
  return { country: "DE", region: null, business: false, taxId: null, ...overrides };
}

export function taxConfig(overrides: Partial<TaxConfig> = {}): TaxConfig {
  return { sellerCountry: null, reverseChargeCountries: [], rounding: "per_invoice", ...overrides };
}

/** A stored UsageRecord. `timestamp` defaults to `createdAt`. */
export function usageRecord(overrides: Partial<UsageRecord> = {}): UsageRecord {
  const createdAt = overrides.createdAt ?? utc("2026-01-15T00:00:00Z");
  return {
    id: nextId("use"),
    subscriptionId: "sub_fixture",
    meter: "api_calls",
    quantity: 1,
    timestamp: createdAt,
    idempotencyKey: nextId("key"),
    createdAt,
    ...overrides,
  };
}

// ---------------------------------------------------------------- invoices and subscriptions (slice 2b)

/** One invoice line as callers pass it to buildInvoice (an id included). Defaults: a 10.00 subscription line. */
export function lineFixture(overrides: Partial<LineInput & { id: string }> = {}): LineInput & { id: string } {
  return { id: nextId("li"), kind: "subscription", description: "Basic x 1", quantity: 1, unitAmount: 1000, amount: 1000, ...overrides };
}

/** Arguments for buildInvoice with no coupon, no tax and no credit, issued at 2026-03-01, due 14 days later. */
export function buildArgs(overrides: Partial<BuildArgs> = {}): BuildArgs {
  return {
    id: nextId("inv"),
    customerId: "cus_fixture",
    subscriptionId: "sub_fixture",
    currency: "USD",
    lines: [lineFixture()],
    coupon: null,
    taxRates: [],
    reverseCharge: false,
    taxRounding: "per_invoice",
    periodStart: null,
    periodEnd: null,
    now: utc("2026-03-01T00:00:00Z"),
    dueInMs: 14 * DAY,
    creditAvailable: 0,
    ...overrides,
  };
}

/** A built (open, unpaid) invoice for `amount`, with optional overrides applied after building. */
export function invoiceFixture(amount = 1000, overrides: Partial<Invoice> = {}): Invoice {
  return { ...buildInvoice(buildArgs({ lines: [lineFixture({ amount, unitAmount: amount })] })), ...overrides };
}

/**
 * A subscription value in the given status. It starts as a real `startSubscription` result (monthly plan, started
 * 2026-01-15 09:30 UTC, trialing when `status` is "trialing"), then the status and any overrides are applied.
 */
export function subscriptionIn(status: SubscriptionStatus, overrides: Partial<Subscription> = {}): Subscription {
  const plan = planFixture({ trialDays: status === "trialing" ? 14 : 0 });
  const { subscription } = startSubscription({ id: nextId("sub"), customerId: "cus_fixture", plan, quantity: 1, now: utc("2026-01-15T09:30:00Z") });
  const extra: Partial<Subscription> =
    status === "paused" ? { pausedAt: subscription.createdAt + DAY } :
    status === "canceled" ? { canceledAt: subscription.createdAt + DAY, endedAt: subscription.createdAt + DAY } : {};
  return { ...subscription, ...extra, status, ...overrides };
}

// ---------------------------------------------------------------- stored entities (slice 3)

/** A stored Customer. Defaults: a EUR customer in Germany with no credit. */
export function customerFixture(overrides: Partial<Customer> = {}): Customer {
  const id = overrides.id ?? nextId("cus");
  return {
    id, email: `${id}@example.test`, name: "Anna Example", currency: "EUR", country: "DE", region: null, taxId: null, business: false,
    balance: 0, metadata: {}, createdAt: utc("2026-01-01T00:00:00Z"), deletedAt: null, ...overrides,
  };
}

/** A succeeded payment of 10.00 on `invoiceId`. */
export function paymentFixture(invoiceId: string, customerId: string, overrides: Partial<Payment> = {}): Payment {
  return {
    id: nextId("pay"), invoiceId, customerId, amount: 1000, currency: "USD", status: "succeeded", gatewayRef: "ch_fake_000001",
    failureCode: null, failureMessage: null, refunded: 0, attempt: 1, createdAt: utc("2026-03-01T00:00:00Z"), ...overrides,
  };
}

export function webhookFixture(overrides: Partial<Webhook> = {}): Webhook {
  return { id: nextId("whk"), url: "https://example.com/hooks", secret: "whsec_fixture_secret", events: ["*"], active: true, createdAt: 0, ...overrides };
}

export function deliveryFixture(webhookId: string, eventSeq: number, overrides: Partial<Delivery> = {}): Delivery {
  return {
    id: nextId("dlv"), webhookId, eventSeq, status: "pending", attempts: 0, nextAttemptAt: 0, lastStatusCode: null, lastError: null,
    createdAt: 0, deliveredAt: null, ...overrides,
  };
}
