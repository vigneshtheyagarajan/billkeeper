import { ConflictError, NotFoundError, StateError, ValidationError } from "../util/errors.js";
import { idFor } from "../util/ids.js";
import type { Coupon, Redemption } from "../core/discounts.js";
import type { Customer } from "../core/customer.js";
import { DEFAULT_DUNNING, type DunningPolicy } from "../core/dunning.js";
import type { DomainEvent, NewEvent } from "../core/events.js";
import type { Invoice } from "../core/invoice.js";
import type { CreditNote, Payment, Refund } from "../core/payments.js";
import type { Plan } from "../core/plans.js";
import { type ScheduledChange, cancelScheduledChange, dueAtFor } from "../core/schedule.js";
import type { Subscription } from "../core/subscription.js";
import { DEFAULT_TAX_CONFIG, type TaxConfig, type TaxRate } from "../core/tax.js";
import type { UsageRecord } from "../core/usage.js";
import type { Delivery, Webhook } from "../core/webhooks.js";
import { Db, type DbOptions, type Row } from "./db.js";
export type { DbOptions, MigrationReport, MigrationStatus } from "./db.js";

const parse = <T>(row: Row | undefined): T | undefined => (row ? (JSON.parse(String(row["data"])) as T) : undefined);
const parseAll = <T>(rows: Row[]): T[] => rows.map((r) => JSON.parse(String(r["data"])) as T);
const json = (v: unknown): string => JSON.stringify(v);

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * The lookup key of an email: lower case. SQLite replaces a lone UTF-16 surrogate by U+FFFD when it stores text, which
 * made different emails share one key (BUG-16), so an email with one is keyed by its UTF-16 code units in hex instead,
 * behind a NUL that no accepted email contains. Well-formed emails keep the key they always had.
 */
export function emailKey(email: string): string {
  const lower = email.toLowerCase();
  if (!LONE_SURROGATE.test(lower)) return lower;
  let hex = "";
  for (let i = 0; i < lower.length; i++) hex += lower.charCodeAt(i).toString(16).padStart(4, "0");
  return `\u0000utf16:${hex}`;
}

/** Filters for pageScheduledChanges; null (or empty) means no filter. */
export interface ChangeFilter {
  readonly statuses: readonly ScheduledChange["status"][] | null;
  readonly from: number | null;
  readonly to: number | null;
  readonly kinds: readonly ("plan" | "quantity" | "coupon" | "cancel")[] | null;
}

export interface Page<T> {
  readonly items: T[];
  /** Pass back as `after` to get the next page; null on the last page. */
  readonly next: string | null;
}

export interface BalanceEntry {
  readonly id: number;
  readonly customerId: string;
  readonly amount: number;
  readonly balanceAfter: number;
  readonly reason: string;
  readonly ref: string | null;
  readonly createdAt: number;
}

/** Every read and write the engine needs. All methods are synchronous; atomicity comes from `tx`. */
export class Store {
  constructor(readonly db: Db) {}

  static open(path = ":memory:", options: DbOptions = {}): Store {
    return new Store(new Db(path, options));
  }

  tx<T>(fn: () => T): T {
    return this.db.tx(fn);
  }

  /** Read on one consistent snapshot without blocking writers (see Db.read). */
  read<T>(fn: () => T): T {
    return this.db.read(fn);
  }

  close(): void {
    this.db.close();
  }

  // ---- customers
  putCustomer(c: Customer): void {
    this.db.run(
      `INSERT INTO customers (id, email_key, deleted, created_at, data) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET email_key = excluded.email_key, deleted = excluded.deleted, data = excluded.data`,
      c.id, emailKey(c.email), c.deletedAt === null ? 0 : 1, c.createdAt, json(c),
    );
  }

  insertCustomer(c: Customer): void {
    try {
      this.putCustomer(c);
    } catch (e) {
      if (e instanceof Error && /UNIQUE/i.test(e.message)) throw new ConflictError("a customer with this email already exists", { email: c.email });
      throw e;
    }
  }

  getCustomer(id: string): Customer | undefined {
    return parse<Customer>(this.db.get("SELECT data FROM customers WHERE id = ?", id));
  }

  requireCustomer(id: string): Customer {
    const c = this.getCustomer(id);
    if (!c || c.deletedAt !== null) throw new NotFoundError("customer", id);
    return c;
  }

  findCustomerByEmail(email: string): Customer | undefined {
    return parse<Customer>(this.db.get("SELECT data FROM customers WHERE email_key = ? AND deleted = 0", emailKey(email)));
  }

