/**
 * Slice 7 helpers for the read side (reports, statements, search, metrics, integrity). Kept next to the slice 7 tests
 * so the shared helpers in test/helpers stay exactly as they were.
 *
 * Everything named `scratch*` recomputes a number from the raw database rows (`SELECT data FROM <table>`), without
 * calling the store's listing functions or the code under test, and with its own pricing and rounding. The reports
 * are then compared with these recomputations.
 */
import { expect } from "vitest";
import type { Invoice } from "../../src/core/invoice.js";
import type { Plan, Pricing, Tier } from "../../src/core/plans.js";
import type { Refund } from "../../src/core/payments.js";
import type { Subscription } from "../../src/core/subscription.js";
import type { Customer } from "../../src/core/customer.js";
import type { Interval } from "../../src/core/time.js";
import type { PaymentGateway } from "../../src/gateway/gateway.js";
import { DAY, type TestBilling, roundRational } from "../helpers/index.js";

type T = TestBilling<PaymentGateway>;
export type ByCurrency = Record<string, number>;

// ---------------------------------------------------------------- raw rows

const parsed = new WeakMap<object, Map<string, { version: number; rows: unknown[] }>>();

/**
 * Every document of a table, parsed. Parsed rows are reused until this connection writes anything again
 * (`total_changes()` moves on every insert, update or delete, even one that is later rolled back), which keeps the
 * randomized test's recounts cheap. Callers must not modify the rows.
 */
export function rows<R>(t: T, table: "invoices" | "subscriptions" | "plans" | "customers" | "payments" | "refunds" | "credit_notes"): R[] {
  const version = Number(t.store.db.get("SELECT total_changes() AS n")?.["n"]);
  const cache = parsed.get(t.store.db) ?? new Map<string, { version: number; rows: unknown[] }>();
  parsed.set(t.store.db, cache);
  const hit = cache.get(table);
  if (hit && hit.version === version) return hit.rows as R[];
  const fresh = t.store.db.all(`SELECT data FROM ${table}`).map((r) => JSON.parse(String(r["data"])) as R);
  cache.set(table, { version, rows: fresh });
  return fresh;
}

const add = (into: ByCurrency, currency: string, amount: number): void => {
  into[currency] = (into[currency] ?? 0) + amount;
};

// ---------------------------------------------------------------- pricing, written out unit by unit

function bandOf(tiers: readonly Tier[], unit: number): number {
  return tiers.findIndex((t) => t.upTo === null || unit <= t.upTo);
}

/** The recurring charge for `qty` units, computed unit by unit (slow and obvious). */
export function priceOf(p: Pricing, qty: number): number {
  switch (p.model) {
    case "flat":
      return p.amount;
    case "per_unit":
      return p.unitAmount * qty;
    case "package":
      return Math.ceil(qty / p.packageSize) * p.packageAmount;
    case "tiered_graduated": {
      let sum = 0;
      const reached = new Set<number>();
      for (let u = 1; u <= qty; u++) {
        const b = bandOf(p.tiers, u);
        const tier = p.tiers[b] as Tier;
        sum += tier.unitAmount;
        if (!reached.has(b)) {
          reached.add(b);
          sum += tier.flatAmount;
        }
      }
      return sum;
    }
    case "tiered_volume": {
      if (qty === 0) return 0;
      const tier = p.tiers[bandOf(p.tiers, qty)] as Tier;
      return tier.unitAmount * qty + tier.flatAmount;
    }
  }
}

/** One month's worth of a price, rounded half-up once: month /count, year /12count, week ×52/12count, day ×365/12count. */
export function monthlyOf(amount: number, interval: Interval): number {
  const [n, d] = { month: [1, 1], year: [1, 12], week: [52, 12], day: [365, 12] }[interval.unit] as [number, number];
  return Number(roundRational(BigInt(amount) * BigInt(n), BigInt(d * interval.count), "half_up"));
}

// ---------------------------------------------------------------- reports from scratch

export interface ScratchMrr {
  readonly mrr: ByCurrency;
  readonly subscriptions: number;
  readonly byPlan: Map<string, { subscriptions: number; mrr: number }>;
}

