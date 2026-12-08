import { assertInvariants } from "../core/invoice.js";
import type { ScheduledChange } from "../core/schedule.js";
import type { Subscription } from "../core/subscription.js";
import { HOUR } from "../util/clock.js";
import { MAX_PENDING_CHANGES } from "../core/schedule.js";
import { dueAtFor } from "../storage/store.js";
import type { Ctx } from "./context.js";

export interface Finding {
  readonly severity: "error" | "warning";
  readonly check: string;
  readonly subject: string;
  readonly message: string;
}

/** The result of verifyIntegrity: `ok` is false when any finding is an error; docs/integrity.md lists every check. */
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
 * their ledger, every invoice's arithmetic holds, invoice numbers are gap-free, payments add up, refunds never
 * exceed payments, every subscription's due time matches its lifecycle and scheduled changes, and no ended
 * subscription still has changes pending. Read-only; safe to run on a live database.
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
    // <prefix>-<year>-<sequence>. The prefix is whatever BILLKEEPER_INVOICE_PREFIX was (it may contain dashes, digits,
    // lower case or spaces, and may change over time); the sequence is per year, whatever the prefix.
    const m = inv.number ? /^(.+)-(\d{4})-(\d+)$/.exec(inv.number) : null;
    if (inv.number && !m) bad("invoice-number-format", inv.id, `unexpected invoice number ${inv.number}`, "warning");
    if (m) {
      const year = Number(m[2]);
      const list = numbers.get(year) ?? [];
      list.push(Number(m[3]));
      numbers.set(year, list);
    }
    if (inv.status === "open" && inv.amountDue - inv.amountPaid <= 0) bad("open-without-balance", inv.id, "an open invoice owes nothing");
    const taxableNet = inv.lines.reduce((s, l) => s + (l.taxable ? l.amount - l.discountAmount : 0), 0);
    if (taxableNet < 0 && inv.taxExclusive + inv.taxInclusive > 0) {
      // Left by 0.1.0: per-invoice tax rounding gave a net credit positive tax instead of giving it back.
      bad("tax-on-credit", inv.id, `the taxable lines add up to ${taxableNet} but the invoice carries ${inv.taxExclusive + inv.taxInclusive} of tax; the customer was charged tax on a credit`, "warning");
    }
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
    const pending = ctx.store.pendingScheduledChanges(sub.id);
    if (sub.status === "canceled" && pending.length > 0) bad("pending-change-on-ended-subscription", sub.id, `${pending.length} scheduled change(s) still pending on a canceled subscription`);
    if (pending.length > MAX_PENDING_CHANGES) bad("too-many-pending-changes", sub.id, `${pending.length} pending scheduled changes (the limit is ${MAX_PENDING_CHANGES})`, "warning");
    const stored = ctx.store.storedDueAt(sub.id);
    const expected = dueAtFor(sub, pending);
    if (stored !== expected) bad("due-at", sub.id, `due_at is ${stored === null || stored === undefined ? "empty" : new Date(stored).toISOString()}, expected ${expected === null ? "empty" : new Date(expected).toISOString()}`);
    checkSchedule(ctx, sub, pending, bad);
    const invoices = ctx.store.listInvoicesForSubscription(sub.id).filter((i) => i.periodStart !== null && i.status !== "void");
    const seen = new Set<number>();
    for (const i of invoices) {
      if (seen.has(i.periodStart as number)) bad("duplicate-period-invoice", sub.id, `period starting ${new Date(i.periodStart as number).toISOString()} was invoiced twice`);
      seen.add(i.periodStart as number);
    }
  }

  // Scheduled changes whose subscription is gone. The foreign key prevents it; a damaged or hand-edited database may not.
  for (const r of ctx.store.db.all("SELECT c.id, c.subscription_id FROM scheduled_changes c LEFT JOIN subscriptions s ON s.id = c.subscription_id WHERE s.id IS NULL ORDER BY c.id")) {
    bad("scheduled-change-orphan", String(r["id"]), `belongs to subscription ${String(r["subscription_id"])}, which does not exist`);
  }

  for (const inv of pages((after) => ctx.store.listInvoices(null, 500, after))) {
    const payments = ctx.store.listPaymentsForInvoice(inv.id);
    counts.payments += payments.length;
    const charges = new Map<string, string>();
    for (const p of payments) {
      if (p.status === "duplicate") continue; // already reviewed and reversed
      const key = `${p.attempt}|${p.gatewayRef}`;
      const first = charges.get(key);
      if (first !== undefined) bad("duplicate-payment", inv.id, `attempt ${p.attempt} (${p.gatewayRef}) is recorded twice, as ${first} and ${p.id}; a balance credit made from it may be money that was never received (see billkeeper replay-credits)`);
      else charges.set(key, p.id);
    }
    const refunds = ctx.store.listRefundsForInvoice(inv.id);
    for (const p of payments) {
      const refunded = refunds.filter((r) => r.paymentId === p.id).reduce((s, r) => s + r.amount, 0);
      if (refunded !== p.refunded) bad("refund-total", p.id, `payment says ${p.refunded} refunded, refunds add up to ${refunded}`);
      if (p.refunded > p.amount) bad("over-refund", p.id, "more was refunded than was paid");
    }
  }

  return { ok: findings.every((f) => f.severity !== "error"), checked: counts, findings };
}

type Bad = (check: string, subject: string, message: string, severity?: Finding["severity"]) => void;

/** How long an actionable change may sit past its date before it is reported (the billing loop may simply not have run). */
export const OVERDUE_GRACE_MS = HOUR;

