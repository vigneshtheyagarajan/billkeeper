import type { Clock } from "../util/clock.js";
import { SystemClock } from "../util/clock.js";
import { ConflictError, NotFoundError, StateError, ValidationError } from "../util/errors.js";
import { idFor } from "../util/ids.js";
import { applyPatch, parseCustomerInput, parseCustomerPatch, type Customer } from "../core/customer.js";
import { type Coupon, checkRedeemable, newRedemption, normalizeCouponCode, parseCouponInput } from "../core/discounts.js";
import { type DunningPolicy, parseDunningPolicy } from "../core/dunning.js";
import type { Invoice } from "../core/invoice.js";
import type { PaymentGateway } from "../gateway/gateway.js";
import { type Plan, parsePlanInput, parsePlanPatch } from "../core/plans.js";
import type { ScheduledChange } from "../core/schedule.js";
import {
  type Subscription,
  cancelNow,
  changePlan,
  parseCancel,
  parseChangeSubscription,
  parseCreateSubscription,
  parsePause,
  pause,
  scheduleCancel,
  startSubscription,
  unscheduleCancel,
} from "../core/subscription.js";
import { type TaxConfig, type TaxRate, parseTaxRateInput } from "../core/tax.js";
import { parseUsageInput, type UsageRecord } from "../core/usage.js";
import { checkUsageCharge } from "../core/pricing.js";
import { MINUTE } from "../util/clock.js";
import { Store } from "../storage/store.js";
import { type CollectResult, collect, collectDue, markInvoiceUncollectible, recordManualPayment, refund, voidOpenInvoice } from "./collect.js";
import { type BillingOptions, type Ctx, DEFAULT_OPTIONS, emit } from "./context.js";
import { billEarlyEnd, billPlanChange, issue, subscriptionLine } from "./invoicing.js";
import {
  cancelChangeInTx,
  cancelPendingChanges,
  detachMovedInTx,
  scheduleChangeInTx,
  supersedePendingChanges,
} from "./scheduled.js";
import { parseRefundInput } from "../core/payments.js";
import { previewNextInvoice } from "./preview.js";
import { advanceOne, resumeInTx } from "./run.js";


/** What `createSubscription` returns: the subscription, its first invoice (null when nothing is invoiced yet, as in a trial) and the result of charging it. */
export interface CreatedSubscription {
  readonly subscription: Subscription;
  readonly invoice: Invoice | null;
  readonly collection: CollectResult | null;
}

/** What one billing run did: subscriptions advanced, invoices issued, charges attempted, and each subscription it could not process, with why. */
export interface RunReport {
  readonly processed: number;
  readonly invoices: number;
  readonly collected: CollectResult[];
  readonly errors: Array<{ subscriptionId: string; message: string }>;
}

/** The whole billing engine behind one object: every operation the API and the CLI expose. */
export class Billing {
  readonly ctx: Ctx;

  constructor(store: Store, gateway: PaymentGateway, clock: Clock = new SystemClock(), options: Partial<BillingOptions> = {}) {
    this.ctx = { store, gateway, clock, options: { ...DEFAULT_OPTIONS, ...options } };
  }

  get store(): Store {
    return this.ctx.store;
  }

  get clock(): Clock {
    return this.ctx.clock;
  }

  // ---------------------------------------------------------------- customers
  createCustomer(body: unknown): Customer {
    const input = parseCustomerInput(body);
    return this.store.tx(() => {
      const c: Customer = { id: idFor("customer"), ...input, currency: null, balance: 0, createdAt: this.clock.now(), deletedAt: null };
      this.store.insertCustomer(c);
      emit(this.ctx, "customer.created", c.id, c.id, { email: c.email });
      return c;
    });
  }

  updateCustomer(id: string, body: unknown): Customer {
    const patch = parseCustomerPatch(body);
    return this.store.tx(() => {
      const next = applyPatch(this.store.requireCustomer(id), patch);
      this.store.insertCustomer(next);
      emit(this.ctx, "customer.updated", id, id, { fields: Object.keys(patch) });
      return next;
    });
  }