export function scratchMrr(t: T): ScratchMrr {
  const plans = new Map(rows<Plan>(t, "plans").map((p) => [p.id, p]));
  const mrr: ByCurrency = {};
  const byPlan = new Map<string, { subscriptions: number; mrr: number }>();
  let n = 0;
  for (const s of rows<Subscription>(t, "subscriptions")) {
    if (s.status !== "active" && s.status !== "past_due") continue;
    const plan = plans.get(s.planId);
    if (!plan) continue;
    const m = monthlyOf(priceOf(plan.pricing, s.quantity), plan.interval);
    add(mrr, plan.currency, m);
    n += 1;
    const row = byPlan.get(plan.id) ?? { subscriptions: 0, mrr: 0 };
    row.subscriptions += 1;
    row.mrr += m;
    byPlan.set(plan.id, row);
  }
  return { mrr, subscriptions: n, byPlan };
}

export interface ScratchRevenue {
  invoiced: ByCurrency;
  collected: ByCurrency;
  refunded: ByCurrency;
  tax: ByCurrency;
  discounts: ByCurrency;
  invoices: number;
}

/** What revenueReport promises: numbered, non-void invoices created in [from, to), with every card refund of them. */
export function scratchRevenue(t: T, from: number, to: number): ScratchRevenue {
  const out: ScratchRevenue = { invoiced: {}, collected: {}, refunded: {}, tax: {}, discounts: {}, invoices: 0 };
  const refunds = rows<Refund>(t, "refunds");
  for (const i of rows<Invoice>(t, "invoices")) {
    if (i.number === null || i.status === "void" || i.createdAt < from || i.createdAt >= to) continue;
    out.invoices += 1;
    add(out.invoiced, i.currency, i.total);
    add(out.collected, i.currency, i.amountPaid);
    add(out.tax, i.currency, i.taxExclusive + i.taxInclusive);
    add(out.discounts, i.currency, i.discountTotal);
    // Money paid back only: a refund to the account credit is not (BUG-39, fixed in slice 9).
    for (const r of refunds) if (r.invoiceId === i.id && r.gatewayRef !== "balance") add(out.refunded, r.currency, r.amount);
  }
  return out;
}

export const AGING_LABELS = ["current", "1-30 days", "31-60 days", "61-90 days", "over 90 days"] as const;

/** Aging bucket of an invoice `late` ms past due: whole days, 0 = current, then 1-30, 31-60, 61-90, over 90. */
export function agingLabel(late: number): (typeof AGING_LABELS)[number] {
  const days = late <= 0 ? 0 : Math.floor(late / DAY);
  if (days === 0) return "current";
  if (days <= 30) return "1-30 days";
  if (days <= 60) return "31-60 days";
  if (days <= 90) return "61-90 days";
  return "over 90 days";
}

export function scratchAging(t: T, now: number): Array<{ label: string; invoices: number; amount: ByCurrency }> {
  const buckets = AGING_LABELS.map((label) => ({ label: label as string, invoices: 0, amount: {} as ByCurrency }));
  for (const i of rows<Invoice>(t, "invoices")) {
    if (i.status !== "open") continue;
    const b = buckets[AGING_LABELS.indexOf(agingLabel(i.dueAt === null ? 0 : now - i.dueAt))] as (typeof buckets)[number];
    b.invoices += 1;
    add(b.amount, i.currency, i.amountDue - i.amountPaid);
  }
  return buckets;
}

/**
 * What a customer still owes on their invoices: amountDue - amountPaid over open and uncollectible invoices. The
 * statement convention of slice 7 (D36) says a statement's closing balance, taken after the last activity, equals this.
 */
export function outstanding(t: T, customerId: string): number {
  return rows<Invoice>(t, "invoices")
    .filter((i) => i.customerId === customerId && (i.status === "open" || i.status === "uncollectible"))
    .reduce((s, i) => s + i.amountDue - i.amountPaid, 0);
}

/** Every refund (card and balance) of a customer's non-void invoices. */
export function refundsOf(t: T, customerId: string): number {
  const live = new Set(rows<Invoice>(t, "invoices").filter((i) => i.customerId === customerId && i.status !== "void").map((i) => i.id));
  return rows<Refund>(t, "refunds").filter((r) => live.has(r.invoiceId)).reduce((s, r) => s + r.amount, 0);
}

