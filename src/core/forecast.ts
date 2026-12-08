import { StateError } from "../util/errors.js";
import { type Coupon } from "./discounts.js";
import { type DunningPolicy, afterFailure } from "./dunning.js";
import type { Plan } from "./plans.js";
import { chargeFor, monthlyEquivalent } from "./pricing.js";
import {
  type ChangeCatalog,
  type ScheduledChange,
  type SettledChange,
  applyDueChanges,
  detachFromMovedRenewal,
  dueAtFor,
  releaseHeldChanges,
} from "./schedule.js";
import { type Subscription, cancelNow, dueAt, endTrial, markPaid, markPastDue, markUnpaid, pause, renew, resume } from "./subscription.js";

/**
 * The MRR forecast (docs/mrr-forecast.md): what the MRR report will say on the first of each of the next months if
 * nothing happens but what is already known — renewals, trial ends, resumes, scheduled changes and cancellations, and
 * the dunning of invoices that are already failing. Pure: no clock, no storage. The subscriptions are moved forward
 * with the same core functions the billing run uses (applyDueChanges, endTrial, renew, resume, ...), in the same
 * order the run would use, so the forecast and the run cannot disagree about what a change does.
 */

// ------------------------------------------------------------------ limits

export const MIN_FORECAST_MONTHS = 1;
export const MAX_FORECAST_MONTHS = 24;
export const DEFAULT_FORECAST_MONTHS = 12;

// ------------------------------------------------------------ contribution

/** What one subscription adds to the MRR report: its recurring list price, as a monthly equivalent. */
export interface Contribution {
  readonly currency: string;
  /** Minor units per month, rounded half-up once for this subscription. */
  readonly amount: number;
  readonly pastDue: boolean;
}

/**
 * The one definition of "MRR of a subscription", shared by the MRR report and the forecast: active and past-due
 * subscriptions count (past due ones until dunning ends them); trialing, paused, unpaid and canceled ones do not.
 * The amount is the plan's recurring price for the quantity, before coupons and exclusive tax, without usage,
 * converted to a month (see monthlyEquivalent) and rounded once per subscription. Null when it does not count.
 */
export function mrrContribution(sub: Subscription, plan: Plan | undefined): Contribution | null {
  if (sub.status !== "active" && sub.status !== "past_due") return null;
  if (!plan) return null;
  const price = chargeFor(plan.pricing, sub.quantity, plan.currency).amount.amount;
  return { currency: plan.currency, amount: monthlyEquivalent(price, plan.interval), pastDue: sub.status === "past_due" };
}

/**
 * a + b, or a clean error when the result is past 2^53 (where sums of whole numbers stop being exact). MRR totals of
 * many subscriptions at the largest prices can get there; a wrong total is never returned.
 */
export function exactSum(a: number, b: number, what = "an MRR total"): number {
  const r = a + b;
  if (!Number.isSafeInteger(r)) throw new StateError(`${what} is too large to report exactly (more than ${Number.MAX_SAFE_INTEGER} minor units)`);
  return r;
}

// ----------------------------------------------------------------- points

/** The instants the forecast reports on: 00:00 UTC on the first of each of the `months` calendar months after `now`'s. */
export function forecastPoints(now: number, months: number): number[] {
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  return Array.from({ length: months }, (_, i) => Date.UTC(y, m + i + 1, 1));
}