  listCustomers(limit: number, after: string | null): Page<Customer> {
    const rows = this.db.all("SELECT data FROM customers WHERE deleted = 0 AND id > ? ORDER BY id LIMIT ?", after ?? "", limit + 1);
    return pageOf(parseAll<Customer>(rows), limit);
  }

  /** Every customer, deleted ones included (they keep their ledger and can still be refunded). */
  listAllCustomers(limit: number, after: string | null): Page<Customer> {
    const rows = this.db.all("SELECT data FROM customers WHERE id > ? ORDER BY id LIMIT ?", after ?? "", limit + 1);
    return pageOf(parseAll<Customer>(rows), limit);
  }

  // ---- plans
  putPlan(p: Plan): void {
    this.db.run(
      `INSERT INTO plans (id, active, created_at, data) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET active = excluded.active, data = excluded.data`,
      p.id, p.active ? 1 : 0, p.createdAt, json(p),
    );
  }

  getPlan(id: string): Plan | undefined {
    return parse<Plan>(this.db.get("SELECT data FROM plans WHERE id = ?", id));
  }

  requirePlan(id: string): Plan {
    const p = this.getPlan(id);
    if (!p) throw new NotFoundError("plan", id);
    return p;
  }

  listPlans(activeOnly = false): Plan[] {
    return parseAll<Plan>(this.db.all(`SELECT data FROM plans ${activeOnly ? "WHERE active = 1" : ""} ORDER BY created_at, id`));
  }

  // ---- coupons and redemptions
  putCoupon(c: Coupon): void {
    try {
      // On update the code column follows the document too, so lookups by code find the current code (BUG-15).
      this.db.run(
        `INSERT INTO coupons (id, code, created_at, data) VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET code = excluded.code, data = excluded.data`,
        c.id, c.code, c.createdAt, json(c),
      );
    } catch (e) {
      if (e instanceof Error && /UNIQUE/i.test(e.message)) throw new ConflictError("a coupon with this code already exists", { code: c.code });
      throw e;
    }
  }

  getCoupon(id: string): Coupon | undefined {
    return parse<Coupon>(this.db.get("SELECT data FROM coupons WHERE id = ?", id));
  }

  requireCoupon(id: string): Coupon {
    const c = this.getCoupon(id);
    if (!c) throw new NotFoundError("coupon", id);
    return c;
  }

  findCouponByCode(code: string): Coupon | undefined {
    return parse<Coupon>(this.db.get("SELECT data FROM coupons WHERE code = ?", code));
  }

  listCoupons(): Coupon[] {
    return parseAll<Coupon>(this.db.all("SELECT data FROM coupons ORDER BY created_at, id"));
  }

  putRedemption(r: Redemption): void {
    this.db.run(
      `INSERT INTO redemptions (subscription_id, coupon_id, data) VALUES (?, ?, ?)
       ON CONFLICT (subscription_id) DO UPDATE SET coupon_id = excluded.coupon_id, data = excluded.data`,
      r.subscriptionId, r.couponId, json(r),
    );
  }

  getRedemption(subscriptionId: string): Redemption | undefined {
    return parse<Redemption>(this.db.get("SELECT data FROM redemptions WHERE subscription_id = ?", subscriptionId));
  }

  deleteRedemption(subscriptionId: string): void {
    this.db.run("DELETE FROM redemptions WHERE subscription_id = ?", subscriptionId);
  }

  // ---- tax
  putTaxRate(t: TaxRate): void {
    this.db.run(
      `INSERT INTO tax_rates (id, country, active, data) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET active = excluded.active, data = excluded.data`,
      t.id, t.country, t.active ? 1 : 0, json(t),
    );
  }

  listTaxRates(activeOnly = true): TaxRate[] {
    return parseAll<TaxRate>(this.db.all(`SELECT data FROM tax_rates ${activeOnly ? "WHERE active = 1" : ""} ORDER BY id`));
  }

  // ---- subscriptions
  putSubscription(s: Subscription): void {
    this.db.run(
      `INSERT INTO subscriptions (id, customer_id, plan_id, status, due_at, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET plan_id = excluded.plan_id, status = excluded.status, due_at = excluded.due_at, data = excluded.data`,
      s.id, s.customerId, s.planId, s.status, dueAtFor(s, this.pendingScheduledChanges(s.id)), s.createdAt, json(s),
    );
  }