/** Due time of a subscription by the rule pinned in slice 3: trial end, resume time, period end (past due: only when canceling). */
function dueOf(s: Subscription): number | null {
  if (s.status === "trialing") return s.trialEnd;
  if (s.status === "paused") return s.resumesAt;
  if (s.status === "active") return s.currentPeriodEnd;
  if (s.status === "past_due") return s.cancelAtPeriodEnd ? s.currentPeriodEnd : null;
  return null;
}

export interface ScratchMetrics {
  readonly subscriptions: Record<string, number>;
  readonly mrr: ByCurrency;
  readonly dueSubscriptions: number;
  readonly awaitingCharge: number;
  readonly dueForRetry: number;
  readonly deliveriesDue: number;
  readonly events: number;
  readonly schemaVersion: number;
}

export function scratchMetrics(t: T, now = t.now()): ScratchMetrics {
  const subs = rows<Subscription>(t, "subscriptions");
  const byStatus: Record<string, number> = {};
  for (const s of subs) byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
  const invoices = rows<Invoice>(t, "invoices").filter((i) => i.status === "open");
  const deliveries = t.store.db.all("SELECT data FROM deliveries").map((r) => JSON.parse(String(r["data"])) as { status: string; nextAttemptAt: number | null });
  return {
    subscriptions: byStatus,
    mrr: scratchMrr(t).mrr,
    dueSubscriptions: subs.filter((s) => {
      const due = dueOf(s);
      return due !== null && due <= now;
    }).length,
    awaitingCharge: invoices.filter((i) => i.attemptCount === 0 && i.nextAttemptAt === null).length,
    dueForRetry: invoices.filter((i) => i.nextAttemptAt !== null && i.nextAttemptAt <= now).length,
    deliveriesDue: deliveries.filter((d) => d.status === "pending" && d.nextAttemptAt !== null && d.nextAttemptAt <= now).length,
    events: Number(t.store.db.get("SELECT COUNT(*) AS n FROM events")?.["n"]),
    schemaVersion: Number(t.store.db.get("SELECT MAX(version) AS v FROM schema_migrations")?.["v"]),
  };
}

export function liveCustomers(t: T): Customer[] {
  return rows<Customer>(t, "customers").filter((c) => c.deletedAt === null);
}


// ---------------------------------------------------------------- Prometheus text format

export interface Sample {
  readonly labels: Record<string, string>;
  readonly value: number;
}
export interface Family {
  readonly help: string;
  readonly type: string;
  readonly samples: Sample[];
}

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function unescapeLabel(v: string): string {
  return v.replace(/\\(.)/g, (_, c: string) => {
    if (c === "n") return "\n";
    if (c === "\\" || c === '"') return c;
    throw new Error(`invalid escape \\${c} in a label value`);
  });
}

/**
 * A strict reader for the Prometheus text exposition format 0.0.4 as Billkeeper uses it: every family has exactly one
 * HELP and one TYPE line, both before its samples; names and label names are valid; label values use only the three
 * allowed escapes; every value is a number; no series repeats; the text ends with a newline. Throws on any violation.
 */
