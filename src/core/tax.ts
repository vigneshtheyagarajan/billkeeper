import { ValidationError } from "../util/errors.js";
import { asObject, optBool, optString, reqString } from "../util/validate.js";
import { allocate, mulRatio, money, percentToPpm, PPM } from "./money.js";

/** A tax rate for one place. `country: "*"` means every country; a null `region` means the whole country. */
export interface TaxRate {
  readonly id: string;
  readonly name: string;
  readonly country: string;
  readonly region: string | null;
  readonly percentPpm: number;
  /** Inclusive: the listed price already contains the tax. Exclusive: tax is added on top. */
  readonly inclusive: boolean;
  readonly active: boolean;
  readonly createdAt: number;
}

export interface TaxRateInput {
  readonly name: string;
  readonly country: string;
  readonly region: string | null;
  readonly percentPpm: number;
  readonly inclusive: boolean;
}

export function parseTaxRateInput(body: unknown): TaxRateInput {
  const o = asObject(body);
  const country = reqString(o, "country", 2).toUpperCase();
  if (country !== "*" && !/^[A-Z]{2}$/.test(country)) throw new ValidationError("country must be a two-letter code, or * for every country");
  const region = optString(o, "region", 10);
  if (region !== undefined && country === "*") throw new ValidationError("a region needs a country");
  const raw = o.percent;
  if (typeof raw !== "string" && typeof raw !== "number") throw new ValidationError("percent is required, for example \"8.875\"");
  return {
    name: reqString(o, "name", 80),
    country,
    region: region === undefined ? null : region.toUpperCase(),
    percentPpm: percentToPpm(raw),
    inclusive: optBool(o, "inclusive") ?? false,
  };
}

/** What the seller needs to know about the buyer to choose rates. */
export interface TaxContext {
  readonly country: string | null;
  readonly region: string | null;
  readonly business: boolean;
  readonly taxId: string | null;
}

export interface TaxConfig {
  /** Where the seller is established. Business sales to another reverse-charge country are zero-rated. */
  readonly sellerCountry: string | null;
  /** Countries where a business buyer with a tax id self-assesses the tax (reverse charge). */
  readonly reverseChargeCountries: readonly string[];
  readonly rounding: "per_line" | "per_invoice";
}

export const EU_COUNTRIES: readonly string[] = [
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
];

export const DEFAULT_TAX_CONFIG: TaxConfig = { sellerCountry: null, reverseChargeCountries: EU_COUNTRIES, rounding: "per_invoice" };

export function isReverseCharge(ctx: TaxContext, config: TaxConfig): boolean {
  if (!ctx.business || !ctx.taxId || !ctx.country || !config.sellerCountry) return false;
  if (ctx.country === config.sellerCountry) return false;
  return config.reverseChargeCountries.includes(ctx.country) && config.reverseChargeCountries.includes(config.sellerCountry);
}

/**
 * The rates that apply to a buyer: active rates for the buyer's country (or "*") whose region is empty or equal to the
 * buyer's region. A region-specific rate with the same name as a country-wide one replaces it.
 */
