/**
 * Slice 7, item 6: catalog export and import (src/billing/catalog.ts, GET/POST /v1/catalog).
 *
 * 1. Round trip: a catalog with every kind of plan, coupon and tax rate is exported, imported into an empty
 *    database and exported again. Everything must come back except what the doc comment says is reset (ids, creation
 *    times, redemption counts). Today four things are lost: the plan's active flag and the coupon's plan restriction
 *    (BUG-44), the tax configuration and the dunning policy (BUG-45, Q3).
 * 2. A failed import changes nothing: no plan, coupon, tax rate, event or webhook delivery is left behind.
 * 3. Bad input is refused with a message naming the field. Plans are (they go through the normal parser); coupons
 *    and tax rates are not (BUG-43, BUG-46).
 */
import { describe, expect, it } from "vitest";
import { type CatalogDump, exportCatalog, importCatalog } from "../../src/billing/catalog.js";
import { ValidationError } from "../../src/util/errors.js";
import { type TestBilling, errorOf, serveApi, useBilling, utc, webhookFixture } from "../helpers/index.js";

const START = "2026-01-15T09:30:00Z";

function richCatalog(t: TestBilling) {
  const usage = { meter: "api_calls", aggregation: "max", includedUnits: 1000, pricing: { model: "package", packageSize: 100, packageAmount: 250 } };
  const plans = {
    flat: t.plan({ name: "Flat", currency: "EUR", pricing: { model: "flat", amount: 1000 }, trialDays: 14, metadata: { tier: "entry", "ünïcode": "✓" } }),
    seats: t.plan({ name: "Seats", currency: "USD", interval: { unit: "month", count: 3 }, pricing: { model: "per_unit", unitAmount: 700 } }),
    graduated: t.plan({ name: "Graduated", currency: "JPY", interval: { unit: "year" }, pricing: { model: "tiered_graduated", tiers: [{ upTo: 10, unitAmount: 500, flatAmount: 100 }, { upTo: null, unitAmount: 400 }] } }),
    volume: t.plan({ name: "Volume", currency: "KWD", interval: { unit: "week", count: 2 }, pricing: { model: "tiered_volume", tiers: [{ upTo: 5, unitAmount: 1500 }, { upTo: null, unitAmount: 1200, flatAmount: 50 }] } }),
    metered: t.plan({ name: "Metered", currency: "EUR", interval: { unit: "day", count: 30 }, pricing: { model: "flat", amount: 0 }, usage }),
    retired: t.plan({ name: "Retired", currency: "EUR", pricing: { model: "flat", amount: 500 } }),
  };
  t.billing.updatePlan(plans.retired.id, { active: false });
  t.billing.createCoupon({ code: "WELCOME", name: "Welcome", kind: "percent", percentOff: "12.5", duration: "once", minSubtotal: 100 });
  t.billing.createCoupon({ code: "FIVE-OFF", kind: "fixed", amountOff: 500, currency: "EUR", duration: "repeating", durationInvoices: 3, maxRedemptions: 10, expiresAt: "2027-01-01T00:00:00Z" });
  t.billing.createCoupon({ code: "SEATS_ONLY", kind: "percent", percentOff: "20", duration: "forever", appliesToPlans: [plans.seats.id] });
  const old = t.billing.createCoupon({ code: "OLD", kind: "percent", percentOff: "5", duration: "once" });
  t.billing.deactivateCoupon(old.id);
  t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
  t.billing.createTaxRate({ name: "GST", country: "AU", percent: "10", inclusive: true });
  t.billing.createTaxRate({ name: "Sales tax", country: "US", region: "NY", percent: "4.875" });
  // The API cannot retire a tax rate, so the retired one is written through the store.
  const retiredRate = t.billing.createTaxRate({ name: "Old VAT", country: "DE", percent: "16" });
  t.store.putTaxRate({ ...retiredRate, active: false });
  t.billing.setTaxConfig({ sellerCountry: "DE", reverseChargeCountries: ["DE", "AT"], rounding: "per_line" });
  t.billing.setDunningPolicy({ retryDays: [2, 4], finalAction: "cancel" });
  return plans;
}

/** One subscription through the WELCOME coupon, so the source has a coupon with a redemption count above 0. */
async function redeemOnce(t: TestBilling, plans: ReturnType<typeof richCatalog>) {
  await t.subscribe({ plan: plans.flat, body: { couponCode: "WELCOME", trialDays: 0 } });
  expect(t.store.findCouponByCode("WELCOME")?.redeemedCount).toBe(1);
}

