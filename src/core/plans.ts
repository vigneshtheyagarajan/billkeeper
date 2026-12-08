import { ValidationError } from "../util/errors.js";
import { type Obj, asObject, fieldsOf, onlyKeys, optBool, optEnum, optInt, optMetadata, reqArray, reqCurrency, reqEnum, reqInt, reqString } from "../util/validate.js";
import { exponentOf, isSupportedCurrency } from "./money.js";
import { type Interval, INTERVAL_UNITS, validateInterval } from "./time.js";

export type PricingModel = "flat" | "per_unit" | "tiered_graduated" | "tiered_volume" | "package";
export const PRICING_MODELS: readonly PricingModel[] = ["flat", "per_unit", "tiered_graduated", "tiered_volume", "package"];

/** One band of a tiered price. `upTo` is the highest quantity in the band (null for the last, open-ended band). */
export interface Tier {
  readonly upTo: number | null;
  /** Minor units per unit inside this band. */
  readonly unitAmount: number;
  /** Minor units charged once when the band is reached. */
  readonly flatAmount: number;
}

export type Pricing =
  | { readonly model: "flat"; readonly amount: number }
  | { readonly model: "per_unit"; readonly unitAmount: number }
  | { readonly model: "tiered_graduated"; readonly tiers: readonly Tier[] }
  | { readonly model: "tiered_volume"; readonly tiers: readonly Tier[] }
  | { readonly model: "package"; readonly packageSize: number; readonly packageAmount: number };

export type UsagePricing = Exclude<Pricing, { model: "flat" }>;

export type Aggregation = "sum" | "max" | "last";
export const AGGREGATIONS: readonly Aggregation[] = ["sum", "max", "last"];

/** Usage that is billed in arrears at the end of each period, on top of the recurring charge. */
export interface UsageSpec {
  readonly meter: string;
  readonly aggregation: Aggregation;
  readonly pricing: UsagePricing;
  /** Units included in the recurring charge; only usage above this is billed. */
  readonly includedUnits: number;
}

export interface Plan {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
  readonly interval: Interval;
  /** The recurring charge, per quantity (seats). */
  readonly pricing: Pricing;
  readonly usage: UsageSpec | null;
  readonly trialDays: number;
  readonly active: boolean;
  readonly metadata: Record<string, string>;
  readonly createdAt: number;
}

export interface PlanInput {
  readonly name: string;
  readonly currency: string;
  readonly interval: Interval;
  readonly pricing: Pricing;
  readonly usage: UsageSpec | null;
  readonly trialDays: number;
  readonly metadata: Record<string, string>;
}

const MAX_TIERS = 50;
const MAX_AMOUNT = 10_000_000_000; // 100 million major units for a 2-decimal currency; keeps products inside safe integers

function checkAmount(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > MAX_AMOUNT) {
    throw new ValidationError(`${what} must be a whole number of minor units from 0 to ${MAX_AMOUNT}`);
  }
  return v;
}

export function validateTiers(tiers: readonly Tier[]): readonly Tier[] {
  if (tiers.length === 0 || tiers.length > MAX_TIERS) throw new ValidationError(`a tiered price needs 1 to ${MAX_TIERS} tiers`);
  let previous = 0;
  tiers.forEach((t, i) => {
    checkAmount(t.unitAmount, `tiers[${i}].unitAmount`);
    checkAmount(t.flatAmount, `tiers[${i}].flatAmount`);
    const last = i === tiers.length - 1;
    if (last) {
      if (t.upTo !== null) throw new ValidationError("the last tier must have upTo: null (open-ended)");
    } else {
      if (t.upTo === null || !Number.isInteger(t.upTo) || t.upTo <= previous) {
        throw new ValidationError(`tiers[${i}].upTo must be a whole number above the previous tier's limit (${previous})`);
      }
      previous = t.upTo;
    }
  });
  return tiers;
}

export function validatePricing(p: Pricing): Pricing {
  switch (p.model) {
    case "flat":
      checkAmount(p.amount, "amount");
      return p;
    case "per_unit":
      checkAmount(p.unitAmount, "unitAmount");
      return p;
    case "tiered_graduated":
    case "tiered_volume":
      validateTiers(p.tiers);
      return p;
    case "package":
      if (!Number.isInteger(p.packageSize) || p.packageSize < 1 || p.packageSize > 1_000_000) {
        throw new ValidationError("packageSize must be a whole number from 1 to 1000000");
      }
      checkAmount(p.packageAmount, "packageAmount");
      return p;
    default:
      throw new ValidationError(`pricing model must be one of ${PRICING_MODELS.join(", ")}`);
  }
}

