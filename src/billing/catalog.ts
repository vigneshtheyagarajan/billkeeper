import { ConflictError, ValidationError } from "../util/errors.js";
import { idFor } from "../util/ids.js";
import { asObject, reqArray, reqInt } from "../util/validate.js";
import type { Coupon } from "../core/discounts.js";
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
export function importCatalog(ctx: Ctx, body: unknown): ImportResult {
  const o = asObject(body);
  if (reqInt(o, "version", 1, 1000) !== CATALOG_VERSION) throw new ValidationError(`unsupported catalog version; this build reads version ${CATALOG_VERSION}`);
  const skipped: string[] = [];
  return ctx.store.tx(() => {
    const have = new Set(ctx.store.listPlans().map((p) => p.name));
    let plans = 0;
    for (const raw of reqArray(o, "plans", 5000)) {
      const input = parsePlanInput(raw);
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
    for (const raw of o["coupons"] === undefined ? [] : reqArray(o, "coupons", 5000)) {
      const c = raw as Coupon;
      if (typeof c?.code !== "string" || ctx.store.findCouponByCode(c.code)) {
        skipped.push(`coupon ${String((c as { code?: unknown })?.code)}`);
        continue;
      }
      try {
        ctx.store.putCoupon({ ...c, id: idFor("coupon"), redeemedCount: 0, appliesToPlans: null, createdAt: ctx.clock.now() });
        coupons += 1;
      } catch (e) {
        if (e instanceof ConflictError) skipped.push(`coupon ${c.code}`);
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
