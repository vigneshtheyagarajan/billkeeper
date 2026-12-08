import { ValidationError } from "../util/errors.js";
import { type Money, divRound, formatAmount, money, zero } from "./money.js";
import type { Interval } from "./time.js";
import type { Pricing, Tier, UsagePricing, UsageSpec } from "./plans.js";

/** One explained step of a price calculation: what was charged and why. Shown on invoices. */
export interface PriceStep {
  readonly description: string;
  readonly quantity: number;
  readonly unitAmount: number;
  readonly flatAmount: number;
  readonly amount: number;
}

export interface Priced {
  readonly amount: Money;
  readonly steps: readonly PriceStep[];
}

function checkQuantity(q: number): void {
  if (!Number.isSafeInteger(q) || q < 0) throw new ValidationError("a quantity must be a non-negative whole number", { quantity: q });
}

function rangeLabel(from: number, upTo: number | null): string {
  return upTo === null ? `${from + 1}+` : `${from + 1}-${upTo}`;
}

function graduated(tiers: readonly Tier[], quantity: number, currency: string): Priced {
  const steps: PriceStep[] = [];
  let from = 0;
  let total = 0;
  for (const t of tiers) {
    if (quantity <= from) break;
    const top = t.upTo === null ? quantity : Math.min(quantity, t.upTo);
    const units = top - from;
    if (units > 0) {
      const amount = units * t.unitAmount + t.flatAmount;
      total += amount;
      steps.push({ description: `Units ${rangeLabel(from, t.upTo)}`, quantity: units, unitAmount: t.unitAmount, flatAmount: t.flatAmount, amount });
    }
    if (t.upTo === null) break;
    from = t.upTo;
  }
  return { amount: money(total, currency), steps };
}

function volume(tiers: readonly Tier[], quantity: number, currency: string): Priced {
  let from = 0;
  let chosen: Tier = tiers[tiers.length - 1] as Tier;
  for (const t of tiers) {
    if (t.upTo === null || quantity <= t.upTo) {
      chosen = t;
      break;
    }
    from = t.upTo;
  }
  const amount = quantity * chosen.unitAmount + (quantity > 0 ? chosen.flatAmount : 0);
  const steps: PriceStep[] = quantity === 0 ? [] : [
    { description: `All ${quantity} units at the ${rangeLabel(from, chosen.upTo)} rate`, quantity, unitAmount: chosen.unitAmount, flatAmount: chosen.flatAmount, amount },
  ];
  return { amount: money(amount, currency), steps };
}

/**
 * The most one period of one subscription may cost (plan price x quantity), and the most the usage of one period may
 * cost: 10^15 minor units (10 trillion in a two-decimal currency). An invoice adds at most a proration credit, the
 * usage and tax to it, so every sum on it stays far below 2^53, where whole numbers stop being exact.
 */
export const MAX_PERIOD_CHARGE = 1_000_000_000_000_000;

/**
 * The price of one period, checked against MAX_PERIOD_CHARGE. Throws ValidationError with a message naming `what`
 * (for example "after this change, one period") when it is over, including when it is too large to compute at all.
 */
export function checkPeriodCharge(pricing: Pricing, quantity: number, currency: string, what = "one period"): number {
  let amount: number;
  try {
    amount = chargeFor(pricing, quantity, currency).amount.amount;
  } catch (e) {
    if (!(e instanceof ValidationError)) throw e;
    amount = Infinity;
  }
  if (amount > MAX_PERIOD_CHARGE) {
    throw new ValidationError(`${what} would cost more than ${MAX_PERIOD_CHARGE} minor units, the most one period may cost`, { limit: MAX_PERIOD_CHARGE, quantity });
  }
  return amount;
}