export function parseTier(raw: unknown, i: number): Tier {
  const o = fieldsOf(raw, ["upTo", "unitAmount", "flatAmount"], `tiers[${i}]`, `tiers[${i}]`);
  const upTo = o.upTo === null || o.upTo === undefined ? null : reqInt(o, "upTo", 1);
  return { upTo, unitAmount: optInt(o, "unitAmount", 0, MAX_AMOUNT) ?? 0, flatAmount: optInt(o, "flatAmount", 0, MAX_AMOUNT) ?? 0 };
}

export function parsePricing(o: Obj): Pricing {
  const model = reqEnum(o, "model", PRICING_MODELS);
  const fields: Record<string, readonly string[]> = {
    flat: ["amount"], per_unit: ["unitAmount"], tiered_graduated: ["tiers"], tiered_volume: ["tiers"], package: ["packageSize", "packageAmount"],
  };
  onlyKeys(o, ["model", ...(fields[model] ?? [])], `a ${model} price`);
  switch (model) {
    case "flat":
      return validatePricing({ model, amount: reqInt(o, "amount", 0, MAX_AMOUNT) });
    case "per_unit":
      return validatePricing({ model, unitAmount: reqInt(o, "unitAmount", 0, MAX_AMOUNT) });
    case "tiered_graduated":
    case "tiered_volume":
      return validatePricing({ model, tiers: reqArray(o, "tiers", MAX_TIERS).map(parseTier) });
    case "package":
      return validatePricing({ model, packageSize: reqInt(o, "packageSize", 1, 1_000_000), packageAmount: reqInt(o, "packageAmount", 0, MAX_AMOUNT) });
  }
}

export function parseUsageSpec(o: Obj): UsageSpec {
  onlyKeys(o, ["meter", "aggregation", "pricing", "includedUnits"], "usage");
  const meter = reqString(o, "meter", 60);
  if (!/^[a-z][a-z0-9_.-]{0,59}$/.test(meter)) throw new ValidationError("meter must start with a lower-case letter and use only a-z, 0-9, _, . and -");
  const pricing = parsePricing(asObject(o.pricing, "usage.pricing"));
  if (pricing.model === "flat") throw new ValidationError("usage pricing cannot be flat; use per_unit, tiered_graduated, tiered_volume or package");
  return {
    meter,
    aggregation: optEnum(o, "aggregation", AGGREGATIONS) ?? "sum",
    pricing,
    includedUnits: optInt(o, "includedUnits", 0, 1_000_000_000) ?? 0,
  };
}

export function parsePlanInput(body: unknown): PlanInput {
  const o = fieldsOf(body, ["name", "currency", "interval", "pricing", "usage", "trialDays", "metadata"]);
  const currency = reqCurrency(o);
  if (!isSupportedCurrency(currency)) throw new ValidationError(`currency ${currency} is not supported`);
  exponentOf(currency);
  const intervalObj = fieldsOf(o.interval, ["unit", "count"], "interval", "interval");
  const interval = validateInterval({ unit: reqEnum(intervalObj, "unit", INTERVAL_UNITS), count: optInt(intervalObj, "count", 1, 365) ?? 1 });
  const usageRaw = o.usage;
  return {
    name: reqString(o, "name", 120),
    currency,
    interval,
    pricing: parsePricing(asObject(o.pricing, "pricing")),
    usage: usageRaw === undefined || usageRaw === null ? null : parseUsageSpec(asObject(usageRaw, "usage")),
    trialDays: optInt(o, "trialDays", 0, 365) ?? 0,
    metadata: optMetadata(o),
  };
}

export interface PlanPatch {
  readonly name?: string;
  readonly active?: boolean;
  readonly metadata?: Record<string, string>;
}

/** Prices are immutable once subscriptions use them, so a plan can only be renamed, retired or relabelled. */
export function parsePlanPatch(body: unknown): PlanPatch {
  const o = asObject(body);
  const allowed = new Set(["name", "active", "metadata"]);
  for (const k of Object.keys(o)) {
    if (!allowed.has(k)) throw new ValidationError(`${k} cannot be changed on a plan; create a new plan instead`);
  }
  const patch: { name?: string; active?: boolean; metadata?: Record<string, string> } = {};
  if (o.name !== undefined) patch.name = reqString(o, "name", 120);
  const active = optBool(o, "active");
  if (active !== undefined) patch.active = active;
  if (o.metadata !== undefined) patch.metadata = optMetadata(o);
  return patch;
}

/** Whether a plan bills for usage, and for which meter. */
export function metersOf(plan: Plan): string[] {
  return plan.usage ? [plan.usage.meter] : [];
}
