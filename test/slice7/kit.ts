import { expect } from "vitest";
import { Billing } from "../../src/billing/engine.js";
import { mrrForecast } from "../../src/billing/forecast.js";
import { mrrReport } from "../../src/billing/reports.js";
import { type Contribution, type MrrForecast, type Movements, classify, mrrContribution } from "../../src/core/forecast.js";
import type { ChargeRequest, ChargeResult, PaymentGateway, RefundRequest, RefundResult } from "../../src/gateway/gateway.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";

/** Shared set-up for the slice 7 (MRR forecast) tests. */

export function generator(seed: number) {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] as T, chance: (p: number) => next() < p };
}

/**
 * Outside a forecast window, customers in `declined` fail every charge and customers in `throwing` get no answer at
 * all (the invoice stays open, never attempted). In a forecast window, exactly the invoices in `failing` fail (the ones
 * the forecast assumes keep failing) and everything else is paid.
 */
export class ScriptedGateway implements PaymentGateway {
  mode: "random" | "forecast" = "random";
  readonly declined = new Set<string>();
  readonly throwing = new Set<string>();
  failing = new Set<string>();
  private readonly byKey = new Map<string, ChargeResult>();
  private n = 0;

  async charge(req: ChargeRequest): Promise<ChargeResult> {
    const seen = this.byKey.get(req.idempotencyKey);
    if (seen) return seen;
    if (this.mode === "random" && this.throwing.has(req.customerId)) throw new Error("gateway timeout");
    const invoiceId = req.idempotencyKey.split(":")[0] as string;
    const fail = this.mode === "forecast" ? this.failing.has(invoiceId) : this.declined.has(req.customerId);
    this.n += 1;
    const ref = `ch_test_${this.n}`;
    const result: ChargeResult = fail ? { ok: false, code: "insufficient_funds", message: "declined", ref } : { ok: true, ref };
    this.byKey.set(req.idempotencyKey, result);
    return result;
  }

  async refund(_req: RefundRequest): Promise<RefundResult> {
    this.n += 1;
    return { ok: true, ref: `re_test_${this.n}` };
  }
}

export function engine(start: number) {
  const clock = new ManualClock(start);
  const gateway = new ScriptedGateway();
  const billing = new Billing(Store.open(), gateway, clock);
  return { clock, gateway, billing, store: billing.store };
}

export type Engine = ReturnType<typeof engine>;

/** The billing run at `t`, repeated while collecting moved something (a reactivated subscription may be due again). */
export async function runAt(e: Engine, t: number): Promise<void> {
  e.clock.set(t);
  for (let k = 0; k < 10; k++) {
    const run = await e.billing.runDue();
    expect(run.errors).toEqual([]);
    if (!run.collected.some((c) => c.outcome === "paid" || c.outcome === "retry_scheduled" || c.outcome === "gave_up")) break;
  }
}

/** The next instant after `t` at which the billing run has something to do: a due subscription or a retry. */
export function nextInstant(e: Engine, t: number): number | null {
  const a = e.store.db.get("SELECT MIN(due_at) AS t FROM subscriptions WHERE due_at IS NOT NULL AND due_at > ?", t)?.["t"];
  const b = e.store.db.get("SELECT MIN(next_attempt_at) AS t FROM invoices WHERE status = 'open' AND next_attempt_at IS NOT NULL AND next_attempt_at > ?", t)?.["t"];
  const xs = [a, b].filter((x) => x !== null && x !== undefined).map(Number);
  return xs.length ? Math.min(...xs) : null;
}

/** What every subscription counts for in the MRR report right now. */
export function snapshot(e: Engine): Map<string, Contribution | null> {
  const plans = new Map(e.store.listPlans().map((p) => [p.id, p]));
  const out = new Map<string, Contribution | null>();
  for (const row of e.store.db.all("SELECT data FROM subscriptions ORDER BY id")) {
    const s = JSON.parse(String(row["data"]));
    out.set(s.id, mrrContribution(s, plans.get(s.planId)));
  }
  return out;
}

export function totals(snap: Map<string, Contribution | null>) {
  const t = new Map<string, { amount: number; count: number; atRisk: number }>();
  for (const c of snap.values()) {
    if (!c) continue;
    const row = t.get(c.currency) ?? { amount: 0, count: 0, atRisk: 0 };
    row.amount += c.amount;
    row.count += 1;
    if (c.pastDue) row.atRisk += c.amount;
    t.set(c.currency, row);
  }
  return t;
}