  deleteCustomer(id: string): Customer {
    return this.store.tx(() => {
      const c = this.store.requireCustomer(id);
      if (this.store.listSubscriptionsForCustomer(id).some((s) => s.status !== "canceled")) {
        throw new StateError("cancel the customer's subscriptions before deleting them", { id });
      }
      if (this.store.listInvoicesForCustomer(id, "open").length > 0) throw new StateError("the customer still has open invoices", { id });
      const next: Customer = { ...c, deletedAt: this.clock.now() };
      this.store.putCustomer(next);
      emit(this.ctx, "customer.deleted", id, id, {});
      return next;
    });
  }

  /** Add (positive) or remove (negative) account credit by hand. The balance can never go negative. */
  adjustBalance(customerId: string, amount: number, reason: string): Customer {
    if (!Number.isInteger(amount) || amount === 0) throw new ValidationError("amount must be a non-zero whole number of minor units");
    if (reason.trim() === "") throw new ValidationError("a reason is required");
    return this.store.tx(() => {
      const c = this.store.requireCustomer(customerId);
      if (c.currency === null) throw new StateError("the customer has no currency yet; create a subscription first", { customerId });
      const next = this.store.adjustBalance(customerId, amount, reason, null, this.clock.now());
      emit(this.ctx, "customer.balance_adjusted", customerId, customerId, { amount, reason });
      return next;
    });
  }

  // ------------------------------------------------------------------- plans
  createPlan(body: unknown): Plan {
    const input = parsePlanInput(body);
    return this.store.tx(() => {
      const plan: Plan = { id: idFor("plan"), ...input, active: true, createdAt: this.clock.now() };
      this.store.putPlan(plan);
      emit(this.ctx, "plan.created", plan.id, null, { name: plan.name });
      return plan;
    });
  }

  /** Name, active flag and metadata can change; prices never do (create a new plan instead). */
  updatePlan(id: string, body: unknown): Plan {
    const patch = parsePlanPatch(body);
    return this.store.tx(() => {
      const plan = this.store.requirePlan(id);
      const next: Plan = { ...plan, name: patch.name ?? plan.name, active: patch.active ?? plan.active, metadata: patch.metadata ?? plan.metadata };
      this.store.putPlan(next);
      emit(this.ctx, "plan.updated", id, null, { fields: Object.keys(patch) });
      return next;
    });
  }

  // ----------------------------------------------------------------- coupons
  createCoupon(body: unknown): Coupon {
    const input = parseCouponInput(body);
    return this.store.tx(() => {
      const coupon: Coupon = { id: idFor("coupon"), ...input, code: normalizeCouponCode(input.code), redeemedCount: 0, active: true, createdAt: this.clock.now() };
      this.store.putCoupon(coupon);
      emit(this.ctx, "coupon.created", coupon.id, null, { code: coupon.code });
      return coupon;
    });
  }

  deactivateCoupon(id: string): Coupon {
    return this.store.tx(() => {
      const next = { ...this.store.requireCoupon(id), active: false };
      this.store.putCoupon(next);
      emit(this.ctx, "coupon.deactivated", id, null, {});
      return next;
    });
  }

  // --------------------------------------------------------- tax and policies
  createTaxRate(body: unknown): TaxRate {
    const input = parseTaxRateInput(body);
    return this.store.tx(() => {
      const rate: TaxRate = { id: idFor("taxRate"), ...input, active: true, createdAt: this.clock.now() };
      this.store.putTaxRate(rate);
      emit(this.ctx, "tax_rate.created", rate.id, null, { name: rate.name, country: rate.country });
      return rate;
    });
  }

  setTaxConfig(config: TaxConfig): TaxConfig {
    if (config.rounding !== "per_line" && config.rounding !== "per_invoice") throw new ValidationError("rounding must be per_line or per_invoice");
    this.store.setSetting("tax_config", config);
    return config;
  }

  setDunningPolicy(body: unknown): DunningPolicy {
    const policy = parseDunningPolicy(body);
    this.store.setSetting("dunning_policy", policy);
    return policy;
  }