  /** The `due_at` column as stored (null when nothing is scheduled), for the integrity check. */
  storedDueAt(id: string): number | null | undefined {
    const r = this.db.get("SELECT due_at FROM subscriptions WHERE id = ?", id);
    if (!r) return undefined;
    return r["due_at"] === null ? null : Number(r["due_at"]);
  }

  /** Recompute one subscription's due_at after its scheduled changes moved. due_at is derived data: no version bump. */
  private refreshDueAt(subscriptionId: string): void {
    const s = this.getSubscription(subscriptionId);
    if (s) this.db.run("UPDATE subscriptions SET due_at = ? WHERE id = ?", dueAtFor(s, this.pendingScheduledChanges(s.id)), s.id);
  }

  getSubscription(id: string): Subscription | undefined {
    return parse<Subscription>(this.db.get("SELECT data FROM subscriptions WHERE id = ?", id));
  }

  requireSubscription(id: string): Subscription {
    const s = this.getSubscription(id);
    if (!s) throw new NotFoundError("subscription", id);
    return s;
  }

  /** Optimistic update: fails if someone else changed the subscription since it was read. */
  updateSubscription(prev: Subscription, next: Subscription): void {
    if (next.version !== prev.version + 1) throw new StateError("a subscription version must go up by exactly one", { id: prev.id });
    const current = this.requireSubscription(prev.id);
    if (current.version !== prev.version) throw new ConflictError("the subscription was changed by someone else; retry", { id: prev.id });
    this.putSubscription(next);
  }

  listSubscriptionsForCustomer(customerId: string): Subscription[] {
    return parseAll<Subscription>(this.db.all("SELECT data FROM subscriptions WHERE customer_id = ? ORDER BY created_at, id", customerId));
  }

  listSubscriptions(status: string | null, limit: number, after: string | null): Page<Subscription> {
    const rows = status
      ? this.db.all("SELECT data FROM subscriptions WHERE status = ? AND id > ? ORDER BY id LIMIT ?", status, after ?? "", limit + 1)
      : this.db.all("SELECT data FROM subscriptions WHERE id > ? ORDER BY id LIMIT ?", after ?? "", limit + 1);
    return pageOf(parseAll<Subscription>(rows), limit);
  }

  /** Subscriptions whose next step (trial end, renewal, cancellation, resume or a scheduled change) is at or before `now`. */
  dueSubscriptions(now: number, limit: number): Subscription[] {
    return parseAll<Subscription>(this.db.all("SELECT data FROM subscriptions WHERE due_at IS NOT NULL AND due_at <= ? ORDER BY due_at, id LIMIT ?", now, limit));
  }

  // ---- scheduled changes (see docs/scheduled-changes.md)
  /** Store a new pending change. Fails with ConflictError if the subscription already has a pending change at that instant. */
  insertScheduledChange(c: ScheduledChange): void {
    if (c.status !== "pending" || c.settledAt !== null) throw new StateError("only a pending change can be inserted", { id: c.id });
    try {
      this.db.run(
        "INSERT INTO scheduled_changes (id, subscription_id, status, effective_at, created_at, settled_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        c.id, c.subscriptionId, c.status, c.effectiveAt, c.createdAt, null, json(c),
      );
    } catch (e) {
      if (e instanceof Error && /UNIQUE/i.test(e.message) && /effective_at/.test(e.message)) {
        throw new ConflictError("another change is already scheduled for that instant", { subscriptionId: c.subscriptionId, effectiveAt: c.effectiveAt });
      }
      if (e instanceof Error && /FOREIGN KEY/i.test(e.message)) throw new NotFoundError("subscription", c.subscriptionId);
      throw e;
    }
    this.refreshDueAt(c.subscriptionId);
  }

  getScheduledChange(id: string): ScheduledChange | undefined {
    return parse<ScheduledChange>(this.db.get("SELECT data FROM scheduled_changes WHERE id = ?", id));
  }

  requireScheduledChange(id: string): ScheduledChange {
    const c = this.getScheduledChange(id);
    if (!c) throw new NotFoundError("scheduled change", id);
    return c;
  }

  /** A subscription's changes in date order; all of them (history included) unless a status is given. */
  listScheduledChanges(subscriptionId: string, status: ScheduledChange["status"] | null = null): ScheduledChange[] {
    const rows = status
      ? this.db.all("SELECT data FROM scheduled_changes WHERE subscription_id = ? AND status = ? ORDER BY effective_at, created_at, id", subscriptionId, status)
      : this.db.all("SELECT data FROM scheduled_changes WHERE subscription_id = ? ORDER BY effective_at, created_at, id", subscriptionId);
    return parseAll<ScheduledChange>(rows);
  }