export function parsePrometheus(text: string): Map<string, Family> {
  if (!text.endsWith("\n")) throw new Error("the exposition must end with a newline");
  const out = new Map<string, Family>();
  const seen = new Set<string>();
  let current: { name: string; help?: string; type?: string; samples: Sample[] } | null = null;
  const close = () => {
    if (!current) return;
    if (current.help === undefined || current.type === undefined) throw new Error(`${current.name} lacks HELP or TYPE`);
    if (out.has(current.name)) throw new Error(`${current.name} appears twice`);
    out.set(current.name, { help: current.help, type: current.type, samples: current.samples });
  };
  for (const line of text.slice(0, -1).split("\n")) {
    const meta = /^# (HELP|TYPE) (\S+) (.*)$/.exec(line);
    if (meta) {
      const [, kind, name, rest] = meta as unknown as [string, "HELP" | "TYPE", string, string];
      if (!NAME.test(name)) throw new Error(`invalid metric name ${name}`);
      if (!current || current.name !== name) {
        if (current && current.samples.length === 0 && current.name !== name) throw new Error(`${current.name} has no samples`);
        close();
        current = { name, samples: [] };
      }
      if (current.samples.length > 0) throw new Error(`${kind} for ${name} after its samples`);
      if (kind === "HELP") {
        if (current.help !== undefined) throw new Error(`two HELP lines for ${name}`);
        current.help = rest;
      } else {
        if (current.type !== undefined) throw new Error(`two TYPE lines for ${name}`);
        if (!["counter", "gauge", "histogram", "summary", "untyped"].includes(rest)) throw new Error(`invalid TYPE ${rest}`);
        current.type = rest;
      }
      continue;
    }
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})? (\S+)$/.exec(line);
    if (!m) throw new Error(`not a valid line: ${JSON.stringify(line)}`);
    const [, name, , labelText, valueText] = m as unknown as [string, string, string | undefined, string | undefined, string];
    if (!current || current.name !== name) throw new Error(`sample ${name} outside its family`);
    const labels: Record<string, string> = {};
    if (labelText !== undefined && labelText !== "") {
      const re = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\\n]|\\.)*)"(,|$)/y;
      let pos = 0;
      while (pos < labelText.length) {
        re.lastIndex = pos;
        const lm = re.exec(labelText);
        if (!lm) throw new Error(`bad labels: ${labelText}`);
        const [, ln, lv] = lm as unknown as [string, string, string];
        if (!LABEL_NAME.test(ln) || ln.startsWith("__")) throw new Error(`invalid label name ${ln}`);
        if (ln in labels) throw new Error(`label ${ln} repeated`);
        labels[ln] = unescapeLabel(lv);
        pos = re.lastIndex;
      }
    }
    const value = Number(valueText);
    if (!/^[-+]?(\d+(\.\d+)?([eE][-+]?\d+)?|NaN|Inf)$/.test(valueText) || Number.isNaN(value)) throw new Error(`invalid value ${valueText}`);
    const key = `${name}${JSON.stringify(Object.entries(labels).sort())}`;
    if (seen.has(key)) throw new Error(`series ${key} repeated`);
    seen.add(key);
    current.samples.push({ labels, value });
  }
  close();
  return out;
}

/** The value of a family's sample with exactly these labels (or of its only unlabelled sample). */
export function sampleOf(families: Map<string, Family>, name: string, labels: Record<string, string> = {}): number | undefined {
  const f = families.get(name);
  return f?.samples.find((s) => JSON.stringify(Object.entries(s.labels).sort()) === JSON.stringify(Object.entries(labels).sort()))?.value;
}

/** A labelled family as a plain record, e.g. { active: 2, canceled: 1 }; an unlabelled 0 sample gives {}. */
export function byLabel(families: Map<string, Family>, name: string, label: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of families.get(name)?.samples ?? []) {
    if (s.labels[label] === undefined) {
      expect(s.value, `${name} without a ${label} label`).toBe(0);
      continue;
    }
    out[s.labels[label]] = s.value;
  }
  return out;
}

// ---------------------------------------------------------------- damage (integrity tests)

/** Rewrite one JSON field of a stored row, and optionally an indexed column with it. Bypasses the engine on purpose. */
export function setField(t: T, table: string, id: string, path: string, value: unknown, column?: string): void {
  t.store.db.run(`UPDATE ${table} SET data = json_set(data, '$.${path}', json(?)) WHERE id = ?`, JSON.stringify(value), id);
  if (column) t.store.db.run(`UPDATE ${table} SET ${column} = ? WHERE id = ?`, value as string | number | null, id);
}

/** Run `fn` with foreign keys and CHECK constraints switched off, as a damaged database would have them. */
export function unchecked(t: T, fn: () => void): void {
  t.store.db.exec("PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;");
  try {
    fn();
  } finally {
    t.store.db.exec("PRAGMA foreign_keys = ON; PRAGMA ignore_check_constraints = OFF;");
  }
}

// ---------------------------------------------------------------- dates

/** [start, end) of a UTC calendar month, month1 1-based. */
export function utcMonth(year: number, month1: number): [number, number] {
  return [Date.UTC(year, month1 - 1, 1), Date.UTC(year, month1, 1)];
}