  // ----------------------------------------------------------- subscriptions
  async createSubscription(body: unknown): Promise<CreatedSubscription> {
    const input = parseCreateSubscription(body);
    const made = this.store.tx(() => {
      const customer = this.store.requireCustomer(input.customerId);
      const plan = this.store.requirePlan(input.planId);
      if (customer.currency !== null && customer.currency !== plan.currency) {
        throw new ValidationError(`this customer is billed in ${customer.currency}; plan ${plan.id} is in ${plan.currency}`);
      }
      const now = input.startAt ?? this.clock.now();
      if (input.startAt !== null && input.startAt > this.clock.now()) throw new ValidationError("startAt cannot be in the future");
      let coupon: Coupon | undefined;
      if (input.couponCode !== null) {
        coupon = this.store.findCouponByCode(normalizeCouponCode(input.couponCode));
        if (!coupon) throw new NotFoundError("coupon", input.couponCode);
        const ok = checkRedeemable(coupon, now, plan.id, plan.currency);
        if (!ok.ok) throw new ValidationError(ok.reason ?? "the coupon cannot be used");
      }
      if (customer.currency === null) this.store.putCustomer({ ...customer, currency: plan.currency });
      const started = startSubscription({
        id: idFor("subscription"),
        customerId: customer.id,
        plan,
        quantity: input.quantity,
        now,
        ...(input.trialDays !== undefined ? { trialDays: input.trialDays } : {}),
        metadata: input.metadata,
        couponId: coupon?.id ?? null,
      });
      this.store.putSubscription(started.subscription);
      if (coupon) {
        this.store.putCoupon({ ...coupon, redeemedCount: coupon.redeemedCount + 1 });
        this.store.putRedemption(newRedemption(coupon, started.subscription.id, now));
        emit(this.ctx, "subscription.coupon_applied", started.subscription.id, customer.id, { couponId: coupon.id, code: coupon.code });
      }
      emit(this.ctx, "subscription.created", started.subscription.id, customer.id, { planId: plan.id, quantity: input.quantity, status: started.subscription.status });
      let invoice: Invoice | null = null;
      if (started.firstInvoicePeriod) {
        const { start, end } = started.firstInvoicePeriod;
        invoice = issue(this.ctx, {
          customer: this.store.requireCustomer(customer.id),
          subscription: started.subscription,
          currency: plan.currency,
          lines: [subscriptionLine(plan, input.quantity, start, end)],
          periodStart: start,
          periodEnd: end,
          applyCoupon: true,
        });
      }
      return { subscription: started.subscription, invoice };
    });
    const collection = made.invoice && made.invoice.status === "open" ? await collect(this.ctx, made.invoice.id) : null;
    return { subscription: this.store.requireSubscription(made.subscription.id), invoice: collection?.invoice ?? made.invoice, collection };
  }

  /** Change the plan, the quantity or both. The unused part of the old price is credited and the rest of the period billed at the new one. */
  async changeSubscription(id: string, body: unknown): Promise<{ subscription: Subscription; invoice: Invoice | null }> {
    const input = parseChangeSubscription(body);
    const done = this.store.tx(() => {
      const sub = this.store.requireSubscription(id);
      const oldPlan = this.store.requirePlan(sub.planId);
      const newPlan = input.planId ? this.store.requirePlan(input.planId) : oldPlan;
      const quantity = input.quantity ?? sub.quantity;
      if (newPlan.id === oldPlan.id && quantity === sub.quantity) throw new ValidationError("nothing to change");
      const now = this.clock.now();
      const customer = this.store.requireCustomer(sub.customerId);
      const change = changePlan(sub, oldPlan, newPlan, quantity, now);
      const next = change.subscription;
      this.store.updateSubscription(sub, next);
      if (newPlan.id !== oldPlan.id) emit(this.ctx, "subscription.plan_changed", id, sub.customerId, { from: oldPlan.id, to: newPlan.id });
      if (quantity !== sub.quantity) emit(this.ctx, "subscription.quantity_changed", id, sub.customerId, { from: sub.quantity, to: quantity });
      supersedePendingChanges(this.ctx, next, { plan: newPlan.id !== oldPlan.id, quantity: quantity !== sub.quantity });
      if (change.reanchored) detachMovedInTx(this.ctx, next, now);
      const invoice = billPlanChange(this.ctx, { customer, before: sub, after: next, oldPlan, newPlan, at: now, behavior: input.prorationBehavior, reanchored: change.reanchored, basis: "list" });
      if (invoice === null) return { subscription: next, invoice: null, immediate: false };
      return { subscription: next, invoice, immediate: input.prorationBehavior === "always_invoice" || change.reanchored };
    });
    let invoice = done.invoice;
    if (invoice && invoice.status === "open" && done.immediate) invoice = (await collect(this.ctx, invoice.id)).invoice;
    return { subscription: this.store.requireSubscription(id), invoice };
  }