export interface WindowResult {
  readonly forecast: MrrForecast;
  /** Rows compared (one per currency and month). */
  readonly checked: number;
  /** Event types the real run emitted during the window, with counts. */
  readonly events: Map<string, number>;
}

/**
 * Take the forecast now, make the cards behave as it assumes, run the real billing run on time up to each forecast
 * point, and check each row against the real state there: closing (= the MRR report), subscriptions, at-risk MRR and
 * every movement (each subscription's real move between two points, classified), per currency.
 */
export async function checkWindow(e: Engine, months: number, label = ""): Promise<WindowResult> {
  const start = e.clock.now();
  const forecast = mrrForecast(e.billing.ctx, { months, currency: null });
  const report = mrrReport(e.billing.ctx);
  for (const c of forecast.currencies) expect(c.opening, `opening ${c.currency}`).toBe(report.mrr[c.currency] ?? 0);
  expect(Object.keys(report.mrr).filter((c) => !forecast.currencies.some((f) => f.currency === c))).toEqual([]);

  const mode = e.gateway.mode;
  e.gateway.mode = "forecast";
  e.gateway.failing = new Set(e.store.db.all("SELECT id FROM invoices WHERE status = 'open' AND next_attempt_at IS NOT NULL").map((x) => String(x["id"])));
  let before = snapshot(e);
  const firstSeq = e.store.lastEventSeq();
  await runAt(e, start);
  let t = start;
  let checked = 0;
  const d = new Date(start);
  for (let i = 0; i < months; i++) {
    const point = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + i + 1, 1);
    for (;;) {
      const next = nextInstant(e, t);
      if (next === null || next > point) break;
      await runAt(e, next);
      t = next;
    }
    if (t < point) {
      e.clock.set(point);
      t = point;
    }
    const after = snapshot(e);
    const tot = totals(after);
    const now = mrrReport(e.billing.ctx);
    const moves = new Map<string, Movements>();
    const into = (c: string): Movements => {
      let m = moves.get(c);
      if (!m) moves.set(c, (m = { new: 0, expansion: 0, contraction: 0, churn: 0 }));
      return m;
    };
    for (const [id, b] of before) classify(b, after.get(id) ?? null, into);
    for (const [id, a] of after) if (!before.has(id) && a) throw new Error(`subscription ${id} appeared during a forecast window`);
    for (const c of forecast.currencies) {
      const row = c.months[i]!;
      expect(row.at).toBe(point);
      const real = tot.get(c.currency) ?? { amount: 0, count: 0, atRisk: 0 };
      const mv = moves.get(c.currency) ?? { new: 0, expansion: 0, contraction: 0, churn: 0 };
      const want = { closing: real.amount, subscriptions: real.count, atRisk: real.atRisk, new: mv.new, expansion: mv.expansion, contraction: mv.contraction, churn: mv.churn };
      const got = { closing: row.closing, subscriptions: row.subscriptions, atRisk: row.atRisk, new: row.new, expansion: row.expansion, contraction: row.contraction, churn: row.churn };
      expect(got, `${label} ${c.currency} ${row.month} (window from ${new Date(start).toISOString()})`).toEqual(want);
      expect(row.closing).toBe(now.mrr[c.currency] ?? 0);
      expect(row.opening + row.new + row.expansion + row.contraction + row.churn).toBe(row.closing);
      checked += 1;
    }
    expect([...tot.keys()].filter((c) => !forecast.currencies.some((f) => f.currency === c)), "currencies missing from the forecast").toEqual([]);
    before = after;
  }
  const events = new Map<string, number>();
  for (const ev of e.store.listEvents(firstSeq, 1_000_000)) events.set(ev.type, (events.get(ev.type) ?? 0) + 1);
  e.gateway.mode = mode;
  return { forecast, checked, events };
}

/** The rows of one currency, as [month, opening, new, expansion, contraction, churn, closing, atRisk, subscriptions]. */
export function rows(f: MrrForecast, currency: string): Array<[string, number, number, number, number, number, number, number, number]> {
  const c = f.currencies.find((x) => x.currency === currency);
  if (!c) throw new Error(`no ${currency} in the forecast`);
  return c.months.map((m) => [m.month, m.opening, m.new, m.expansion, m.contraction, m.churn, m.closing, m.atRisk, m.subscriptions]);
}