/** A dump with everything that is allowed to differ taken out: ids, creation times, redemption counts. */
function comparable(d: CatalogDump, opts: { keepActive?: boolean; keepRestrictions?: boolean; keepSettings?: boolean } = {}) {
  const planName = new Map(d.plans.map((p) => [p.id, p.name]));
  // Plans and coupons made in the same millisecond are listed in id order, and ids are random (D25): sort by name/code.
  const plans = d.plans
    .map(({ id: _i, createdAt: _c, active, ...rest }) => ({ ...rest, ...(opts.keepActive ? { active } : {}) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const coupons = d.coupons.map(({ id: _i, createdAt: _c, redeemedCount: _r, appliesToPlans, ...rest }) => ({
    ...rest,
    ...(opts.keepRestrictions ? { appliesToPlans: appliesToPlans?.map((id) => planName.get(id)) ?? null } : {}),
  })).sort((a, b) => a.code.localeCompare(b.code));
  const taxRates = d.taxRates.map(({ id: _i, createdAt: _c, ...rest }) => rest).sort((a, b) => a.name.localeCompare(b.name));
  return { version: d.version, plans, coupons, taxRates, ...(opts.keepSettings ? { taxConfig: d.taxConfig, dunning: d.dunning } : {}) };
}

/** Export from one database, through JSON (as over HTTP), into a fresh one; returns the fresh one and both dumps. */
function roundTrip(source: TestBilling) {
  const first = JSON.parse(JSON.stringify(exportCatalog(source.ctx))) as CatalogDump;
  const target = useBilling({ start: "2026-06-01T00:00:00Z" });
  const result = importCatalog(target.ctx, first);
  return { first, target, result, second: exportCatalog(target.ctx) };
}

/** Everything a failed import could leave behind. */
function footprint(t: TestBilling) {
  const count = (table: string) => Number(t.store.db.get(`SELECT COUNT(*) AS n FROM ${table}`)?.["n"]);
  return { plans: count("plans"), coupons: count("coupons"), taxRates: count("tax_rates"), events: count("events"), deliveries: count("deliveries"), settings: count("settings") };
}

describe("export", () => {
  it("holds the version, the time, every plan, coupon and tax rate (inactive ones too), the tax config and the dunning policy", () => {
    const t = useBilling({ start: START });
    richCatalog(t);
    const d = exportCatalog(t.ctx);
    expect(d.version).toBe(1);
    expect(d.exportedAt).toBe(utc(START));
    expect(d.plans.map((p) => p.name).sort()).toEqual(["Flat", "Graduated", "Metered", "Retired", "Seats", "Volume"]);
    expect(d.coupons.map((c) => c.code).sort()).toEqual(["FIVE-OFF", "OLD", "SEATS_ONLY", "WELCOME"]);
    expect(d.taxRates.map((r) => [r.name, r.active]).sort()).toEqual([["GST", true], ["Old VAT", false], ["Sales tax", true], ["VAT", true]]);
    expect(d.taxConfig).toEqual({ sellerCountry: "DE", reverseChargeCountries: ["DE", "AT"], rounding: "per_line" });
    expect(d.dunning).toEqual({ retryDelaysMs: [2 * 86_400_000, 4 * 86_400_000], finalAction: "cancel" });
    // Nothing about customers or money.
    expect(Object.keys(d).sort()).toEqual(["coupons", "dunning", "exportedAt", "plans", "taxConfig", "taxRates", "version"]);
  });
});

describe("round trip into an empty database", () => {
  it("brings back every plan, coupon and tax rate field except ids, times, counts and the BUG-44/45 losses", async () => {
    const t = useBilling({ start: START });
    await redeemOnce(t, richCatalog(t));
    const { first, second, result } = roundTrip(t);
    expect(result).toEqual({ plans: 6, coupons: 4, taxRates: 4, skipped: [] });
    expect(comparable(second)).toEqual(comparable(first));
    // New ids everywhere; no source id is reused.
    const before = new Set([...first.plans, ...first.coupons, ...first.taxRates].map((x) => x.id));
    expect([...second.plans, ...second.coupons, ...second.taxRates].some((x) => before.has(x.id))).toBe(false);
    expect(second.coupons.every((c) => c.redeemedCount === 0)).toBe(true);
  });

  it("prices the imported plans exactly like the originals", async () => {
    const t = useBilling({ start: START });
    richCatalog(t);
    const { target } = roundTrip(t);
    target.at(START);
    for (const name of ["Flat", "Seats", "Graduated", "Volume"]) {
      const original = t.store.listPlans().find((p) => p.name === name)!;
      const copy = target.store.listPlans().find((p) => p.name === name)!;
      const a = await t.subscribe({ plan: original, body: { quantity: 12, trialDays: 0 } });
      const b = await target.subscribe({ plan: copy, body: { quantity: 12, trialDays: 0 } });
      expect(b.invoice!.total, name).toBe(a.invoice!.total);
    }
  });

  it("skips plans whose name exists and coupons whose code exists, and says so", () => {
    const t = useBilling({ start: START });
    richCatalog(t);
    const dump = JSON.parse(JSON.stringify(exportCatalog(t.ctx)));
    const again = importCatalog(t.ctx, dump);
    expect(again.plans).toBe(0);
    expect(again.coupons).toBe(0);
    expect(again.skipped).toEqual([...dump.plans.map((p: { name: string }) => `plan ${p.name}`), ...dump.coupons.map((c: { code: string }) => `coupon ${c.code}`)]);
  });

  it("D44: tax rates are not matched, so a second import adds them again (tax itself is unchanged)", async () => {
    const t = useBilling({ start: START });
    t.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
    const dump = JSON.parse(JSON.stringify(exportCatalog(t.ctx)));
    expect(importCatalog(t.ctx, dump).taxRates).toBe(1);
    expect(t.store.listTaxRates(false)).toHaveLength(2);
    const { invoice } = await t.subscribe({ customer: { country: "DE" }, plan: { currency: "EUR", pricing: { model: "flat", amount: 1000 } } });
    expect(invoice!.taxExclusive).toBe(190); // one 19%, not two
  });

  it("D44: imports emit plan.created (marked imported) for each plan, and no coupon or tax rate events", () => {
    const t = useBilling({ start: START });
    richCatalog(t);
    const { target } = roundTrip(t);
    expect(target.eventTypes()).toEqual(Array(6).fill("plan.created"));
    expect(target.events().every((e) => e.data["imported"] === true)).toBe(true);
  });

  it.fails("BUG-44: an archived plan stays archived", () => {
    const t = useBilling({ start: START });
    richCatalog(t);
    const { first, second } = roundTrip(t);
    expect(comparable(second, { keepActive: true }).plans).toEqual(comparable(first, { keepActive: true }).plans);
  });

  it.fails("BUG-44: a coupon limited to some plans stays limited to the imported copies of those plans", () => {
    const t = useBilling({ start: START });
    richCatalog(t);
    const { first, second } = roundTrip(t);
    expect(comparable(second, { keepRestrictions: true }).coupons).toEqual(comparable(first, { keepRestrictions: true }).coupons);
  });

  it("BUG-44, current behaviour: the archived plan is sellable again and the seats-only coupon discounts any plan", async () => {
    const t = useBilling({ start: START });
    richCatalog(t);
    const { target } = roundTrip(t);
    target.at(START);
    const retired = target.store.listPlans().find((p) => p.name === "Retired")!;
    expect(retired.active).toBe(true);
    const flat = target.store.listPlans().find((p) => p.name === "Flat")!;
    const { invoice } = await target.subscribe({ plan: flat, body: { couponCode: "SEATS_ONLY", trialDays: 0 } });
    expect(invoice!.discountTotal).toBe(200); // 20% of 10.00 on a plan the coupon was never meant for
    // In the source database the same subscription is refused.
    await expect(t.subscribe({ plan: t.store.listPlans().find((p) => p.name === "Flat")!, body: { couponCode: "SEATS_ONLY" } })).rejects.toMatchObject({ code: "validation_failed" });
  });

  it.fails("BUG-45 (Q3): the tax configuration and the dunning policy come back too", () => {
    const t = useBilling({ start: START });
    richCatalog(t);
    const { first, second } = roundTrip(t);
    expect(comparable(second, { keepSettings: true })).toEqual(comparable(first, { keepSettings: true }));
  });

  it("BUG-45, current behaviour: the target keeps its own defaults, silently", () => {
    const t = useBilling({ start: START });
    richCatalog(t);
    const { target, result } = roundTrip(t);
    expect(result.skipped).toEqual([]);
    expect(target.store.taxConfig().rounding).toBe("per_invoice");
    expect(target.store.dunningPolicy().finalAction).toBe("mark_unpaid");
  });
});

describe("a failed import changes nothing", () => {
  const goodPlan = { name: "Good", currency: "EUR", interval: { unit: "month" }, pricing: { model: "flat", amount: 900 } };

  it("rolls back earlier plans, coupons, events and webhook deliveries when a later plan is invalid", () => {
    const t = useBilling({ start: START });
    t.store.putWebhook(webhookFixture({ id: "whk_listening0000000", events: ["*"] }));
    const before = footprint(t);
    const body = {
      version: 1,
      plans: [goodPlan, { ...goodPlan, name: "Bad", pricing: { model: "flat", amount: -5 } }],
      coupons: [{ code: "KEPT", kind: "percent", percentPpm: 100_000, duration: "once", active: true }],
    };
    expect(() => importCatalog(t.ctx, body)).toThrow(ValidationError);
    expect(footprint(t)).toEqual(before);
  });

  it("rolls back when the database refuses a tax rate after a plan went in", () => {
    const t = useBilling({ start: START });
    const before = footprint(t);
    expect(() => importCatalog(t.ctx, { version: 1, plans: [goodPlan], taxRates: [{ name: "No country", percentPpm: 1000, country: null, active: true }] })).toThrow();
    expect(footprint(t)).toEqual(before);
  });

  it("over HTTP: 400 with the field named, and nothing stored", async () => {
    const t = useBilling({ start: START });
    const api = await serveApi(t);
    const before = footprint(t);
    const r = await api("POST", "/v1/catalog", { version: 1, plans: [goodPlan, { ...goodPlan, name: "No currency", currency: undefined }] });
    expect(r.status).toBe(400);
    expect(errorOf(r.body)).toMatchObject({ code: "validation_failed" });
    expect(errorOf(r.body).message).toMatch(/currency/);
    expect(footprint(t)).toEqual(before);
  });
});

describe("bad input", () => {
  const cases: Array<[string, unknown, RegExp]> = [
    ["not an object", [], /JSON object/],
    ["no version", { plans: [] }, /version/],
    ["a version as text", { version: "1", plans: [] }, /version/],
    ["a newer version", { version: 2, plans: [] }, /catalog version/],
    ["version 0", { version: 0, plans: [] }, /version/],
    ["no plans", { version: 1 }, /plans must be an array/],
    ["plans not a list", { version: 1, plans: {} }, /plans must be an array/],
    ["too many plans", { version: 1, plans: Array(5001).fill({}) }, /plans/],
    ["a plan without a name", { version: 1, plans: [{ currency: "EUR", interval: { unit: "month" }, pricing: { model: "flat", amount: 1 } }] }, /name/],
    ["a plan with an unknown currency", { version: 1, plans: [{ name: "X", currency: "XXX", interval: { unit: "month" }, pricing: { model: "flat", amount: 1 } }] }, /currency/],
    ["a plan with a closed last tier", { version: 1, plans: [{ name: "X", currency: "EUR", interval: { unit: "month" }, pricing: { model: "tiered_volume", tiers: [{ upTo: 5, unitAmount: 1 }] } }] }, /tier/],
    ["coupons not a list", { version: 1, plans: [], coupons: "WELCOME" }, /coupons must be an array/],
    ["tax rates not a list", { version: 1, plans: [], taxRates: 19 }, /taxRates must be an array/],
  ];
  for (const [what, body, message] of cases) {
    it(`refuses ${what} with a ValidationError naming the problem`, () => {
      const t = useBilling({ start: START });
      const before = footprint(t);
      let caught: unknown;
      try {
        importCatalog(t.ctx, body);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      expect((caught as Error).message).toMatch(message);
      expect(footprint(t)).toEqual(before);
    });
  }

  const badCoupons: Array<[string, Record<string, unknown>]> = [
    ["a negative fixed amount", { code: "NEG", kind: "fixed", amountOff: -500, currency: "USD", duration: "forever", active: true, minSubtotal: 0 }],
    ["200 percent", { code: "HUGE", kind: "percent", percentPpm: 2_000_000, duration: "forever", active: true, minSubtotal: 0 }],
    ["an unknown kind", { code: "ODD", kind: "bogus", duration: "sometimes", active: true }],
    ["a code that is not normalized", { code: "lower case", kind: "percent", percentPpm: 100_000, duration: "once", active: true, minSubtotal: 0 }],
  ];

  it("BUG-43: each malformed coupon is refused with a ValidationError", () => {
    for (const [what, coupon] of badCoupons) {
      const t = useBilling({ start: START });
      expect(() => importCatalog(t.ctx, { version: 1, plans: [], coupons: [coupon] }), what).toThrow(ValidationError);
    }
  });

  it("BUG-43 fixed: each malformed coupon is refused naming the entry and the field; nothing is stored, the price is never raised", async () => {
    // Before the fix all four were stored, and the negative one turned a 10.00 plan into a 15.00 charge.
    const messages: string[] = [];
    for (const [, coupon] of badCoupons) {
      const t = useBilling({ start: START });
      try {
        importCatalog(t.ctx, { version: 1, plans: [], coupons: [coupon] });
      } catch (e) {
        messages.push((e as Error).message);
      }
      expect(t.store.listCoupons()).toEqual([]);
    }
    expect(messages).toEqual([
      "coupons[0]: amountOff must be between 1 and 1000000000",
      "coupons[0]: a percentage cannot be above 100",
      expect.stringMatching(/^coupons\[0\]: kind must be one of/),
      "coupons[0]: a coupon code is 3 to 32 characters: letters, digits, _ and -",
    ]);
    const t = useBilling({ start: START });
    await expect(t.subscribe({ plan: { currency: "USD", pricing: { model: "flat", amount: 1000 } }, body: { couponCode: "NEG" } })).rejects.toMatchObject({ code: "not_found" });
  });

  it("BUG-43 fixed: a coupon entry that is not an object is refused with its position (before: skipped as \"coupon undefined\")", () => {
    const t = useBilling({ start: START });
    expect(() => importCatalog(t.ctx, { version: 1, plans: [], coupons: [null, 5, "X"] })).toThrow("coupons[0] must be a JSON object");
    expect(() => importCatalog(t.ctx, { version: 1, plans: [], coupons: [{ code: "FINE", kind: "percent", percentOff: "5", duration: "once" }, 5] })).toThrow("coupons[1] must be a JSON object");
    expect(t.store.listCoupons()).toEqual([]); // the first, valid one was rolled back with the rest
  });

  it.fails("BUG-46: a malformed tax rate is refused with a 400 naming the field", async () => {
    const t = useBilling({ start: START });
    const api = await serveApi(t);
    for (const rate of [{ name: "Huge", country: "*", percentPpm: 5_000_000, active: true }, { name: "Nowhere", percentPpm: 1000, active: true }]) {
      const r = await api("POST", "/v1/catalog", { version: 1, plans: [], taxRates: [rate] });
      expect(r.status, rate.name).toBe(400);
    }
  });

  it("BUG-46, current behaviour: 500% tax is imported and charged; a rate without a country is a 500, one without a region never applies", async () => {
    const t = useBilling({ start: START });
    const api = await serveApi(t);
    const ok = await api("POST", "/v1/catalog", { version: 1, plans: [], taxRates: [{ name: "Huge", country: "*", region: null, percentPpm: 5_000_000, inclusive: false, active: true }] });
    expect(ok.body).toMatchObject({ taxRates: 1 });
    const { invoice } = await t.subscribe({ customer: { country: "DE" }, plan: { pricing: { model: "flat", amount: 1000 } } });
    expect([invoice!.taxExclusive, invoice!.total]).toEqual([5000, 6000]);
    const crash = await api("POST", "/v1/catalog", { version: 1, plans: [], taxRates: [{ name: "Nowhere", percentPpm: 1000, active: true }] });
    expect(crash.status).toBe(500);
    // A rate without a region key is stored, and silently never applies (its region is undefined, not null).
    const t2 = useBilling({ start: START });
    importCatalog(t2.ctx, { version: 1, plans: [], taxRates: [{ name: "No region", country: "*", percentPpm: 100_000, inclusive: false, active: true }] });
    const second = await t2.subscribe({ customer: { country: "DE" }, plan: { pricing: { model: "flat", amount: 1000 } } });
    expect(second.invoice!.taxExclusive).toBe(0);
  });
});