export function selectRates(rates: readonly TaxRate[], ctx: TaxContext, config: TaxConfig): TaxRate[] {
  if (isReverseCharge(ctx, config)) return [];
  const matching = rates.filter((r) => r.active && (r.country === "*" || r.country === ctx.country) && (r.region === null || r.region === ctx.region));
  const byName = new Map<string, TaxRate>();
  for (const r of matching) {
    const have = byName.get(r.name);
    if (!have || (have.region === null && r.region !== null) || (have.country === "*" && r.country !== "*" && have.region === r.region)) byName.set(r.name, r);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export interface TaxableLine {
  /** Amount after discount, in minor units. May be negative (credits). */
  readonly amount: number;
  readonly taxable: boolean;
}

export interface TaxBreakdown {
  readonly rateId: string;
  readonly name: string;
  readonly percentPpm: number;
  readonly inclusive: boolean;
  readonly taxableAmount: number;
  readonly taxAmount: number;
}

export interface TaxResult {
  /** Tax attributed to each input line (all rates together). */
  readonly perLine: readonly number[];
  /** Tax that is added on top of the invoice (exclusive rates only). */
  readonly exclusiveTotal: number;
  /** Tax that is already inside the line amounts (inclusive rates). */
  readonly inclusiveTotal: number;
  readonly breakdown: readonly TaxBreakdown[];
}

function exclusiveTax(amount: number, ppm: number, currency: string): number {
  return mulRatio(money(amount, currency), ppm, PPM, "half_up").amount;
}

/** The tax contained in a gross amount at a combined inclusive rate: gross - gross / (1 + rate). */
export function inclusiveTax(gross: number, ppm: number, currency: string): number {
  const net = mulRatio(money(gross, currency), PPM, PPM + ppm, "half_up").amount;
  return gross - net;
}

/**
 * Tax for a set of lines under the given rates. With "per_invoice" rounding each rate is applied to the total taxable
 * amount and the result is split over the lines by largest remainder; with "per_line" each line is rounded by itself.
 * Inclusive rates are combined before extracting, so two inclusive rates never extract more than their sum.
 */
export function computeTax(lines: readonly TaxableLine[], rates: readonly TaxRate[], currency: string, rounding: "per_line" | "per_invoice"): TaxResult {
  const perLine = lines.map(() => 0);
  const breakdown: TaxBreakdown[] = [];
  const taxableIdx = lines.map((l, i) => (l.taxable && l.amount !== 0 ? i : -1)).filter((i) => i >= 0);
  if (taxableIdx.length === 0 || rates.length === 0) return { perLine, exclusiveTotal: 0, inclusiveTotal: 0, breakdown };
  const amounts = taxableIdx.map((i) => (lines[i] as TaxableLine).amount);
  const taxableTotal = amounts.reduce((a, b) => a + b, 0);

  let exclusiveTotal = 0;
  let inclusiveTotal = 0;

  const addToLines = (parts: readonly number[]): void => {
    parts.forEach((p, k) => {
      const idx = taxableIdx[k] as number;
      perLine[idx] = (perLine[idx] as number) + p;
    });
  };

  const inclusiveRates = rates.filter((r) => r.inclusive);
  const exclusiveRates = rates.filter((r) => !r.inclusive);

  for (const r of exclusiveRates) {
    let parts: number[];
    if (rounding === "per_line") {
      parts = amounts.map((a) => exclusiveTax(a, r.percentPpm, currency));
    } else {
      const total = exclusiveTax(taxableTotal, r.percentPpm, currency);
      parts = allocateSigned(total, amounts);
    }
    const tax = parts.reduce((a, b) => a + b, 0);
    exclusiveTotal += tax;
    addToLines(parts);
    breakdown.push({ rateId: r.id, name: r.name, percentPpm: r.percentPpm, inclusive: false, taxableAmount: taxableTotal, taxAmount: tax });
  }

  if (inclusiveRates.length > 0) {
    const combined = inclusiveRates.reduce((a, r) => a + r.percentPpm, 0);
    let parts: number[];
    if (rounding === "per_line") {
      parts = amounts.map((a) => inclusiveTax(a, combined, currency));
    } else {
      parts = allocateSigned(inclusiveTax(taxableTotal, combined, currency), amounts);
    }
    const total = parts.reduce((a, b) => a + b, 0);
    inclusiveTotal += total;
    addToLines(parts);
    // Split the extracted total between the inclusive rates in proportion to their rates.
    const shares = allocateSigned(total, inclusiveRates.map((r) => r.percentPpm));
    inclusiveRates.forEach((r, k) => {
      breakdown.push({ rateId: r.id, name: r.name, percentPpm: r.percentPpm, inclusive: true, taxableAmount: taxableTotal, taxAmount: shares[k] as number });
    });
  }
  return { perLine, exclusiveTotal, inclusiveTotal, breakdown };
}

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}

/**
 * Split `total` over weights that may be negative (credit lines) in proportion to the weights, so the parts add up to
 * `total` exactly. Each part is floor(total * w / sum(w)); the leftover units go to the largest remainders, earlier index first.
 * When the weights add up to zero, `total` must be zero too and every part is zero.
 */
export function allocateSigned(total: number, weights: readonly number[]): number[] {
  let sumW = 0n;
  for (const w of weights) sumW += BigInt(w);
  if (sumW === 0n) {
    if (total !== 0) throw new ValidationError("cannot split a non-zero amount over weights that add up to zero");
    return weights.map(() => 0);
  }
  // total x w / sumW, with the denominator made positive: total x w x flip / |sumW|. (Multiplying the total by
  // flip as well would cancel the flip and give every part the wrong sign when the weights add up to a negative
  // amount, which is exactly the case of a net credit.)
  const flip = sumW < 0n ? -1n : 1n;
  const sw = sumW * flip;
  const t = BigInt(total);
  const base: bigint[] = [];
  const rem: bigint[] = [];
  let given = 0n;
  for (const w of weights) {
    const p = t * BigInt(w) * flip;
    const b = floorDiv(p, sw);
    base.push(b);
    rem.push(p - b * sw);
    given += b;
  }
  // Each part was floored, so the parts fall short of the total by fewer units than there are parts.
  let left = Number(t - given);
  const order = weights.map((_, i) => i).sort((i, j) => {
    const a = rem[i] as bigint;
    const b = rem[j] as bigint;
    return a === b ? i - j : a > b ? -1 : 1;
  });
  for (const i of order) {
    if (left <= 0) break;
    base[i] = (base[i] as bigint) + 1n;
    left--;
  }
  return base.map((b) => Number(b) || 0);
}
