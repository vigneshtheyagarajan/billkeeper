/**
 * A ready-to-use billing engine for tests: a fresh in-memory SQLite database (all migrations applied), a scriptable
 * FakeGateway and a ManualClock, wired into the real `Billing` class. Nothing is mocked below the gateway.
 *
 *   const t = useBilling();                       // closed automatically when the test ends
 *   const { customer, subscription, invoice } = await t.subscribe({ plan: { pricing: { model: "flat", amount: 4900 } } });
 *   t.advanceDays(31);
 *   await t.run();                                // runDue(); fails the test if any subscription errored
 *   t.expectHealthy();                            // verifyIntegrity() finds nothing
 */
import { expect, onTestFinished } from "vitest";
import { Billing, type CreatedSubscription, type RunReport } from "../../src/billing/engine.js";
import type { BillingOptions, Ctx } from "../../src/billing/context.js";
import { type IntegrityReport, verifyIntegrity } from "../../src/billing/integrity.js";
import type { Customer } from "../../src/core/customer.js";
import type { DomainEvent, EventType } from "../../src/core/events.js";
import type { Plan } from "../../src/core/plans.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import type { PaymentGateway } from "../../src/gateway/gateway.js";
import { Store } from "../../src/storage/store.js";
import { DAY, ManualClock } from "../../src/util/clock.js";

/** Mid-month, mid-morning: far from month ends and midnight unless a test moves it there on purpose. */
export const DEFAULT_START = "2026-01-15T09:30:00.000Z";

/** Request-shaped plan body (what POST /v1/plans accepts). Anything left out gets a default. */
export type PlanBody = Record<string, unknown>;
export type CustomerBody = Record<string, unknown>;

export interface SubscribeArgs {
  /** An existing customer, or a body to create one with. */
  readonly customer?: Customer | CustomerBody;
  /** An existing plan, or a body to create one with. */
  readonly plan?: Plan | PlanBody;
  /** Extra fields for POST /v1/subscriptions (quantity, trialDays, couponCode, startAt, metadata). */
  readonly body?: Record<string, unknown>;
}

export interface Subscribed extends CreatedSubscription {
  readonly customer: Customer;
  readonly plan: Plan;
}

export interface TestBilling<G extends PaymentGateway = FakeGateway> {
  readonly billing: Billing;
  readonly store: Store;
  readonly gateway: G;
  readonly clock: ManualClock;
  readonly ctx: Ctx;
  now(): number;
  /** Move the clock to an ISO time (with zone) or epoch ms. Moving backwards is allowed but rarely what you want. */
  at(time: string | number): number;
  advance(ms: number): number;
  advanceDays(days: number): number;
  plan(body?: PlanBody): Plan;
  customer(body?: CustomerBody): Customer;
  subscribe(args?: SubscribeArgs): Promise<Subscribed>;
  /** billing.runDue(). Fails the test when the report has errors unless `allowErrors` is set. */
  run(opts?: { allowErrors?: boolean }): Promise<RunReport>;
  /** All stored events in order, optionally only one type. */
  events(type?: EventType): DomainEvent[];
  eventTypes(): EventType[];
  /** verifyIntegrity(); fails the test on any finding (warnings too, unless `allowWarnings`). */
  expectHealthy(opts?: { allowWarnings?: boolean }): IntegrityReport;
  close(): void;
}

export interface MakeBillingOptions<G extends PaymentGateway> {
  readonly start?: string | number;
  readonly gateway?: G;
  readonly options?: Partial<BillingOptions>;
  /** Path of a database file; defaults to a private in-memory database. */
  readonly dbPath?: string;
}

function isStored(v: object): v is { id: string } {
  return typeof (v as { id?: unknown }).id === "string";
}

export function makeBilling<G extends PaymentGateway = FakeGateway>(opts: MakeBillingOptions<G> = {}): TestBilling<G> {
  const store = Store.open(opts.dbPath ?? ":memory:");
  const clock = new ManualClock(opts.start ?? DEFAULT_START);
  const gateway = (opts.gateway ?? new FakeGateway()) as G;
  const billing = new Billing(store, gateway, clock, opts.options ?? {});
  let seq = 0;
  let closed = false;

  const t: TestBilling<G> = {
    billing,
    store,
    gateway,
    clock,
    ctx: billing.ctx,
    now: () => clock.now(),
    at(time) {
      clock.set(time);
      return clock.now();
    },
    advance: (ms) => clock.advance(ms),
    advanceDays: (days) => clock.advance(days * DAY),
    plan(body = {}) {
      seq += 1;
      return billing.createPlan({
        name: `Plan ${seq}`,
        currency: "USD",
        interval: { unit: "month", count: 1 },
        pricing: { model: "flat", amount: 1000 },
        ...body,
      });
    },
    customer(body = {}) {
      seq += 1;
      return billing.createCustomer({ email: `customer-${seq}@example.test`, name: `Customer ${seq}`, ...body });
    },
    async subscribe(args = {}) {
      const customer = args.customer && isStored(args.customer) ? (args.customer as Customer) : t.customer(args.customer ?? {});
      const plan = args.plan && isStored(args.plan) ? (args.plan as Plan) : t.plan(args.plan ?? {});
      const made = await billing.createSubscription({ customerId: customer.id, planId: plan.id, ...(args.body ?? {}) });
      return { ...made, customer: store.requireCustomer(customer.id), plan };
    },
    async run(runOpts = {}) {
      const report = await billing.runDue();
      if (!runOpts.allowErrors) expect(report.errors, "runDue reported errors").toEqual([]);
      return report;
    },
    events: (type) => store.listEvents(0, 1_000_000, type ?? null),
    eventTypes: () => store.listEvents(0, 1_000_000).map((e) => e.type),
    expectHealthy(hOpts = {}) {
      const report = verifyIntegrity(billing.ctx);
      const relevant = hOpts.allowWarnings ? report.findings.filter((f) => f.severity === "error") : report.findings;
      expect(relevant, "verifyIntegrity findings").toEqual([]);
      return report;
    },
    close() {
      if (closed) return;
      closed = true;
      store.close();
    },
  };
  return t;
}

/** makeBilling() inside a test, closed automatically when that test finishes (pass or fail). */
export function useBilling<G extends PaymentGateway = FakeGateway>(opts: MakeBillingOptions<G> = {}): TestBilling<G> {
  const t = makeBilling(opts);
  onTestFinished(() => t.close());
  return t;
}