const SCHEDULE_EVENTS = ["subscription.change_scheduled", "subscription.scheduled_change_applied", "subscription.scheduled_change_skipped", "subscription.scheduled_change_canceled"];
const STATUS_OF_EVENT: Record<string, ScheduledChange["status"]> = {
  "subscription.change_scheduled": "pending",
  "subscription.scheduled_change_applied": "applied",
  "subscription.scheduled_change_skipped": "skipped",
  "subscription.scheduled_change_canceled": "canceled",
};

/** The checks of one subscription's scheduled changes (docs/integrity.md lists them with what to do). */
function checkSchedule(ctx: Ctx, sub: Subscription, pending: readonly ScheduledChange[], bad: Bad): void {
  const all = ctx.store.listScheduledChanges(sub.id);
  if (all.length === 0) return;
  const now = ctx.clock.now();
  const iso = (t: number): string => new Date(t).toISOString();

  // Two pending changes at one instant (the unique index prevents it; its absence would make the order ambiguous).
  const byInstant = new Map<number, string[]>();
  for (const c of pending) byInstant.set(c.effectiveAt, [...(byInstant.get(c.effectiveAt) ?? []), c.id]);
  for (const [at, ids] of byInstant) if (ids.length > 1) bad("scheduled-change-same-instant", sub.id, `${ids.join(" and ")} are both pending for ${iso(at)}`);

  // A held change (past due, unpaid, paused) only becomes able to apply when the subscription is billed again; a
  // payment that reactivates it is recorded after the run's apply step, so the next run applies it. Count from then.
  const events = ctx.store.listEvents(0, 1_000_000, null, sub.customerId).filter((e) => e.subject === sub.id);
  const billableAgainAt = Math.max(0, ...events.filter((e) => e.type === "subscription.reactivated" || e.type === "subscription.resumed").map((e) => e.createdAt));
  for (const c of pending) {
    // Due and able to apply, but not applied: the billing run is not running, or fails for this subscription.
    const actionable = c.action.type === "cancel" ? sub.status !== "canceled" : sub.status === "active" || sub.status === "trialing";
    const dueSince = c.action.type === "cancel" ? c.effectiveAt : Math.max(c.effectiveAt, billableAgainAt);
    if (actionable && dueSince < now - OVERDUE_GRACE_MS) bad("scheduled-change-overdue", c.id, `pending since ${iso(c.effectiveAt)} (able to apply since ${iso(dueSince)}); it should have been applied by now`, "warning");
    // Attached to a renewal that the schedule no longer has: it should have been detached when the schedule moved.
    if (c.alignedToRenewal === true && (sub.status === "active" || sub.status === "trialing") && c.effectiveAt !== sub.currentPeriodEnd) {
      bad("scheduled-change-renewal-moved", c.id, `scheduled for the renewal on ${iso(c.effectiveAt)}, but the subscription now renews on ${iso(sub.currentPeriodEnd)}; it should have been canceled when the schedule moved`);
    }
  }

  for (const c of all) {
    if (c.status === "applied" && sub.endedAt !== null && c.effectiveAt > sub.endedAt) {
      bad("scheduled-change-after-end", c.id, `applied for ${iso(c.effectiveAt)}, after the subscription ended on ${iso(sub.endedAt)}`);
    }
  }

  // The events are what webhooks and consumers saw: each change's last event must say what the table says.
  const lastEvent = new Map<string, { type: string; seq: number }>();
  for (const e of events) if (SCHEDULE_EVENTS.includes(e.type)) lastEvent.set(String(e.data["changeId"]), { type: e.type, seq: e.seq });
  for (const c of all) {
    const e = lastEvent.get(c.id);
    const said = e ? STATUS_OF_EVENT[e.type] : undefined;
    if (said !== c.status) bad("scheduled-change-events", c.id, `the table says ${c.status}, the events say ${said ?? "nothing"}`, "warning");
  }

  // The latest applied change must show on the subscription, for every field no later event changed.
  const applied = all.filter((c) => c.status === "applied" && lastEvent.get(c.id)?.type === "subscription.scheduled_change_applied");
  const latest = applied.sort((a, b) => (lastEvent.get(a.id)?.seq ?? 0) - (lastEvent.get(b.id)?.seq ?? 0)).at(-1);
  if (!latest) return;
  // Events after it, except the ones it wrote itself while being applied (they carry its id).
  const since = events.filter((e) => e.seq > (lastEvent.get(latest.id)?.seq ?? 0) && e.data["scheduledChangeId"] !== latest.id).map((e) => e.type);
  const changedLater = (...types: string[]): boolean => since.some((t) => types.includes(t));
  const a = latest.action;
  const wrong: string[] = [];
  if (a.type === "cancel") {
    if (sub.status !== "canceled" && !sub.cancelAtPeriodEnd && !changedLater("subscription.cancel_unscheduled")) wrong.push("it cancels, but the subscription is live and not set to cancel");
  } else {
    if (a.planId !== null && sub.planId !== a.planId && !changedLater("subscription.plan_changed")) wrong.push(`plan ${a.planId}, but the subscription is on ${sub.planId}`);
    if (a.quantity !== null && sub.quantity !== a.quantity && !changedLater("subscription.quantity_changed")) wrong.push(`quantity ${a.quantity}, but the subscription has ${sub.quantity}`);
    if (a.coupon !== null) {
      const want = a.coupon.type === "set" ? a.coupon.couponId : null;
      if (sub.couponId !== want && !changedLater("subscription.coupon_applied", "subscription.coupon_removed")) wrong.push(`coupon ${want ?? "removed"}, but the subscription has ${sub.couponId ?? "none"}`);
    }
  }
  if (wrong.length > 0) bad("scheduled-change-not-applied", latest.id, `marked applied (${wrong.join("; ")})`);
}

