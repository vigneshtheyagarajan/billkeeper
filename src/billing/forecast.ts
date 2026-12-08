import { ValidationError } from "../util/errors.js";
import { DEFAULT_FORECAST_MONTHS, MAX_FORECAST_MONTHS, MIN_FORECAST_MONTHS, type ForecastInput, type MrrForecast, type OpenInvoiceState, forecastMrr } from "../core/forecast.js";
import { isSupportedCurrency } from "../core/money.js";
import type { Subscription } from "../core/subscription.js";
import type { Ctx } from "./context.js";

/**
 * The MRR forecast as the HTTP API and the command line serve it (docs/mrr-forecast.md): the query, and loading what
 * the pure forecast needs from the store. Read-only: nothing is written, no event is emitted.
 */

export const FORECAST_QUERY_PARAMS = ["months", "currency"] as const;

export interface ForecastQuery {
  readonly months: number;
  /** Upper-case ISO code, or null for every currency. */
  readonly currency: string | null;
}

/**
 * Read and check the forecast query. `get` returns a parameter's raw value or null; `names` are all the names given
 * (a name given twice appears twice and is refused, as is a name this query does not have).
 */
export function parseForecastQuery(get: (name: string) => string | null, names: readonly string[]): ForecastQuery {
  const unknown = [...new Set(names.filter((n) => !(FORECAST_QUERY_PARAMS as readonly string[]).includes(n)))];
  if (unknown.length > 0) {
    throw new ValidationError(`unknown query parameter${unknown.length > 1 ? "s" : ""}: ${unknown.map((n) => n.slice(0, 40)).join(", ").slice(0, 200)}`, { unknown: unknown.slice(0, 10).map((n) => n.slice(0, 40)), allowed: [...FORECAST_QUERY_PARAMS] });
  }
  const twice = names.filter((n, i) => names.indexOf(n) !== i);
  if (twice.length > 0) throw new ValidationError(`${twice[0]} is given more than once`);
  const rawMonths = get("months");
  let months = DEFAULT_FORECAST_MONTHS;
  if (rawMonths !== null) {
    months = /^[0-9]{1,3}$/.test(rawMonths) ? Number(rawMonths) : NaN;
    if (!(months >= MIN_FORECAST_MONTHS && months <= MAX_FORECAST_MONTHS)) {
      throw new ValidationError(`months must be a whole number from ${MIN_FORECAST_MONTHS} to ${MAX_FORECAST_MONTHS}`, { given: rawMonths.slice(0, 20) });
    }
  }
  const rawCurrency = get("currency");
  let currency: string | null = null;
  if (rawCurrency !== null) {
    const code = rawCurrency.toUpperCase();
    if (!/^[A-Z]{3}$/.test(code) || !isSupportedCurrency(code)) {
      throw new ValidationError("currency must be the three-letter code of a supported currency (GET /v1/currencies)", { given: rawCurrency.slice(0, 20) });
    }
    currency = code;
  }
  return { months, currency };
}

/** Forecast the MRR report from the stored state at the engine's current time. */
export function mrrForecast(ctx: Ctx, q: ForecastQuery): MrrForecast {
  // Every read comes from one snapshot (a read transaction): other processes keep writing meanwhile, unblocked, and
  // cannot make the forecast see a subscription before a change and its scheduled changes after it.
  const input = ctx.store.read(() => loadInput(ctx, q));
  return forecastMrr(input);
}

function loadInput(ctx: Ctx, q: ForecastQuery): ForecastInput {
  const { store } = ctx;
  const subscriptions: Subscription[] = [];
  for (let after: string | null = null; ; ) {
    const page = store.listSubscriptions(null, 500, after);
    for (const s of page.items) if (s.status !== "canceled") subscriptions.push(s);
    if (page.next === null) break;
    after = page.next;
  }
  const openInvoices: OpenInvoiceState[] = [];
  for (let after: string | null = null; ; ) {
    const page = store.listInvoices("open", 500, after);
    for (const i of page.items) {
      if (i.subscriptionId === null) continue;
      openInvoices.push({ id: i.id, subscriptionId: i.subscriptionId, attemptCount: i.attemptCount, nextAttemptAt: i.nextAttemptAt, remaining: i.amountDue - i.amountPaid, createdAt: i.createdAt });
    }
    if (page.next === null) break;
    after = page.next;
  }
  return {
    now: ctx.clock.now(),
    months: q.months,
    subscriptions,
    pending: store.allPendingScheduledChanges(),
    plans: store.listPlans(),
    coupons: store.listCoupons(),
    openInvoices,
    dunning: store.dunningPolicy(),
    currency: q.currency,
  };
}