  /**
   * One page of a subscription's changes in (effectiveAt, id) order, the filters applied before the limit. `after` is
   * the position of the last row of the previous page: rows added since then land before or after it, so no row is
   * skipped or repeated. Returns the rows and whether more follow.
   */
  pageScheduledChanges(subscriptionId: string, f: ChangeFilter, limit: number, after: { effectiveAt: number; id: string } | null): { items: ScheduledChange[]; more: boolean } {
    const where = ["subscription_id = ?"];
    const args: Array<string | number> = [subscriptionId];
    if (f.statuses && f.statuses.length > 0) {
      where.push(`status IN (${f.statuses.map(() => "?").join(", ")})`);
      args.push(...f.statuses);
    }
    if (f.from !== null) {
      where.push("effective_at >= ?");
      args.push(f.from);
    }
    if (f.to !== null) {
      where.push("effective_at < ?");
      args.push(f.to);
    }
    if (f.kinds && f.kinds.length > 0) {
      const kind: Record<ChangeFilter["kinds"] extends readonly (infer K)[] | null ? K : never, string> = {
        cancel: "json_extract(data, '$.action.type') = 'cancel'",
        plan: "json_extract(data, '$.action.planId') IS NOT NULL",
        quantity: "json_extract(data, '$.action.quantity') IS NOT NULL",
        coupon: "json_extract(data, '$.action.coupon') IS NOT NULL",
      };
      where.push(`(${f.kinds.map((k) => kind[k]).join(" OR ")})`);
    }
    if (after) {
      where.push("(effective_at > ? OR (effective_at = ? AND id > ?))");
      args.push(after.effectiveAt, after.effectiveAt, after.id);
    }
    const rows = parseAll<ScheduledChange>(this.db.all(`SELECT data FROM scheduled_changes WHERE ${where.join(" AND ")} ORDER BY effective_at, id LIMIT ?`, ...args, limit + 1));
    return { items: rows.slice(0, limit), more: rows.length > limit };
  }

  /** Every pending change of every subscription, for the MRR forecast (one query instead of one per subscription). */
  allPendingScheduledChanges(): ScheduledChange[] {
    return parseAll<ScheduledChange>(this.db.all("SELECT data FROM scheduled_changes WHERE status = 'pending' ORDER BY subscription_id, effective_at, created_at, id"));
  }

  pendingScheduledChanges(subscriptionId: string): ScheduledChange[] {
    return this.listScheduledChanges(subscriptionId, "pending");
  }

  /**
   * Record that a pending change was applied, skipped or canceled. This is the exactly-once guard: the row is only
   * updated while it is still pending, so a second settle of the same change (a retried run, a concurrent cancel) fails
   * with ConflictError and rolls back the caller's transaction together with whatever it did to the subscription.
   */
  settleScheduledChange(next: ScheduledChange): void {
    if (next.status === "pending" || next.settledAt === null) throw new StateError("a settled change needs a final status and settledAt", { id: next.id });
    const r = this.db.run(
      `UPDATE scheduled_changes SET status = ?, settled_at = ?, data = ?
       WHERE id = ? AND status = 'pending' AND subscription_id = ? AND effective_at = ?`,
      next.status, next.settledAt, json(next), next.id, next.subscriptionId, next.effectiveAt,
    );
    if (r.changes !== 1) {
      const current = this.getScheduledChange(next.id);
      if (!current) throw new NotFoundError("scheduled change", next.id);
      throw new ConflictError(`the scheduled change is already ${current.status}`, { id: next.id, status: current.status });
    }
    this.refreshDueAt(next.subscriptionId);
  }

  /** Cancel every pending change of a subscription (it ended, or the caller withdrew them all). Returns what was canceled. */
  cancelPendingScheduledChanges(subscriptionId: string, note: string, now: number): ScheduledChange[] {
    return this.tx(() => {
      const out = this.pendingScheduledChanges(subscriptionId).map((c) => cancelScheduledChange(c, now, note));
      for (const c of out) this.settleScheduledChange(c);
      return out;
    });
  }

