import { describe, expect, it } from "vitest";
import type { Invoice } from "../../src/core/invoice.js";
import { type Engine, invoicesOf, newEngine, runAt } from "./helpers.js";

/**
 * End-to-end proof of the proration rules (docs/money-and-time.md) on month-end anchors. Every expected date below is
 * written out by hand, and every expected amount comes from `oracle`, which implements the written rules with BigInt;
 * nothing here calls the engine's date or rounding code. Each case runs both as a scheduled change and as the same
 * change made immediately at the same instant: the two must bill identically.
 *
 * The rules being proven, for a change at instant X in the period [S, E):
 * - same interval: credit = old price x (E - X) / (E - S), charge = new price x (E - X) / (E - S), each rounded half-up
 *   once, on their own invoice; then the renewal at E bills the new price. On E itself nothing is prorated.
 * - new interval: a new period starts at X and is invoiced in full, with credit = paid x (E - X) / (E - S); on E itself
 *   the renewal simply starts the new interval.
 * - an invoice's total is subtotal (+ tax) floored at zero; a shortfall goes to the balance and pays the next invoice.
 */

const H9 = "T09:00:00Z";
const t = (d: string): number => Date.parse(d + H9);

/** Half-up (half away from zero) of amount x num / den, in BigInt, independent of src/core/money.ts. */
function share(amount: number, num: number, den: number): number {
  const n = BigInt(amount) * BigInt(num);
  const d = BigInt(den);
  const q = (2n * (n < 0n ? -n : n) + d) / (2n * d);
  return Number(n < 0n ? -q : q);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "14 Feb 2025" from "2025-02-14", by string handling alone. */
function short(d: string): string {
  const [y, m, day] = d.split("-");
  return `${Number(day)} ${MONTHS[Number(m) - 1]} ${y}`;
}

type Timing = "renewal" | "dayBefore" | "mid";
const TIMINGS: readonly Timing[] = ["renewal", "dayBefore", "mid"];

interface PlanSpec {
  readonly key: string;
  readonly name: string;
  readonly interval: "month" | "year";
  readonly flat?: number;
  readonly perSeat?: number;
}
const BASIC: PlanSpec = { key: "basic", name: "Basic", interval: "month", flat: 2999 };
const PRO: PlanSpec = { key: "pro", name: "Pro", interval: "month", flat: 4999 };
const SEATS: PlanSpec = { key: "seats", name: "Seats", interval: "month", perSeat: 1234 };
const YEARLY: PlanSpec = { key: "yearly", name: "Yearly", interval: "year", flat: 29999 };
const price = (p: PlanSpec, qty: number): number => p.flat ?? (p.perSeat as number) * qty;

/** A monthly anchor: its first period [anchor, renewal), the period after it, and the instants to change at. */
interface MonthlyAnchor {
  readonly name: string;
  readonly anchor: string;
  readonly renewal: string;
  readonly next: string;
  readonly at: Record<Timing, string>;
  /** The year that starts at each instant, for a change to the yearly plan. */
  readonly yearEnd: Record<Timing, string>;
}

const MONTHLY: readonly MonthlyAnchor[] = [
  {
    name: "31 Jan 2024 (leap year: renews on 29 Feb)", anchor: "2024-01-31", renewal: "2024-02-29", next: "2024-03-31",
    at: { renewal: "2024-02-29", dayBefore: "2024-02-28", mid: "2024-02-14" },
    yearEnd: { renewal: "2025-02-28", dayBefore: "2025-02-28", mid: "2025-02-14" },
  },
  {
    name: "31 Jan 2025 (renews on 28 Feb)", anchor: "2025-01-31", renewal: "2025-02-28", next: "2025-03-31",
    at: { renewal: "2025-02-28", dayBefore: "2025-02-27", mid: "2025-02-14" },
    yearEnd: { renewal: "2026-02-28", dayBefore: "2026-02-27", mid: "2026-02-14" },
  },
  {
    name: "30 Jan 2024 (leap year: renews on 29 Feb)", anchor: "2024-01-30", renewal: "2024-02-29", next: "2024-03-30",
    at: { renewal: "2024-02-29", dayBefore: "2024-02-28", mid: "2024-02-14" },
    yearEnd: { renewal: "2025-02-28", dayBefore: "2025-02-28", mid: "2025-02-14" },
  },
  {
    name: "30 Jan 2025 (renews on 28 Feb)", anchor: "2025-01-30", renewal: "2025-02-28", next: "2025-03-30",
    at: { renewal: "2025-02-28", dayBefore: "2025-02-27", mid: "2025-02-14" },
    yearEnd: { renewal: "2026-02-28", dayBefore: "2026-02-27", mid: "2026-02-14" },
  },
  {
    name: "31 Mar 2025 (renews on 30 Apr, the last day of a short month)", anchor: "2025-03-31", renewal: "2025-04-30", next: "2025-05-31",
    at: { renewal: "2025-04-30", dayBefore: "2025-04-29", mid: "2025-04-15" },
    yearEnd: { renewal: "2026-04-30", dayBefore: "2026-04-29", mid: "2026-04-15" },
  },
];

/** A yearly anchor and, for each instant, the monthly period that starts there and the renewal after it. */
interface YearlyAnchor {
  readonly name: string;
  readonly anchor: string;
  readonly renewal: string;
  readonly at: Record<Timing, string>;
  readonly month: Record<Timing, readonly [end: string, nextEnd: string]>;
}

const YEARLY_ANCHORS: readonly YearlyAnchor[] = [
  {
    name: "31 Jan 2024, a 366-day year", anchor: "2024-01-31", renewal: "2025-01-31",
    at: { renewal: "2025-01-31", dayBefore: "2025-01-30", mid: "2024-07-31" },
    month: { renewal: ["2025-02-28", "2025-03-31"], dayBefore: ["2025-02-28", "2025-03-30"], mid: ["2024-08-31", "2024-09-30"] },
  },
  {
    name: "30 Jan 2024, a 366-day year", anchor: "2024-01-30", renewal: "2025-01-30",
    at: { renewal: "2025-01-30", dayBefore: "2025-01-29", mid: "2024-07-30" },
    month: { renewal: ["2025-02-28", "2025-03-30"], dayBefore: ["2025-02-28", "2025-03-29"], mid: ["2024-08-30", "2024-09-30"] },
  },
  {
    // The monthly schedule is re-anchored on the renewal instant, 28 Feb, so it renews on the 28th from then on
    // (the documented limit: keeping the 29th would need a separate anchor day).
    name: "29 Feb 2024, renewing on 28 Feb 2025 (365 days)", anchor: "2024-02-29", renewal: "2025-02-28",
    at: { renewal: "2025-02-28", dayBefore: "2025-02-27", mid: "2024-08-29" },
    month: { renewal: ["2025-03-28", "2025-04-28"], dayBefore: ["2025-03-27", "2025-04-27"], mid: ["2024-09-29", "2024-10-29"] },
  },
];

/** What an invoice must be, derived from the rules. */
interface Expected {
  readonly periodStart: number | null;
  readonly periodEnd: number | null;
  readonly lines: ReadonlyArray<readonly [kind: string, description: string, quantity: number, amount: number, start: number | null, end: number | null]>;
  readonly subtotal: number;
  readonly total: number;
  readonly balanceCredited: number;
  readonly creditApplied: number;
  readonly amountDue: number;
}

function subLine(p: PlanSpec, qty: number, start: string, end: string) {
  return ["subscription", `${p.name} x ${qty} (${short(start)} to ${short(end)})`, qty, price(p, qty), t(start), t(end)] as const;
}

/** Turns lines into an expected invoice, tracking the customer's balance like the rules say. */
class Ledger {
  balance = 0;
  invoice(lines: Expected["lines"], period: readonly [string, string] | null): Expected {
    const subtotal = lines.reduce((s, l) => s + l[3], 0);
    const total = Math.max(0, subtotal);
    const balanceCredited = Math.max(0, -subtotal);
    const creditApplied = Math.min(this.balance, total);
    this.balance += balanceCredited - creditApplied;
    return {
      periodStart: period ? t(period[0]) : null, periodEnd: period ? t(period[1]) : null,
      lines, subtotal, total, balanceCredited, creditApplied, amountDue: total - creditApplied,
    };
  }
}

/**
 * The invoices the rules call for: the first one, what the change produces, and the renewal that follows it.
 * `start`/`end` are the period the change happens in; `after` is the period the renewal at `end` starts.
 */
function oracle(args: {
  from: PlanSpec; fromQty: number; to: PlanSpec; toQty: number;
  start: string; end: string; change: string; timing: Timing;
  after: readonly [string, string];
  reanchoredTo?: string;
}, ledger = new Ledger()): Expected[] {
  const { from, fromQty, to, toQty, start, end, change } = args;
  const out: Expected[] = [ledger.invoice([subLine(from, fromQty, start, end)], [start, end])];
  if (args.timing === "renewal") {
    out.push(ledger.invoice([subLine(to, toQty, end, args.after[1])], [end, args.after[1]]));
    return out;
  }
  const remaining = t(end) - t(change);
  const length = t(end) - t(start);
  const credit = share(price(from, fromQty), remaining, length);
  const creditLine = ["proration_credit", `Unused time on ${from.name} after ${short(change)}`, 1, -credit, null, null] as const;
  if (args.reanchoredTo !== undefined) {
    const lines = [...(credit > 0 ? [creditLine] : []), subLine(to, toQty, change, args.reanchoredTo)];
    out.push(ledger.invoice(lines, [change, args.reanchoredTo]));
    return out;
  }
  const charge = share(price(to, toQty), remaining, length);
  const lines = [
    ...(credit > 0 ? [creditLine] : []),
    ...(charge > 0 ? [["proration_charge", `Remaining time on ${to.name} (${short(change)} to ${short(end)})`, 1, charge, null, null] as const] : []),
  ];
  if (lines.length > 0) out.push(ledger.invoice(lines, null));
  out.push(ledger.invoice([subLine(to, toQty, end, args.after[1])], [end, args.after[1]]));
  return out;
}

function actual(i: Invoice): Expected {
  return {
    periodStart: i.periodStart, periodEnd: i.periodEnd,
    lines: i.lines.map((l) => [l.kind, l.description, l.quantity, l.amount, l.periodStart, l.periodEnd] as const),
    subtotal: i.subtotal, total: i.total, balanceCredited: i.balanceCredited, creditApplied: i.creditApplied, amountDue: i.amountDue,
  };
}

type Mode = "scheduled" | "immediate";

/** Run a real engine through the change and the renewal after it; return every invoice of the subscription. */
async function run(args: { anchor: string; from: PlanSpec; fromQty: number; to: PlanSpec; toQty: number; change: string; mode: Mode; thenRunAt: string[] }) {
  const e: Engine = newEngine(t(args.anchor));
  const ids = new Map<string, string>();
  for (const p of [BASIC, PRO, SEATS, YEARLY]) {
    const pricing = p.flat !== undefined ? { model: "flat", amount: p.flat } : { model: "per_unit", unitAmount: p.perSeat };
    ids.set(p.key, e.billing.createPlan({ name: p.name, currency: "USD", interval: { unit: p.interval, count: 1 }, pricing }).id);
  }
  const customer = e.billing.createCustomer({ email: "matrix@example.com", name: "Matrix" });
  const { subscription } = await e.billing.createSubscription({ customerId: customer.id, planId: ids.get(args.from.key), quantity: args.fromQty });
  const body = { planId: args.to.key === args.from.key ? undefined : ids.get(args.to.key), quantity: args.toQty === args.fromQty ? undefined : args.toQty };
  if (args.mode === "scheduled") {
    e.billing.scheduleChange(subscription.id, { effectiveAt: t(args.change), ...body });
  } else {
    // The customer acts at that instant, before the run has done anything then (on the renewal date: before it renews).
    e.clock.set(t(args.change));
    await e.billing.changeSubscription(subscription.id, body);
  }
  for (const d of args.thenRunAt) await runAt(e, t(d));
  const invoices = invoicesOf(e, subscription.id);
  for (const i of invoices) expect(i.status, `invoice ${i.number}`).toBe("paid");
  return { e, invoices, balance: e.store.requireCustomer(customer.id).balance, sub: e.store.requireSubscription(subscription.id) };
}

const SAME_INTERVAL = [
  { name: "plan upgrade Basic to Pro", from: BASIC, fromQty: 1, to: PRO, toQty: 1 },
  { name: "plan downgrade Pro to Basic", from: PRO, fromQty: 1, to: BASIC, toQty: 1 },
  { name: "quantity 3 to 5 seats", from: SEATS, fromQty: 3, to: SEATS, toQty: 5 },
  { name: "quantity 5 to 2 seats", from: SEATS, fromQty: 5, to: SEATS, toQty: 2 },
] as const;

describe("the oracle itself, on numbers worked out by hand", () => {
  it("31 Jan 2025, Basic to Pro on 14 Feb: 14 of 28 days, 29.99 and 49.99 halve to exact halves, rounded up", () => {
    const [, proration, renewal] = oracle({ from: BASIC, fromQty: 1, to: PRO, toQty: 1, start: "2025-01-31", end: "2025-02-28", change: "2025-02-14", timing: "mid", after: ["2025-02-28", "2025-03-31"] });
    expect(proration!.lines.map((l) => l[3])).toEqual([-1500, 2500]); // 1499.5 -> 1500, 2499.5 -> 2500
    expect(proration!.total).toBe(1000);
    expect(renewal!.total).toBe(4999);
  });

  it("31 Jan 2024, Pro to Basic on 28 Feb: 1 of 29 days; the 0.69 shortfall becomes credit for the renewal", () => {
    const [, proration, renewal] = oracle({ from: PRO, fromQty: 1, to: BASIC, toQty: 1, start: "2024-01-31", end: "2024-02-29", change: "2024-02-28", timing: "dayBefore", after: ["2024-02-29", "2024-03-31"] });
    expect(proration!.lines.map((l) => l[3])).toEqual([-172, 103]); // 4999/29 = 172.38, 2999/29 = 103.41
    expect([proration!.total, proration!.balanceCredited]).toEqual([0, 69]);
    expect([renewal!.creditApplied, renewal!.amountDue]).toEqual([69, 2930]);
  });

  it("a 366-day year switched to monthly the day before it ends: 1/366 of 299.99 is 0.82", () => {
    expect(share(29999, 1, 366)).toBe(82); // 81.96
  });
});

for (const mode of ["scheduled", "immediate"] as const) {
  describe(`${mode} changes`, () => {
    for (const a of MONTHLY) {
      describe(`monthly, anchored ${a.name}`, () => {
        for (const c of SAME_INTERVAL) {
          for (const timing of TIMINGS) {
            it(`${c.name}, ${timing === "renewal" ? "on the renewal date" : timing === "dayBefore" ? "the day before it" : "mid-period"} (${a.at[timing]})`, async () => {
              const r = await run({ anchor: a.anchor, from: c.from, fromQty: c.fromQty, to: c.to, toQty: c.toQty, change: a.at[timing], mode, thenRunAt: [a.renewal] });
              const expected = oracle({ ...c, start: a.anchor, end: a.renewal, change: a.at[timing], timing, after: [a.renewal, a.next] });
              expect(r.invoices.map(actual)).toEqual(expected);
              expect(r.sub).toMatchObject({ currentPeriodStart: t(a.renewal), currentPeriodEnd: t(a.next) });
              expect(r.balance).toBe(0);
            });
          }
        }

        for (const timing of TIMINGS) {
          it(`Basic monthly to Yearly, ${timing === "renewal" ? "on the renewal date" : timing === "dayBefore" ? "the day before it" : "mid-period"} (${a.at[timing]})`, async () => {
            const change = a.at[timing];
            const r = await run({ anchor: a.anchor, from: BASIC, fromQty: 1, to: YEARLY, toQty: 1, change, mode, thenRunAt: [a.renewal] });
            const expected = oracle({
              from: BASIC, fromQty: 1, to: YEARLY, toQty: 1, start: a.anchor, end: a.renewal, change, timing,
              after: [a.renewal, a.yearEnd.renewal], ...(timing === "renewal" ? {} : { reanchoredTo: a.yearEnd[timing] }),
            });
            expect(r.invoices.map(actual)).toEqual(expected);
            expect(r.sub).toMatchObject({ planId: expect.any(String), currentPeriodStart: t(change), currentPeriodEnd: t(a.yearEnd[timing]) });
          });
        }
      });
    }

    for (const y of YEARLY_ANCHORS) {
      describe(`yearly, anchored ${y.name}`, () => {
        for (const timing of TIMINGS) {
          it(`Yearly to Basic monthly, ${timing === "renewal" ? "on the renewal date" : timing === "dayBefore" ? "the day before it" : "mid-period"} (${y.at[timing]})`, async () => {
            const change = y.at[timing];
            const [monthEnd, nextEnd] = y.month[timing];
            // Run on the change, then at the end of the first monthly period, to see the schedule continue.
            const r = await run({ anchor: y.anchor, from: YEARLY, fromQty: 1, to: BASIC, toQty: 1, change, mode, thenRunAt: [change, monthEnd] });
            // One ledger for the whole story: a credit left by the switch pays the renewals that follow it.
            const ledger = new Ledger();
            const expected = oracle({
              from: YEARLY, fromQty: 1, to: BASIC, toQty: 1, start: y.anchor, end: y.renewal, change, timing,
              after: [y.renewal, monthEnd], ...(timing === "renewal" ? {} : { reanchoredTo: monthEnd }),
            }, ledger);
            const renewal = ledger.invoice([subLine(BASIC, 1, monthEnd, nextEnd)], [monthEnd, nextEnd]);
            expect(r.invoices.map(actual)).toEqual([...expected, renewal]);
            expect(r.sub).toMatchObject({ currentPeriodStart: t(monthEnd), currentPeriodEnd: t(nextEnd) });
            expect(r.balance).toBe(ledger.balance);
          });
        }
      });
    }
  });
}

describe("with 19% exclusive tax (rounded per invoice)", () => {
  const tax = (net: number) => share(net, 19, 100);

  for (const [name, from, to] of [["upgrade", BASIC, PRO], ["downgrade", PRO, BASIC]] as const) {
    it(`a mid-period ${name} on the 31 Jan 2024 anchor: tax follows the net proration, a shortfall becomes credit`, async () => {
      const e = newEngine(t("2024-01-31"));
      e.billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
      const plan = (p: PlanSpec) => e.billing.createPlan({ name: p.name, currency: "EUR", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: p.flat } }).id;
      const fromId = plan(from);
      const toId = plan(to);
      const customer = e.billing.createCustomer({ email: "vat@example.com", name: "VAT", country: "DE" });
      const { subscription } = await e.billing.createSubscription({ customerId: customer.id, planId: fromId });
      e.billing.scheduleChange(subscription.id, { effectiveAt: t("2024-02-14"), planId: toId });
      await runAt(e, t("2024-02-14"));
      await runAt(e, t("2024-02-29"));
      const [, proration, renewal] = invoicesOf(e, subscription.id);
      // 15 of February 2024's 29 days remain after 14 Feb.
      const credit = share(price(from, 1), 15, 29);
      const charge = share(price(to, 1), 15, 29);
      const net = charge - credit;
      const raw = net + tax(net);
      expect(proration).toMatchObject({ subtotal: net, taxExclusive: tax(net), total: Math.max(0, raw), balanceCredited: Math.max(0, -raw) });
      const renewalTotal = price(to, 1) + tax(price(to, 1));
      expect(renewal).toMatchObject({ subtotal: price(to, 1), taxExclusive: tax(price(to, 1)), total: renewalTotal, creditApplied: Math.min(Math.max(0, -raw), renewalTotal) });
      expect(e.store.requireCustomer(customer.id).balance).toBe(0);
    });
  }
});