  /** Cancel at the end of the paid period (the default) or right now, optionally crediting the unused time. */
  cancelSubscription(id: string, body: unknown): { subscription: Subscription; invoice: Invoice | null; credited: number } {
    const input = parseCancel(body);
    return this.store.tx(() => {
      const sub = this.store.requireSubscription(id);
      const now = this.clock.now();
      if (input.atPeriodEnd) {
        const next = scheduleCancel(sub, now, input.reason);
        if (next !== sub) {
          this.store.updateSubscription(sub, next);
          emit(this.ctx, "subscription.cancel_scheduled", id, sub.customerId, { at: sub.status === "trialing" ? sub.trialEnd : sub.currentPeriodEnd });
        }
        return { subscription: this.store.requireSubscription(id), invoice: null, credited: 0 };
      }
      const plan = this.store.requirePlan(sub.planId);
      const { invoice, credited } = billEarlyEnd(this.ctx, sub, plan, now, input.creditUnused);
      this.store.updateSubscription(sub, cancelNow(sub, now, input.reason));
      this.store.deleteRedemption(id);
      emit(this.ctx, "subscription.canceled", id, sub.customerId, { reason: input.reason, credited });
      cancelPendingChanges(this.ctx, sub, "the subscription was canceled");
      return { subscription: this.store.requireSubscription(id), invoice, credited };
    });
  }

  // ------------------------------------------------------- scheduled changes
  /** Schedule a future plan, quantity or coupon change, or a cancellation (docs/scheduled-changes.md). */
  scheduleChange(subscriptionId: string, body: unknown): ScheduledChange {
    return this.store.tx(() => scheduleChangeInTx(this.ctx, subscriptionId, body));
  }

  /** Withdraw a pending scheduled change. */
  cancelScheduledChange(subscriptionId: string, changeId: string): ScheduledChange {
    return this.store.tx(() => cancelChangeInTx(this.ctx, subscriptionId, changeId));
  }

  /** A subscription's scheduled changes in date order, settled ones included. */
  listScheduledChanges(subscriptionId: string): ScheduledChange[] {
    return this.store.listScheduledChanges(this.store.requireSubscription(subscriptionId).id);
  }

  undoCancel(id: string): Subscription {
    return this.store.tx(() => {
      const sub = this.store.requireSubscription(id);
      const next = unscheduleCancel(sub);
      if (next !== sub) {
        this.store.updateSubscription(sub, next);
        emit(this.ctx, "subscription.cancel_unscheduled", id, sub.customerId, {});
      }
      return next;
    });
  }

  pauseSubscription(id: string, body: unknown): Subscription {
    const input = parsePause(body);
    return this.store.tx(() => {
      const sub = this.store.requireSubscription(id);
      const next = pause(sub, this.clock.now(), input.resumesAt);
      this.store.updateSubscription(sub, next);
      emit(this.ctx, "subscription.paused", id, sub.customerId, { resumesAt: input.resumesAt });
      return next;
    });
  }

  async resumeSubscription(id: string): Promise<{ subscription: Subscription; invoice: Invoice | null }> {
    const made = this.store.tx(() => resumeInTx(this.ctx, id));
    if (made.invoice && made.invoice.status === "open") await collect(this.ctx, made.invoice.id);
    return { subscription: this.store.requireSubscription(id), invoice: made.invoice ? this.store.requireInvoice(made.invoice.id) : null };
  }

