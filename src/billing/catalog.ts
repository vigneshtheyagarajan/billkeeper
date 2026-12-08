import { ConflictError, ValidationError } from "../util/errors.js";
import { idFor } from "../util/ids.js";
import { type Obj, asObject, fieldsOf, reqArray, reqInt } from "../util/validate.js";
import { ppmToPercent } from "../core/money.js";
import { type Coupon, parseCouponInput } from "../core/discounts.js";
import type { DunningPolicy } from "../core/dunning.js";
import { type Plan, parsePlanInput } from "../core/plans.js";
import type { TaxConfig, TaxRate } from "../core/tax.js";
import type { Ctx } from "./context.js";
import { emit } from "./context.js";

export const CATALOG_VERSION = 1;

export interface CatalogDump {
  readonly version: number;
  readonly exportedAt: number;
  readonly plans: Plan[];
  readonly coupons: Coupon[];
  readonly taxRates: TaxRate[];
  readonly taxConfig: TaxConfig;
  readonly dunning: DunningPolicy;
}

/** Everything that describes what you sell and how you charge for it, but nothing about customers or money owed. */
export function exportCatalog(ctx: Ctx): CatalogDump {
  return {
    version: CATALOG_VERSION,
    exportedAt: ctx.clock.now(),
    plans: ctx.store.listPlans(),
    coupons: ctx.store.listCoupons(),
    taxRates: ctx.store.listTaxRates(false),
    taxConfig: ctx.store.taxConfig(),
    dunning: ctx.store.dunningPolicy(),
  };
}

export interface ImportResult {
  readonly plans: number;
  readonly coupons: number;
  readonly taxRates: number;
  readonly skipped: string[];
}

/**
 * Load a catalog dump into another database. New ids are minted (ids from the source are never reused), plans are
 * validated again through the normal parser, coupons restart with zero redemptions, and a coupon whose code already
 * exists is skipped rather than overwritten. Plans are matched by name: an existing plan of the same name is left alone.
 */
/** Run a parser on entry `i` of a list, naming the entry in its error message. */
function entry<T>(list: string, i: number, parse: () => T): T {
  try {
    return parse();
  } catch (e) {
    if (e instanceof ValidationError) throw new ValidationError(`${list}[${i}]: ${e.message}`, e.details);
    throw e;
  }
}

/** The fields an export adds to a plan or coupon (ids, times, counters); they are not input and are left out. */
function withoutExportFields(raw: unknown, what: string, fields: readonly string[]): Obj {
  const o = { ...asObject(raw, what) };
  for (const f of fields) delete o[f];
  return o;
}

export function importCatalog(ctx: Ctx, body: unknown): ImportResult {
  const o = fieldsOf(body, ["version", "exportedAt", "plans", "coupons", "taxRates", "taxConfig", "dunning"], "body", "a catalog");
  if (reqInt(o, "version", 1, 1000) !== CATALOG_VERSION) throw new ValidationError(`unsupported catalog version; this build reads version ${CATALOG_VERSION}`);
  const skipped: string[] = [];
  return ctx.store.tx(() => {
    const have = new Set(ctx.store.listPlans().map((p) => p.name));
    let plans = 0;
    for (const [i, raw] of reqArray(o, "plans", 5000).entries()) {
      const input = entry("plans", i, () => parsePlanInput(withoutExportFields(raw, `plans[${i}]`, ["id", "active", "createdAt"])));
      if (have.has(input.name)) {
        skipped.push(`plan ${input.name}`);
        continue;
      }
      const plan: Plan = { id: idFor("plan"), ...input, active: true, createdAt: ctx.clock.now() };
      ctx.store.putPlan(plan);
      emit(ctx, "plan.created", plan.id, null, { name: plan.name, imported: true });
      have.add(plan.name);
      plans += 1;
    }
    let coupons = 0;
    for (const [i, raw] of (o["coupons"] === undefined ? [] : reqArray(o, "coupons", 5000)).entries()) {
      // Every coupon goes through the same parser as POST /v1/coupons (BUG-43). An export stores the percentage as
      // percentPpm; the parser reads percentOff. Empty (null) fields are left out, as the API would.
      const fields = withoutExportFields(raw, `coupons[${i}]`, ["id", "redeemedCount", "createdAt", "active", "percentPpm"]);
      for (const [k, v] of Object.entries(fields)) if (v === null) delete fields[k];
      const dump = raw as Obj;
      if (typeof dump["percentPpm"] === "number") fields["percentOff"] = ppmToPercent(dump["percentPpm"]);
      const input = entry("coupons", i, () => parseCouponInput(fields));
      const active = dump["active"] === undefined ? true : dump["active"];
      if (typeof active !== "boolean") throw new ValidationError(`coupons[${i}]: active must be true or false`);
      if (ctx.store.findCouponByCode(input.code)) {
        skipped.push(`coupon ${input.code}`);
        continue;
      }
      try {
        const c: Coupon = { id: idFor("coupon"), ...input, redeemedCount: 0, active, appliesToPlans: null, createdAt: ctx.clock.now() };
        ctx.store.putCoupon(c);
        coupons += 1;
      } catch (e) {
        if (e instanceof ConflictError) skipped.push(`coupon ${input.code}`);
        else throw e;
      }
    }
    let taxRates = 0;
    for (const raw of o["taxRates"] === undefined ? [] : reqArray(o, "taxRates", 5000)) {
      const t = raw as TaxRate;
      if (typeof t?.name !== "string" || !Number.isInteger(t.percentPpm) || t.percentPpm < 0) {
        skipped.push("a malformed tax rate");
        continue;
      }
      ctx.store.putTaxRate({ ...t, id: idFor("taxRate"), createdAt: ctx.clock.now() });
      taxRates += 1;
    }
    return { plans, coupons, taxRates, skipped };
  });
}