/** "2025-03" for an instant in March 2025 (UTC). */
export function monthLabel(t: number): string {
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

// ------------------------------------------------------------- movements

export interface Movements {
  /** From not counting (or 0) to more than 0: a trial converting, a paused subscription resuming. Never negative. */
  new: number;
  /** A subscription that kept counting went up (plan or quantity). Never negative. */
  expansion: number;
  /** A subscription that kept counting went down, but not to 0. Never positive. */
  contraction: number;
  /** From more than 0 to not counting (or 0): canceled, paused, unpaid after dunning, a free plan. Never positive. */
  churn: number;
}

/**
 * Classify one subscription's move between two snapshots into `into` (per currency). Only the net difference between
 * the two snapshots is seen: a subscription that starts and ends inside the same month moves nothing.
 */
export function classify(before: Contribution | null, after: Contribution | null, into: (currency: string) => Movements): void {
  const b = before?.amount ?? 0;
  const a = after?.amount ?? 0;
  if (before && after && before.currency !== after.currency) {
    // Cannot happen (a subscription never changes currency); kept exact anyway: leave one currency, join the other.
    if (b > 0) into(before.currency).churn = exactSum(into(before.currency).churn, -b);
    if (a > 0) into(after.currency).new = exactSum(into(after.currency).new, a);
    return;
  }
  if (a === b) return;
  const currency = (after ?? before)?.currency as string;
  const m = into(currency);
  if (b === 0) m.new = exactSum(m.new, a);
  else if (a === 0) m.churn = exactSum(m.churn, -b);
  else if (a > b) m.expansion = exactSum(m.expansion, a - b);
  else m.contraction = exactSum(m.contraction, a - b);
}

// ------------------------------------------------------------------ input

/** An open invoice of a live subscription, as far as the forecast cares. */
export interface OpenInvoiceState {
  readonly id: string;
  readonly subscriptionId: string;
  readonly attemptCount: number;
  readonly nextAttemptAt: number | null;
  /** amountDue - amountPaid. An open invoice with nothing left to pay is never charged (the run skips it). */
  readonly remaining: number;
  readonly createdAt: number;
}

export interface ForecastInput {
  readonly now: number;
  readonly months: number;
  /** Every subscription; canceled ones are ignored. */
  readonly subscriptions: readonly Subscription[];
  /** Pending scheduled changes (others are ignored). */
  readonly pending: readonly ScheduledChange[];
  readonly plans: readonly Plan[];
  readonly coupons: readonly Coupon[];
  /** Open invoices (others are ignored). */
  readonly openInvoices: readonly OpenInvoiceState[];
  readonly dunning: DunningPolicy;
  /** Only this currency in the result (it is listed even when nothing is billed in it). null = every currency seen. */
  readonly currency?: string | null;
}

// ----------------------------------------------------------------- output

export interface ForecastMonth {
  /** "YYYY-MM": the month whose first day (00:00 UTC) this row is as of. */
  readonly month: string;
  /** That instant (UTC ms). Everything the billing run does at exactly this instant is included. */
  readonly at: number;
  readonly opening: number;
  readonly new: number;
  readonly expansion: number;
  readonly contraction: number;
  readonly churn: number;
  /** opening + new + expansion + contraction + churn. What the MRR report will say at `at`. */
  readonly closing: number;
  /** The part of closing from past-due subscriptions (still counted, but being dunned). */
  readonly atRisk: number;
  /** Subscriptions counted in closing. */
  readonly subscriptions: number;
}

export interface CurrencyForecast {
  readonly currency: string;
  /** The MRR now: the report's figure for this currency. */
  readonly opening: number;
  readonly subscriptions: number;
  readonly months: readonly ForecastMonth[];
}

export interface MrrForecast {
  /** The instant the forecast starts from. */
  readonly asOf: number;
  readonly months: number;
  /** Sorted by currency code. No conversion between currencies. */
  readonly currencies: readonly CurrencyForecast[];
}

// ------------------------------------------------------------- simulation

/**
 * Nothing the billing run does to this subscription can change what it counts for (given it has no open invoice):
 * an active one with nothing scheduled and no cancellation only renews, at the same price; one with nothing due never
 * moves at all.
 */
function isSteady(s: Subscription, pending: readonly ScheduledChange[]): boolean {
  return (s.status === "active" && !s.cancelAtPeriodEnd && pending.length === 0) || dueAtFor(s, pending) === null;
}

/** A binary min-heap of (time, id), ordered by time then id: the billing run's order (due_at, id). */
class Queue {
  private readonly items: Array<{ t: number; id: string }> = [];

  private less(a: { t: number; id: string }, b: { t: number; id: string }): boolean {
    return a.t < b.t || (a.t === b.t && a.id < b.id);
  }

  push(t: number, id: string): void {
    const xs = this.items;
    xs.push({ t, id });
    let i = xs.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(xs[i]!, xs[p]!)) break;
      [xs[i], xs[p]] = [xs[p]!, xs[i]!];
      i = p;
    }
  }

  peek(): { t: number; id: string } | undefined {
    return this.items[0];
  }

  pop(): { t: number; id: string } | undefined {
    const xs = this.items;
    const top = xs[0];
    const last = xs.pop();
    if (xs.length > 0 && last) {
      xs[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < xs.length && this.less(xs[l]!, xs[m]!)) m = l;
        if (r < xs.length && this.less(xs[r]!, xs[m]!)) m = r;
        if (m === i) break;
        [xs[i], xs[m]] = [xs[m]!, xs[i]!];
        i = m;
      }
    }
    return top;
  }
}

