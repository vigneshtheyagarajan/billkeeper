import { type Fraction, remainingFraction } from "./time.js";
import { type Money, mulRatio, sub, zero } from "./money.js";

/** What to do with the unused part of a paid period when a subscription changes mid-period. */
export type ProrationBehavior = "create_prorations" | "none" | "always_invoice";
export const PRORATION_BEHAVIORS: readonly ProrationBehavior[] = ["create_prorations", "none", "always_invoice"];

export interface ProrationInput {
  readonly oldAmount: Money;
  readonly newAmount: Money;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly at: number;
  readonly behavior: ProrationBehavior;
}

export interface Proration {
  /** Credit for the unused time of the old price (positive number; shown as a negative line). */
  readonly credit: Money;
  /** Charge for the remaining time at the new price. */
  readonly charge: Money;
  /** charge - credit: positive means the customer owes more now. */
  readonly net: Money;
  readonly remaining: Fraction;
}

/**
 * Prorate a mid-period change. The credit and the charge are each rounded once (half-up) from the exact
 * remaining fraction of the period, measured in milliseconds, so two changes at the same instant give the same answer.
 */
export function prorate(input: ProrationInput): Proration {
  const currency = input.oldAmount.currency;
  const remaining = remainingFraction(input.periodStart, input.periodEnd, input.at);
  if (input.behavior === "none") {
    const z = zero(currency);
    return { credit: z, charge: z, net: z, remaining };
  }
  const credit = mulRatio(input.oldAmount, remaining.num, remaining.den, "half_up");
  const charge = mulRatio(input.newAmount, remaining.num, remaining.den, "half_up");
  return { credit, charge, net: sub(charge, credit), remaining };
}

/** The credit for the unused part of a paid period when a subscription ends early (cancel immediately with a refund). */
export function unusedCredit(paid: Money, periodStart: number, periodEnd: number, at: number): Money {
  const f = remainingFraction(periodStart, periodEnd, at);
  return mulRatio(paid, f.num, f.den, "half_up");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "12 Mar 2026" (UTC). */
export function shortDate(ts: number): string {
  const d = new Date(ts);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export function creditDescription(planName: string, at: number): string {
  return `Unused time on ${planName} after ${shortDate(at)}`;
}

export function chargeDescription(planName: string, at: number, periodEnd: number): string {
  return `Remaining time on ${planName} (${shortDate(at)} to ${shortDate(periodEnd)})`;
}