/** The charge for `quantity` units under `pricing`. Quantity is the number of seats (or units, for usage prices). */
export function chargeFor(pricing: Pricing, quantity: number, currency: string): Priced {
  checkQuantity(quantity);
  switch (pricing.model) {
    case "flat":
      return {
        amount: money(pricing.amount, currency),
        steps: [{ description: "Flat fee", quantity: 1, unitAmount: pricing.amount, flatAmount: 0, amount: pricing.amount }],
      };
    case "per_unit": {
      const amount = quantity * pricing.unitAmount;
      return {
        amount: money(amount, currency),
        steps: quantity === 0 ? [] : [{ description: `${quantity} x ${formatAmount(pricing.unitAmount, currency)}`, quantity, unitAmount: pricing.unitAmount, flatAmount: 0, amount }],
      };
    }
    case "tiered_graduated":
      return graduated(pricing.tiers, quantity, currency);
    case "tiered_volume":
      return volume(pricing.tiers, quantity, currency);
    case "package": {
      const packages = Math.ceil(quantity / pricing.packageSize);
      const amount = packages * pricing.packageAmount;
      return {
        amount: money(amount, currency),
        steps: packages === 0 ? [] : [{ description: `${packages} package${packages === 1 ? "" : "s"} of ${pricing.packageSize}`, quantity: packages, unitAmount: pricing.packageAmount, flatAmount: 0, amount }],
      };
    }
  }
}

/**
 * The usage of one period, checked against MAX_PERIOD_CHARGE like the recurring price: usage recorded past it could
 * never be invoiced, and the renewal that bills it would fail at every billing run.
 */
export function checkUsageCharge(spec: UsageSpec, usedQuantity: number, currency: string): number {
  let amount: number;
  try {
    amount = usageCharge(spec, usedQuantity, currency).amount.amount;
  } catch (e) {
    if (!(e instanceof ValidationError)) throw e;
    amount = Infinity;
  }
  if (amount > MAX_PERIOD_CHARGE) {
    throw new ValidationError(`with this record the usage of the period would cost more than ${MAX_PERIOD_CHARGE} minor units, the most one period may cost`, { limit: MAX_PERIOD_CHARGE });
  }
  return amount;
}

/** The charge for a metered quantity: units covered by `includedUnits` are free, the rest follow the usage price. */
export function usageCharge(spec: UsageSpec, usedQuantity: number, currency: string): Priced {
  checkQuantity(usedQuantity);
  const billable = Math.max(0, usedQuantity - spec.includedUnits);
  const priced = chargeFor(spec.pricing, billable, currency);
  return { amount: priced.amount, steps: priced.steps.map((s) => ({ ...s, description: `${spec.meter}: ${s.description}` })) };
}

/** The price per unit at a given quantity for display; for tiered prices this is the average, rounded half-up. */
export function effectiveUnitAmount(pricing: Pricing, quantity: number, currency: string): Money {
  if (quantity <= 0) return zero(currency);
  const total = chargeFor(pricing, quantity, currency).amount.amount;
  return money(Number(divRound(BigInt(total), BigInt(quantity), "half_up")), currency);
}

/** A short human description of a price, for plan listings and invoices. */
export function describePricing(pricing: Pricing, currency: string): string {
  switch (pricing.model) {
    case "flat":
      return `${formatAmount(pricing.amount, currency)} ${currency} flat`;
    case "per_unit":
      return `${formatAmount(pricing.unitAmount, currency)} ${currency} per unit`;
    case "package":
      return `${formatAmount(pricing.packageAmount, currency)} ${currency} per ${pricing.packageSize} units`;
    case "tiered_graduated":
    case "tiered_volume": {
      const kind = pricing.model === "tiered_graduated" ? "graduated" : "volume";
      let from = 0;
      const parts = pricing.tiers.map((t) => {
        const label = rangeLabel(from, t.upTo);
        if (t.upTo !== null) from = t.upTo;
        const flat = t.flatAmount > 0 ? ` + ${formatAmount(t.flatAmount, currency)} flat` : "";
        return `${label}: ${formatAmount(t.unitAmount, currency)}${flat}`;
      });
      return `${kind} ${currency}: ${parts.join("; ")}`;
    }
  }
}

/** The monthly-equivalent of a recurring amount, for reports: yearly / 12, weekly * 52 / 12, daily * 365 / 12, rounded half-up. */
export function monthlyEquivalent(amount: number, interval: Interval): number {
  const a = BigInt(amount);
  const c = BigInt(interval.count);
  let n: bigint;
  let d: bigint;
  switch (interval.unit) {
    case "month": n = 1n; d = c; break;
    case "year": n = 1n; d = 12n * c; break;
    case "week": n = 52n; d = 12n * c; break;
    case "day": n = 365n; d = 12n * c; break;
  }
  return Number(divRound(a * n, d, "half_up"));
}

export function isUsagePricing(p: Pricing): p is UsagePricing {
  return p.model !== "flat";
}