  countSubscriptionsByStatus(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.db.all("SELECT status, COUNT(*) AS n FROM subscriptions GROUP BY status")) out[String(r["status"])] = Number(r["n"]);
    return out;
  }

  // ---- invoices
  putInvoice(i: Invoice): void {
    try {
      this.db.run(
        `INSERT INTO invoices (id, number, customer_id, subscription_id, status, next_attempt_at, period_start, created_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET number = excluded.number, status = excluded.status,
           next_attempt_at = excluded.next_attempt_at, data = excluded.data`,
        i.id, i.number, i.customerId, i.subscriptionId, i.status, i.nextAttemptAt, i.periodStart, i.createdAt, json(i),
      );
    } catch (e) {
      if (e instanceof Error && /UNIQUE/i.test(e.message) && /period_start/.test(e.message)) {
        throw new ConflictError("this subscription period has already been invoiced", { subscriptionId: i.subscriptionId, periodStart: i.periodStart });
      }
      throw e;
    }
  }

  getInvoice(id: string): Invoice | undefined {
    return parse<Invoice>(this.db.get("SELECT data FROM invoices WHERE id = ?", id));
  }

  requireInvoice(id: string): Invoice {
    const i = this.getInvoice(id);
    if (!i) throw new NotFoundError("invoice", id);
    return i;
  }

  findInvoiceByNumber(number: string): Invoice | undefined {
    return parse<Invoice>(this.db.get("SELECT data FROM invoices WHERE number = ?", number));
  }

  findInvoiceForPeriod(subscriptionId: string, periodStart: number): Invoice | undefined {
    return parse<Invoice>(
      this.db.get("SELECT data FROM invoices WHERE subscription_id = ? AND period_start = ? AND status <> 'void'", subscriptionId, periodStart),
    );
  }

  listInvoicesForCustomer(customerId: string, status: string | null = null): Invoice[] {
    const rows = status
      ? this.db.all("SELECT data FROM invoices WHERE customer_id = ? AND status = ? ORDER BY created_at, id", customerId, status)
      : this.db.all("SELECT data FROM invoices WHERE customer_id = ? ORDER BY created_at, id", customerId);
    return parseAll<Invoice>(rows);
  }

  listInvoicesForSubscription(subscriptionId: string): Invoice[] {
    return parseAll<Invoice>(this.db.all("SELECT data FROM invoices WHERE subscription_id = ? ORDER BY created_at, id", subscriptionId));
  }

  listInvoices(status: string | null, limit: number, after: string | null): Page<Invoice> {
    const rows = status
      ? this.db.all("SELECT data FROM invoices WHERE status = ? AND id > ? ORDER BY id LIMIT ?", status, after ?? "", limit + 1)
      : this.db.all("SELECT data FROM invoices WHERE id > ? ORDER BY id LIMIT ?", after ?? "", limit + 1);
    return pageOf(parseAll<Invoice>(rows), limit);
  }

  listInvoicesBetween(from: number, to: number): Invoice[] {
    return parseAll<Invoice>(
      this.db.all("SELECT data FROM invoices WHERE number IS NOT NULL AND created_at >= ? AND created_at < ? ORDER BY created_at, id", from, to),
    );
  }

  invoicesDueForRetry(now: number, limit: number): Invoice[] {
    return parseAll<Invoice>(
      this.db.all("SELECT data FROM invoices WHERE status = 'open' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ? ORDER BY next_attempt_at, id LIMIT ?", now, limit),
    );
  }

  /** Invoices still waiting for their first charge (open, never attempted, no retry scheduled). */
  unattemptedInvoices(limit: number): Invoice[] {
    return parseAll<Invoice>(this.db.all("SELECT data FROM invoices WHERE status = 'open' AND next_attempt_at IS NULL AND json_extract(data, '$.attemptCount') = 0 ORDER BY created_at, id LIMIT ?", limit));
  }

  // ---- usage
  /** Returns false when the idempotency key was already used for this subscription (the record is a duplicate). */
  insertUsage(u: UsageRecord): boolean {
    const r = this.db.run(
      `INSERT INTO usage_records (id, subscription_id, meter, quantity, ts, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (subscription_id, idempotency_key) DO NOTHING`,
      u.id, u.subscriptionId, u.meter, u.quantity, u.timestamp, u.idempotencyKey, u.createdAt,
    );
    return r.changes === 1;
  }

  getUsageByKey(subscriptionId: string, key: string): UsageRecord | undefined {
    const r = this.db.get("SELECT * FROM usage_records WHERE subscription_id = ? AND idempotency_key = ?", subscriptionId, key);
    return r ? usageFrom(r) : undefined;
  }

  /** The sum of the quantities in [start, end), computed by SQLite (exact up to 2^63; the caller checks the range). */
  usageSumInWindow(subscriptionId: string, meter: string, start: number, end: number): number {
    const r = this.db.get("SELECT COALESCE(SUM(quantity), 0) AS s FROM usage_records WHERE subscription_id = ? AND meter = ? AND ts >= ? AND ts < ?", subscriptionId, meter, start, end);
    return Number(r?.["s"] ?? 0);
  }

  usageInWindow(subscriptionId: string, meter: string, start: number, end: number): UsageRecord[] {
    return this.db
      .all("SELECT * FROM usage_records WHERE subscription_id = ? AND meter = ? AND ts >= ? AND ts < ? ORDER BY ts, id", subscriptionId, meter, start, end)
      .map(usageFrom);
  }

  // ---- payments, refunds, credit notes
  putPayment(p: Payment): void {
    this.db.run(
      `INSERT INTO payments (id, invoice_id, customer_id, status, created_at, data) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET status = excluded.status, data = excluded.data`,
      p.id, p.invoiceId, p.customerId, p.status, p.createdAt, json(p),
    );
  }

  getPayment(id: string): Payment | undefined {
    return parse<Payment>(this.db.get("SELECT data FROM payments WHERE id = ?", id));
  }

  requirePayment(id: string): Payment {
    const p = this.getPayment(id);
    if (!p) throw new NotFoundError("payment", id);
    return p;
  }

  listPaymentsForInvoice(invoiceId: string): Payment[] {
    return parseAll<Payment>(this.db.all("SELECT data FROM payments WHERE invoice_id = ? ORDER BY created_at, id", invoiceId));
  }

  putRefund(r: Refund): void {
    this.db.run("INSERT INTO refunds (id, payment_id, invoice_id, created_at, data) VALUES (?, ?, ?, ?, ?)", r.id, r.paymentId, r.invoiceId, r.createdAt, json(r));
  }

  listRefundsForInvoice(invoiceId: string): Refund[] {
    return parseAll<Refund>(this.db.all("SELECT data FROM refunds WHERE invoice_id = ? ORDER BY created_at, id", invoiceId));
  }

  putCreditNote(n: CreditNote): void {
    this.db.run("INSERT INTO credit_notes (id, number, invoice_id, customer_id, created_at, data) VALUES (?, ?, ?, ?, ?, ?)", n.id, n.number, n.invoiceId, n.customerId, n.createdAt, json(n));
  }

  listCreditNotesForCustomer(customerId: string): CreditNote[] {
    return parseAll<CreditNote>(this.db.all("SELECT data FROM credit_notes WHERE customer_id = ? ORDER BY created_at, id", customerId));
  }

  // ---- customer credit balance (every change is a ledger row; the customer's balance always equals the last row)
  adjustBalance(customerId: string, amount: number, reason: string, ref: string | null, now: number): Customer {
    return this.tx(() => {
      const c = this.requireCustomer(customerId);
      const after = c.balance + amount;
      // Past 2^53 a sum is no longer exact: it used to be stored rounded, and every invoice after it used that wrong
      // credit. Refuse it instead.
      if (!Number.isSafeInteger(after)) throw new ValidationError(`the balance would be more than ${Number.MAX_SAFE_INTEGER} minor units`, { customerId, balance: c.balance, amount });
      if (after < 0) throw new StateError("a customer's balance cannot go below zero", { customerId, balance: c.balance, amount });
      this.db.run(
        "INSERT INTO balance_entries (customer_id, amount, balance_after, reason, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        customerId, amount, after, reason, ref, now,
      );
      const next: Customer = { ...c, balance: after };
      this.putCustomer(next);
      return next;
    });
  }

  listBalanceEntries(customerId: string): BalanceEntry[] {
    return this.db.all("SELECT * FROM balance_entries WHERE customer_id = ? ORDER BY id", customerId).map((r) => ({
      id: Number(r["id"]),
      customerId: String(r["customer_id"]),
      amount: Number(r["amount"]),
      balanceAfter: Number(r["balance_after"]),
      reason: String(r["reason"]),
      ref: r["ref"] === null ? null : String(r["ref"]),
      createdAt: Number(r["created_at"]),
    }));
  }

  // ---- events
  appendEvent(e: NewEvent): DomainEvent {
    const id = idFor("event");
    const r = this.db.run("INSERT INTO events (id, type, subject, customer_id, created_at, data) VALUES (?, ?, ?, ?, ?, ?)", id, e.type, e.subject, e.customerId, e.createdAt, json(e.data));
    return { id, seq: r.lastId, ...e };
  }

  getEvent(seq: number): DomainEvent | undefined {
    const r = this.db.get("SELECT * FROM events WHERE seq = ?", seq);
    return r ? eventFrom(r) : undefined;
  }

  listEvents(afterSeq: number, limit: number, type: string | null = null, customerId: string | null = null): DomainEvent[] {
    const where: string[] = ["seq > ?"];
    const args: Array<string | number> = [afterSeq];
    if (type) {
      where.push("type = ?");
      args.push(type);
    }
    if (customerId) {
      where.push("customer_id = ?");
      args.push(customerId);
    }
    args.push(limit);
    return this.db.all(`SELECT * FROM events WHERE ${where.join(" AND ")} ORDER BY seq LIMIT ?`, ...args).map(eventFrom);
  }

  lastEventSeq(): number {
    return Number(this.db.get("SELECT COALESCE(MAX(seq), 0) AS s FROM events")?.["s"] ?? 0);
  }

  // ---- webhooks
  putWebhook(w: Webhook): void {
    this.db.run("INSERT INTO webhooks (id, active, data) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET active = excluded.active, data = excluded.data", w.id, w.active ? 1 : 0, json(w));
  }

  getWebhook(id: string): Webhook | undefined {
    return parse<Webhook>(this.db.get("SELECT data FROM webhooks WHERE id = ?", id));
  }

  listWebhooks(activeOnly = false): Webhook[] {
    return parseAll<Webhook>(this.db.all(`SELECT data FROM webhooks ${activeOnly ? "WHERE active = 1" : ""} ORDER BY id`));
  }

  deleteWebhook(id: string): boolean {
    this.db.run("DELETE FROM deliveries WHERE webhook_id = ?", id);
    return this.db.run("DELETE FROM webhooks WHERE id = ?", id).changes === 1;
  }

  /** Creates the delivery unless one already exists for this endpoint and event. */
  insertDelivery(d: Delivery): boolean {
    return (
      this.db.run(
        `INSERT INTO deliveries (id, webhook_id, event_seq, status, next_attempt_at, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (webhook_id, event_seq) DO NOTHING`,
        d.id, d.webhookId, d.eventSeq, d.status, d.nextAttemptAt, d.createdAt, json(d),
      ).changes === 1
    );
  }

  putDelivery(d: Delivery): void {
    this.db.run("UPDATE deliveries SET status = ?, next_attempt_at = ?, data = ? WHERE id = ?", d.status, d.nextAttemptAt, json(d), d.id);
  }

  /**
   * Claim a due delivery before sending it, so two dispatchers running at once do not both send it: its next attempt is
   * moved to `leaseUntil` only if it is still pending and still due at `expected`. Returns false if someone else took it.
   */
  claimDelivery(id: string, expected: number | null, leaseUntil: number): boolean {
    return (
      this.db.run(
        "UPDATE deliveries SET next_attempt_at = ?, data = json_set(data, '$.nextAttemptAt', ?) WHERE id = ? AND status = 'pending' AND next_attempt_at IS ?",
        leaseUntil, leaseUntil, id, expected,
      ).changes === 1
    );
  }

  getDelivery(id: string): Delivery | undefined {
    return parse<Delivery>(this.db.get("SELECT data FROM deliveries WHERE id = ?", id));
  }

  dueDeliveries(now: number, limit: number): Delivery[] {
    return parseAll<Delivery>(this.db.all("SELECT data FROM deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY event_seq, next_attempt_at, id LIMIT ?", now, limit));
  }

  listDeliveries(webhookId: string, limit: number): Delivery[] {
    return parseAll<Delivery>(this.db.all("SELECT data FROM deliveries WHERE webhook_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", webhookId, limit));
  }

  // ---- settings and sequences
  getSetting<T>(key: string, fallback: T): T {
    const r = this.db.get("SELECT value FROM settings WHERE key = ?", key);
    return r ? (JSON.parse(String(r["value"])) as T) : fallback;
  }

  deleteSetting(key: string): void {
    this.db.run("DELETE FROM settings WHERE key = ?", key);
  }

  setSetting(key: string, value: unknown): void {
    this.db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, json(value));
  }

  taxConfig(): TaxConfig {
    return this.getSetting<TaxConfig>("tax_config", DEFAULT_TAX_CONFIG);
  }

  dunningPolicy(): DunningPolicy {
    return this.getSetting<DunningPolicy>("dunning_policy", DEFAULT_DUNNING);
  }

  /** Next number in a gap-free sequence. Must be called inside the transaction that uses the number. */
  nextSequence(name: string): number {
    if (!this.db.inTransaction) throw new StateError("sequences must be advanced inside a transaction");
    this.db.run("INSERT INTO sequences (name, value) VALUES (?, 1) ON CONFLICT (name) DO UPDATE SET value = value + 1", name);
    return Number(this.db.get("SELECT value FROM sequences WHERE name = ?", name)?.["value"]);
  }

  // ---- idempotency keys for API writes
  getIdempotent(key: string): { requestHash: string; response: string; status: number } | undefined {
    const r = this.db.get("SELECT * FROM idempotency_keys WHERE key = ?", key);
    return r ? { requestHash: String(r["request_hash"]), response: String(r["response"]), status: Number(r["status"]) } : undefined;
  }

  putIdempotent(key: string, requestHash: string, response: string, status: number, now: number): void {
    this.db.run("INSERT OR IGNORE INTO idempotency_keys (key, request_hash, response, status, created_at) VALUES (?, ?, ?, ?, ?)", key, requestHash, response, status, now);
  }

  /**
   * Claim an idempotency key before running the request, atomically, so two requests with the same key at the same
   * time cannot both run. A claim is a row with status 0 until finishIdempotent stores the answer.
   * - "claimed": go ahead (a new key, or a claim older than `staleMs`, left by a crash);
   * - "replay": the key already has an answer for this same request;
   * - "mismatch": the key was used for a different request;
   * - "in_progress": the same request is running right now.
   */
  claimIdempotent(key: string, requestHash: string, now: number, staleMs = 120_000):
    | { state: "claimed" }
    | { state: "replay"; response: string; status: number }
    | { state: "mismatch" }
    | { state: "in_progress" } {
    return this.tx(() => {
      const seen = this.getIdempotent(key);
      if (!seen) {
        this.db.run("INSERT INTO idempotency_keys (key, request_hash, response, status, created_at) VALUES (?, ?, '', 0, ?)", key, requestHash, now);
        return { state: "claimed" as const };
      }
      if (seen.requestHash !== requestHash) return { state: "mismatch" as const };
      if (seen.status !== 0) return { state: "replay" as const, response: seen.response, status: seen.status };
      const at = Number(this.db.get("SELECT created_at FROM idempotency_keys WHERE key = ?", key)?.["created_at"] ?? 0);
      if (now - at < staleMs) return { state: "in_progress" as const };
      this.db.run("UPDATE idempotency_keys SET created_at = ? WHERE key = ? AND status = 0", now, key);
      return { state: "claimed" as const };
    });
  }

  /** Store the answer of a claimed key, for replays. */
  finishIdempotent(key: string, response: string, status: number): void {
    this.db.run("UPDATE idempotency_keys SET response = ?, status = ? WHERE key = ? AND status = 0", response, status, key);
  }

  /** Give up a claim (the request failed): the key can be used again, as an error was never stored. */
  releaseIdempotent(key: string): void {
    this.db.run("DELETE FROM idempotency_keys WHERE key = ? AND status = 0", key);
  }

  purgeIdempotent(olderThan: number): number {
    return this.db.run("DELETE FROM idempotency_keys WHERE created_at < ?", olderThan).changes;
  }
}

function pageOf<T extends { id: string }>(rows: T[], limit: number): Page<T> {
  if (rows.length <= limit) return { items: rows, next: null };
  const items = rows.slice(0, limit);
  return { items, next: (items[items.length - 1] as T).id };
}

function usageFrom(r: Row): UsageRecord {
  return {
    id: String(r["id"]),
    subscriptionId: String(r["subscription_id"]),
    meter: String(r["meter"]),
    quantity: Number(r["quantity"]),
    timestamp: Number(r["ts"]),
    idempotencyKey: String(r["idempotency_key"]),
    createdAt: Number(r["created_at"]),
  };
}

function eventFrom(r: Row): DomainEvent {
  return {
    id: String(r["id"]),
    seq: Number(r["seq"]),
    type: String(r["type"]) as DomainEvent["type"],
    subject: String(r["subject"]),
    customerId: r["customer_id"] === null ? null : String(r["customer_id"]),
    data: JSON.parse(String(r["data"])) as Record<string, unknown>,
    createdAt: Number(r["created_at"]),
  };
}

/** Moved to core/schedule.ts (the forecast needs it too); re-exported here for existing callers. */
export { dueAtFor } from "../core/schedule.js";