interface SimInvoice {
  readonly id: string;
  readonly subscriptionId: string;
  readonly createdAt: number;
  attemptCount: number;
  nextAttemptAt: number | null;
  /**
   * "unattempted": charged (and paid) by the first collection; "retrying": fails at each retry; "frozen": stays open,
   * never charged (nothing left to pay, no retry scheduled, or its last retry cannot be recorded); "closed": paid or
   * given up.
   */
  state: "unattempted" | "retrying" | "frozen" | "closed";
}

/** A subscription's working state inside one step; committed only if the step completes (the run's transaction). */
interface Tx {
  sub: Subscription;
  pending: readonly ScheduledChange[];
  bumps: string[];
}

class Simulation {
  /** Subscriptions whose MRR can move. The others ("steady") contribute the same amount at every point. */
  readonly subs = new Map<string, Subscription>();
  private readonly pending = new Map<string, readonly ScheduledChange[]>();
  private readonly plans: Map<string, Plan>;
  private readonly coupons: Map<string, Coupon>;
  private readonly invoicesOf = new Map<string, SimInvoice[]>();
  private readonly invoices = new Map<string, SimInvoice>();
  private readonly due = new Map<string, number>();
  private readonly queue = new Queue();
  private readonly retries = new Queue();
  private unattempted: SimInvoice[] = [];
  private readonly frozen = new Set<string>();
  /** Subscriptions written since the last takeMoved(). */
  private moved = new Set<string>();
  readonly steady: Subscription[] = [];
  readonly catalog: ChangeCatalog;