  // ------------------------------------------------------------------- usage
  /** Record metered usage. Safe to retry: the same idempotency key returns the first record. */
  recordUsage(subscriptionId: string, body: unknown): { record: UsageRecord; duplicate: boolean } {
    const input = parseUsageInput(body);
    return this.store.tx(() => {
      const sub = this.store.requireSubscription(subscriptionId);
      const plan = this.store.requirePlan(sub.planId);
      if (!plan.usage) throw new StateError("this plan has no metered price", { planId: plan.id });
      if (plan.usage.meter !== input.meter) throw new ValidationError(`this plan meters "${plan.usage.meter}", not "${input.meter}"`);
      if (sub.status === "canceled" || sub.status === "paused" || sub.status === "unpaid") throw new StateError(`usage cannot be recorded on a ${sub.status} subscription`, { id: sub.id });
      const now = this.clock.now();
      const ts = input.timestamp ?? now;
      if (ts > now + 5 * MINUTE) throw new ValidationError("timestamp is in the future");
      if (ts < sub.currentPeriodStart) throw new StateError("that usage belongs to a period that has already been invoiced", { periodStart: sub.currentPeriodStart });
      // A subscription that ends at the period end bills nothing after it: refuse usage it could never bill (BUG-30).
      if (sub.cancelAtPeriodEnd && ts >= sub.currentPeriodEnd) throw new StateError("the subscription ends before that time; usage after its end cannot be billed", { endsAt: sub.currentPeriodEnd });
      const existing = this.store.getUsageByKey(sub.id, input.idempotencyKey);
      if (existing) return { record: existing, duplicate: true };
      const record: UsageRecord = { id: idFor("usage"), subscriptionId: sub.id, meter: input.meter, quantity: input.quantity, timestamp: ts, idempotencyKey: input.idempotencyKey, createdAt: now };
      this.store.insertUsage(record);
      // The period's usage must stay billable (checkUsageCharge); otherwise this record is refused (rolled back).
      checkUsageCharge(plan.usage, input.quantity, plan.currency);
      if (plan.usage.aggregation === "sum") checkUsageCharge(plan.usage, this.store.usageSumInWindow(sub.id, input.meter, sub.currentPeriodStart, sub.currentPeriodEnd), plan.currency);
      emit(this.ctx, "usage.recorded", record.id, sub.customerId, { subscriptionId: sub.id, meter: input.meter, quantity: input.quantity });
      return { record, duplicate: false };
    });
  }

  // ------------------------------------------------------------ billing runs
  /**
   * Do everything that has come due by now: end trials, renew subscriptions (invoicing the period that starts and the
   * usage of the one that ended), apply scheduled cancellations and resumes, then charge the new invoices and
   * retry failed ones. Safe to run as often as you like, from any number of processes.
   */
  async runDue(): Promise<RunReport> {
    const errors: RunReport["errors"] = [];
    let processed = 0;
    let invoices = 0;
    const touched = new Set<string>();
    for (let round = 0; round < 1000; round++) {
      const due = this.store.dueSubscriptions(this.clock.now(), 200).filter((s) => !(touched.has(s.id) && errors.some((e) => e.subscriptionId === s.id)));
      if (due.length === 0) break;
      let progressed = false;
      for (const sub of due) {
        try {
          const made = this.store.tx(() => advanceOne(this.ctx, sub.id));
          if (made.advanced) {
            processed += 1;
            progressed = true;
            touched.add(sub.id);
          }
          invoices += made.invoices;
        } catch (e) {
          errors.push({ subscriptionId: sub.id, message: e instanceof Error ? e.message : String(e) });
          touched.add(sub.id);
        }
      }
      if (!progressed) break;
    }
    const collected = await collectDue(this.ctx);
    return { processed, invoices, collected, errors };
  }

  /**
   * The next invoice the billing run will issue for this subscription: its renewal (or trial end, or resume), on the
   * terms it will have then, scheduled changes included. Computed by running the real billing step at that moment in
   * a transaction that is rolled back; nothing is stored. See src/billing/preview.ts.
   */
  previewNextInvoice(subscriptionId: string): Invoice {
    return previewNextInvoice(this.ctx, subscriptionId);
  }

  // ---------------------------------------------------------------- invoices
  collectInvoice(id: string): Promise<CollectResult> {
    return collect(this.ctx, id);
  }

  voidInvoice(id: string): Invoice {
    return voidOpenInvoice(this.ctx, id);
  }

  markUncollectible(id: string): Invoice {
    return markInvoiceUncollectible(this.ctx, id);
  }

  payManually(id: string, reference: string): Invoice {
    if (reference.trim() === "") throw new ValidationError("a payment reference is required");
    return recordManualPayment(this.ctx, id, reference.trim());
  }

  refundPayment(body: unknown) {
    return refund(this.ctx, parseRefundInput(body));
  }

  /** Lets callers see and lock in a wrong-currency or missing-record problem early. */
  ensureCustomerExists(id: string): Customer {
    const c = this.store.getCustomer(id);
    if (!c || c.deletedAt !== null) throw new NotFoundError("customer", id);
    return c;
  }

  conflictIfExists(email: string): void {
    if (this.store.findCustomerByEmail(email)) throw new ConflictError("a customer with this email already exists", { email });
  }
}
