import { assertInvariants } from "../core/invoice.js";
import type { Ctx } from "./context.js";

export interface Finding {
  readonly severity: "error" | "warning";
  readonly check: string;
  readonly subject: string;
  readonly message: string;
}

export interface IntegrityReport {
  readonly ok: boolean;
  readonly checked: { customers: number; invoices: number; subscriptions: number; payments: number };
  readonly findings: Finding[];
}

function* pages<T extends { id: string }>(fetch: (after: string | null) => { items: T[]; next: string | null }): Generator<T> {
  let after: string | null = null;
  for (;;) {
    const page = fetch(after);
    yield* page.items;
    if (page.next === null) return;
    after = page.next;
  }
}

/**
 * Re-derive what the engine promises and compare it with what is stored: every customer's balance equals the sum of
 * their ledger, every invoice's arithmetic holds, invoice numbers are gap-free, payments add up and refunds never
 * exceed payments. Read-only; safe to run on a live database.
 */
export function verifyIntegrity(ctx: Ctx): IntegrityReport {
  const findings: Finding[] = [];
  const bad = (check: string, subject: string, message: string, severity: Finding["severity"] = "error"): void => void findings.push({ severity, check, subject, message });
  const counts = { customers: 0, invoices: 0, subscriptions: 0, payments: 0 };

  // Deleted customers too: they keep their ledger, may hold credit, and can still get card refunds.
  for (const c of pages((after) => ctx.store.listAllCustomers(500, after))) {
    counts.customers += 1;
    const entries = ctx.store.listBalanceEntries(c.id);
    const ledger = entries.reduce((s, e) => s + e.amount, 0);
    if (ledger !== c.balance) bad("balance-ledger", c.id, `balance is ${c.balance} but the ledger adds up to ${ledger}`);
    let running = 0;
    for (const e of entries) {
      running += e.amount;
      if (running !== e.balanceAfter) bad("ledger-running-total", c.id, `entry ${e.id} says the balance after it is ${e.balanceAfter}, expected ${running}`);
      if (running < 0) bad("ledger-negative", c.id, `entry ${e.id} took the balance below zero`);
    }
  }

  const numbers = new Map<number, number[]>();
  for (const inv of pages((after) => ctx.store.listInvoices(null, 500, after))) {
    counts.invoices += 1;
    try {
      assertInvariants(inv);
    } catch (e) {
      bad("invoice-arithmetic", inv.id, e instanceof Error ? e.message : String(e));
    }
    // Year and number are the last two dash-separated parts, so a prefix may contain dashes itself (BUG-24).
    const m = inv.number ? /^.+-(\d{4})-(\d+)$/.exec(inv.number) : null;
    if (inv.number && !m) bad("invoice-number-format", inv.id, `unexpected invoice number ${inv.number}`, "warning");
    if (m) {
      const year = Number(m[1]);
      const list = numbers.get(year) ?? [];
      list.push(Number(m[2]));
      numbers.set(year, list);
    }
    if (inv.status === "open" && inv.amountDue - inv.amountPaid <= 0) bad("open-without-balance", inv.id, "an open invoice owes nothing");
    if (inv.status === "paid" && ctx.store.listPaymentsForInvoice(inv.id).filter((p) => p.status === "succeeded").reduce((s, p) => s + p.amount, 0) < inv.amountPaid) {
      bad("paid-without-payments", inv.id, "the payments on record do not cover amountPaid", "warning");
    }
  }
  for (const [year, list] of numbers) {
    list.sort((a, b) => a - b);
    list.forEach((n, i) => {
      if (n !== i + 1) bad("invoice-number-gap", String(year), `expected number ${i + 1}, found ${n}`);
    });
  }

  for (const sub of pages((after) => ctx.store.listSubscriptions(null, 500, after))) {
    counts.subscriptions += 1;
    if (sub.currentPeriodEnd <= sub.currentPeriodStart) bad("period-order", sub.id, "the current period ends before it starts");
    if (sub.status === "canceled" && sub.endedAt === null) bad("canceled-without-end", sub.id, "a canceled subscription has no end time");
    if (sub.status !== "canceled" && sub.endedAt !== null) bad("ended-but-live", sub.id, "a live subscription has an end time");
    const plan = ctx.store.getPlan(sub.planId);
    if (!plan) bad("missing-plan", sub.id, `plan ${sub.planId} does not exist`);
    if (!ctx.store.getCustomer(sub.customerId)) bad("missing-customer", sub.id, `customer ${sub.customerId} does not exist`);
    const invoices = ctx.store.listInvoicesForSubscription(sub.id).filter((i) => i.periodStart !== null && i.status !== "void");
    const seen = new Set<number>();
    for (const i of invoices) {
      if (seen.has(i.periodStart as number)) bad("duplicate-period-invoice", sub.id, `period starting ${new Date(i.periodStart as number).toISOString()} was invoiced twice`);
      seen.add(i.periodStart as number);
    }
  }

  for (const inv of pages((after) => ctx.store.listInvoices(null, 500, after))) {
    const payments = ctx.store.listPaymentsForInvoice(inv.id);
    counts.payments += payments.length;
    const refunds = ctx.store.listRefundsForInvoice(inv.id);
    for (const p of payments) {
      const refunded = refunds.filter((r) => r.paymentId === p.id).reduce((s, r) => s + r.amount, 0);
      if (refunded !== p.refunded) bad("refund-total", p.id, `payment says ${p.refunded} refunded, refunds add up to ${refunded}`);
      if (p.refunded > p.amount) bad("over-refund", p.id, "more was refunded than was paid");
    }
  }

  return { ok: findings.every((f) => f.severity !== "error"), checked: counts, findings };
}