  constructor(private readonly input: ForecastInput) {
    this.plans = new Map(input.plans.map((p) => [p.id, p]));
    this.coupons = new Map(input.coupons.map((c) => [c.id, c]));
    this.catalog = { plan: (id) => this.plans.get(id), coupon: (id) => this.coupons.get(id) };
    const pendingBySub = new Map<string, ScheduledChange[]>();
    for (const c of input.pending) {
      if (c.status !== "pending") continue;
      const list = pendingBySub.get(c.subscriptionId) ?? [];
      list.push(c);
      pendingBySub.set(c.subscriptionId, list);
    }
    const live = new Map<string, Subscription>();
    for (const s of input.subscriptions) if (s.status !== "canceled") live.set(s.id, s);
    for (const inv of input.openInvoices) {
      if (!live.has(inv.subscriptionId)) continue;
      const state: SimInvoice["state"] =
        inv.remaining <= 0 ? "frozen" : inv.nextAttemptAt !== null ? "retrying" : inv.attemptCount === 0 ? "unattempted" : "frozen";
      const s: SimInvoice = { id: inv.id, subscriptionId: inv.subscriptionId, createdAt: inv.createdAt, attemptCount: inv.attemptCount, nextAttemptAt: inv.nextAttemptAt, state };
      this.invoices.set(s.id, s);
      this.invoicesOf.set(s.subscriptionId, [...(this.invoicesOf.get(s.subscriptionId) ?? []), s]);
      if (state === "retrying") this.retries.push(s.nextAttemptAt as number, s.id);
      if (state === "unattempted") this.unattempted.push(s);
    }
    this.unattempted.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const s of live.values()) {
      const pending = pendingBySub.get(s.id) ?? [];
      const hasInvoices = this.invoicesOf.has(s.id);
      // Steady: nothing the run does will ever change what it counts for. Renewals of an active subscription with no
      // scheduled change and no cancellation keep its price; a subscription with nothing due never moves.
      const steady = !hasInvoices && isSteady(s, pending);
      if (steady) {
        this.steady.push(s);
        continue;
      }
      this.subs.set(s.id, s);
      this.pending.set(s.id, pending);
      this.schedule(s.id);
    }
  }

  /** The ids of the subscriptions written since the last call (they may or may not count differently now). */
  takeMoved(): Set<string> {
    const out = this.moved;
    this.moved = new Set();
    return out;
  }

  private put(sub: Subscription): void {
    if (this.subs.get(sub.id) === sub) return;
    this.subs.set(sub.id, sub);
    this.moved.add(sub.id);
  }

  plan(id: string): Plan {
    const p = this.plans.get(id);
    if (!p) throw new Error(`plan ${id} not found`);
    return p;
  }

  /**
   * (Re)compute a subscription's due time, exactly as the store computes `due_at`. A subscription that has become
   * steady (active, nothing scheduled, no cancellation, no open invoice) is not scheduled any more: its renewals would
   * not change anything the forecast reports.
   */
  private schedule(id: string): void {
    const sub = this.subs.get(id);
    const pending = this.pending.get(id) ?? [];
    const t = sub && !this.frozen.has(id) ? dueAtFor(sub, pending) : null;
    const steady = sub !== undefined && sub.status === "active" && !sub.cancelAtPeriodEnd && pending.length === 0 && (!this.invoicesOf.has(id) || this.openInvoices(id).length === 0);
    if (t === null || steady) this.due.delete(id);
    else if (this.due.get(id) !== t) {
      this.due.set(id, t);
      this.queue.push(t, id);
    }
  }

  /** The earliest instant something happens, or null. */
  nextInstant(): number | null {
    for (;;) {
      const top = this.queue.peek();
      if (top && this.due.get(top.id) !== top.t) {
        this.queue.pop();
        continue;
      }
      const retry = this.retries.peek();
      const inv = retry ? this.invoices.get(retry.id) : undefined;
      if (retry && (inv?.state !== "retrying" || inv.nextAttemptAt !== retry.t)) {
        this.retries.pop();
        continue;
      }
      if (!top && !retry) return null;
      return Math.min(top?.t ?? Infinity, retry?.t ?? Infinity);
    }
  }

  /** What the billing run does at `t` (one or more runs at the same instant, until nothing more happens). */
  runAt(t: number): void {
    for (let i = 0; i < 10; i++) {
      this.rounds(t);
      if (!this.collect(t)) break;
    }
    // Anything still due is stuck (the run would fail on it every time): freeze it so time can move on.
    for (;;) {
      const top = this.queue.peek();
      if (!top || top.t > t) break;
      this.queue.pop();
      if (this.due.get(top.id) !== top.t) continue;
      this.frozen.add(top.id);
      this.due.delete(top.id);
    }
  }

  /** runDue's loop: every subscription due by `t`, in (due_at, id) order, one step each, round after round. */
  private rounds(t: number): void {
    for (let round = 0; round < 1000; round++) {
      const batch: Array<{ t: number; id: string }> = [];
      const seen = new Set<string>();
      for (;;) {
        const top = this.queue.peek();
        if (!top || top.t > t) break;
        this.queue.pop();
        if (this.due.get(top.id) !== top.t || seen.has(top.id)) continue;
        seen.add(top.id);
        batch.push(top);
      }
      if (batch.length === 0) return;
      let progressed = false;
      for (const { id } of batch) {
        this.due.delete(id);
        const advanced = this.step(id, t);
        if (advanced) progressed = true;
        else this.frozen.add(id);
        this.schedule(id);
      }
      if (!progressed) return;
    }
  }

  /** One advanceOne, as a transaction: on any error nothing of it is kept and the subscription is frozen. */
  private step(id: string, now: number): boolean {
    const tx: Tx = { sub: this.subs.get(id) as Subscription, pending: this.pending.get(id) ?? [], bumps: [] };
    try {
      const advanced = this.advanceOne(tx, now);
      this.put(tx.sub);
      this.pending.set(id, tx.pending);
      return advanced;
    } catch {
      for (const c of tx.bumps) this.bump(c, -1);
      return false;
    }
  }

  private bump(couponId: string, by: number): void {
    const c = this.coupons.get(couponId);
    if (c) this.coupons.set(couponId, { ...c, redeemedCount: c.redeemedCount + by });
  }

  /** The coupon bookkeeping the run does when it records settled changes (src/billing/scheduled.ts, record). */
  private settle(tx: Tx, settled: readonly SettledChange[]): void {
    for (const s of settled) {
      if (s.change.status !== "applied" || s.change.action.type !== "update") continue;
      if (s.after.couponId !== s.before.couponId && s.after.couponId !== null) {
        this.bump(s.after.couponId, 1);
        tx.bumps.push(s.after.couponId);
      }
    }
  }

  private applyChanges(tx: Tx, now: number): number {
    if (tx.pending.length === 0) return 0;
    const r = applyDueChanges(tx.sub, tx.pending, this.catalog, now);
    tx.sub = r.subscription;
    tx.pending = r.pending;
    this.settle(tx, r.settled);
    return r.settled.length;
  }

  /** src/billing/run.ts advanceOne, without the invoices (every new charge is assumed to be paid). */
  private advanceOne(tx: Tx, now: number): boolean {
    const settled = this.applyChanges(tx, now);
    const due = dueAt(tx.sub, now);
    if (due === null) return settled > 0;
    if (due === "resume") {
      this.resume(tx, now);
      return true;
    }
    const plan = this.plan(tx.sub.planId);
    const adv = due === "trial_end" ? endTrial(tx.sub, plan) : renew(tx.sub, plan);
    tx.sub = adv.subscription;
    if (tx.sub.status === "canceled") tx.pending = [];
    return true;
  }

  /** src/billing/run.ts resumeInTx. */
  private resume(tx: Tx, now: number): void {
    this.applyChanges(tx, now);
    if (tx.sub.status === "canceled") return;
    if (tx.sub.status === "paused" && tx.pending.length > 0) {
      const r = releaseHeldChanges(tx.sub, tx.pending, this.catalog, now);
      tx.sub = r.subscription;
      tx.pending = r.pending;
      this.settle(tx, r.settled);
    }
    tx.sub = resume(tx.sub, this.plan(tx.sub.planId), now).subscription;
    if (tx.pending.length > 0) {
      const r = detachFromMovedRenewal(tx.sub, tx.pending, now);
      tx.sub = r.subscription;
      tx.pending = r.pending;
    }
  }

  /**
   * collectDue at `t`: invoices never charged are paid (assumption: new charges succeed); invoices already being
   * retried fail again at each retry (assumption: what is failing keeps failing) until dunning gives up. Returns
   * whether any invoice moved.
   */
  private collect(t: number): boolean {
    let moved = false;
    const first = this.unattempted;
    this.unattempted = [];
    for (const inv of first) {
      inv.state = "closed";
      moved = true;
      const sub = this.subs.get(inv.subscriptionId);
      if (!sub || (sub.status !== "past_due" && sub.status !== "unpaid")) continue;
      if (this.openInvoices(sub.id).length > 0) continue;
      this.put(markPaid(sub));
      this.schedule(sub.id);
    }
    const due: SimInvoice[] = [];
    for (;;) {
      const top = this.retries.peek();
      if (!top || top.t > t) break;
      this.retries.pop();
      const inv = this.invoices.get(top.id);
      if (inv && inv.state === "retrying" && inv.nextAttemptAt === top.t) due.push(inv);
    }
    for (const inv of due) {
      moved = true;
      const attempt = inv.attemptCount + 1;
      const decision = afterFailure(this.input.dunning, attempt, "soft", t);
      const sub = this.subs.get(inv.subscriptionId);
      if (decision.action === "retry") {
        inv.attemptCount = attempt;
        inv.nextAttemptAt = decision.at;
        this.retries.push(decision.at, inv.id);
        if (sub && (sub.status === "active" || sub.status === "trialing")) {
          this.put(markPastDue(sub));
          this.schedule(sub.id);
        }
        continue;
      }
      if (!sub || sub.status === "canceled") {
        inv.state = "closed";
        continue;
      }
      try {
        let next = sub;
        if (decision.final === "cancel") {
          next = cancelNow(sub, t, "payment failed");
          this.pending.set(sub.id, []);
        } else if (decision.final === "pause") {
          if (sub.status !== "paused" && sub.status !== "unpaid") next = pause(sub, t, null);
        } else if (sub.status !== "paused") {
          next = markUnpaid(sub);
        }
        inv.state = "closed";
        this.put(next);
        this.schedule(sub.id);
      } catch {
        // The run's transaction fails the same way at every retry; the invoice stays open and nothing changes.
        inv.state = "frozen";
      }
    }
    return moved;
  }

  private openInvoices(subId: string): SimInvoice[] {
    return (this.invoicesOf.get(subId) ?? []).filter((i) => i.state !== "closed");
  }
}

// ------------------------------------------------------------- the forecast

type Totals = Map<string, { amount: number; count: number; atRisk: number }>;

function addTo(t: Totals, c: Contribution | null, sign: 1 | -1): void {
  if (!c) return;
  let row = t.get(c.currency);
  if (!row) t.set(c.currency, (row = { amount: 0, count: 0, atRisk: 0 }));
  row.amount = exactSum(row.amount, sign * c.amount);
  row.count += sign;
  if (c.pastDue) row.atRisk = exactSum(row.atRisk, sign * c.amount);
}

/**
 * Forecast the MRR report on the first of each of the next `months` months. Row 1 opens with the MRR now; each row's
 * closing is the report's figure at its instant, under the assumptions in docs/mrr-forecast.md.
 */
export function forecastMrr(input: ForecastInput): MrrForecast {
  if (!Number.isInteger(input.months) || input.months < MIN_FORECAST_MONTHS || input.months > MAX_FORECAST_MONTHS) {
    throw new RangeError(`months must be a whole number from ${MIN_FORECAST_MONTHS} to ${MAX_FORECAST_MONTHS}`);
  }
  const sim = new Simulation(input);
  const plans = new Map(input.plans.map((p) => [p.id, p]));

  // Contributions depend only on (plan, quantity) and status: cache the price part.
  const priceCache = new Map<string, Map<number, Contribution | null>>();
  const contribution = (s: Subscription): Contribution | null => {
    if (s.status !== "active" && s.status !== "past_due") return null;
    let byQuantity = priceCache.get(s.planId);
    if (!byQuantity) priceCache.set(s.planId, (byQuantity = new Map()));
    let c = byQuantity.get(s.quantity);
    if (c === undefined) {
      c = mrrContribution({ ...s, status: "active" }, plans.get(s.planId));
      byQuantity.set(s.quantity, c);
    }
    return c === null ? null : s.status === "past_due" ? { ...c, pastDue: true } : c;
  };

  // The running totals, kept up to date from the subscriptions that moved since the last point (steady ones never do).
  const running: Totals = new Map();
  for (const s of sim.steady) addTo(running, contribution(s), 1);
  const current = new Map<string, Contribution | null>();
  for (const [id, s] of sim.subs) {
    const c = contribution(s);
    current.set(id, c);
    addTo(running, c, 1);
  }
  const copy = (t: Totals): Totals => new Map([...t].map(([k, v]) => [k, { ...v }]));
  const totals: Totals[] = [copy(running)];
  const moves: Array<Map<string, Movements>> = [];

  const points = forecastPoints(input.now, input.months);
  sim.runAt(input.now);
  let i = 0;
  while (i < points.length) {
    const p = points[i] as number;
    const next = sim.nextInstant();
    if (next !== null && next <= p) {
      sim.runAt(Math.max(next, input.now));
      continue;
    }
    // A point: classify each subscription that moved since the previous one, by its net move between the two.
    const m = new Map<string, Movements>();
    const into = (currency: string): Movements => {
      let x = m.get(currency);
      if (!x) m.set(currency, (x = { new: 0, expansion: 0, contraction: 0, churn: 0 }));
      return x;
    };
    for (const id of sim.takeMoved()) {
      const before = current.get(id) ?? null;
      const after = contribution(sim.subs.get(id) as Subscription);
      classify(before, after, into);
      addTo(running, before, -1);
      addTo(running, after, 1);
      current.set(id, after);
    }
    totals.push(copy(running));
    moves.push(m);
    i += 1;
  }

  const seen = new Set<string>();
  for (const t of totals) for (const c of t.keys()) seen.add(c);
  for (const m of moves) for (const c of m.keys()) seen.add(c);
  const wanted = input.currency ? [input.currency] : [...seen].sort();

  const currencies = wanted.map((currency): CurrencyForecast => {
    const rows: ForecastMonth[] = points.map((at, k) => {
      const open = totals[k]?.get(currency);
      const close = totals[k + 1]?.get(currency);
      const mv = moves[k]?.get(currency) ?? { new: 0, expansion: 0, contraction: 0, churn: 0 };
      return {
        month: monthLabel(at),
        at,
        opening: open?.amount ?? 0,
        new: mv.new,
        expansion: mv.expansion,
        contraction: mv.contraction,
        churn: mv.churn,
        closing: close?.amount ?? 0,
        atRisk: close?.atRisk ?? 0,
        subscriptions: close?.count ?? 0,
      };
    });
    const now = totals[0]?.get(currency);
    return { currency, opening: now?.amount ?? 0, subscriptions: now?.count ?? 0, months: rows };
  });
  return { asOf: input.now, months: input.months, currencies };
}
