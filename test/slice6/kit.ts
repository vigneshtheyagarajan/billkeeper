import { Billing } from "../../src/billing/engine.js";
import type { DomainEvent } from "../../src/core/events.js";
import type { ScheduledChange } from "../../src/core/schedule.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import type { Store } from "../../src/storage/store.js";
import { Store as StoreClass } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";
import type { Logger } from "../../src/util/log.js";
import { at } from "../fixtures.js";

/** Shared set-up for the slice 6 tests: an engine on 31 Jan 2025 09:00 with monthly and yearly plans and a coupon. */
export function kit(opts: { logger?: Logger; path?: string } = {}) {
  const clock = new ManualClock(at(2025, 1, 31));
  const gateway = new FakeGateway();
  const store = StoreClass.open(opts.path ?? ":memory:");
  const billing = new Billing(store, gateway, clock, opts.logger ? { logger: opts.logger } : {});
  const plan = (name: string, unitAmount: number, unit = "month") =>
    billing.createPlan({ name, currency: "USD", interval: { unit, count: 1 }, pricing: { model: "per_unit", unitAmount } }).id;
  const basic = plan("Basic", 1000);
  const pro = plan("Pro", 1500);
  const yearly = plan("Yearly", 10000, "year");
  const coupon = billing.createCoupon({ code: "SAVE20", kind: "percent", percentOff: "20", duration: "forever" });
  const customer = billing.createCustomer({ email: "kit@example.com", name: "Kit" });
  const subscribe = async (planId = basic, extra: Record<string, unknown> = {}) =>
    (await billing.createSubscription({ customerId: customer.id, planId, quantity: 2, ...extra })).subscription.id;
  const events = (since = 0) => store.listEvents(since, 100_000);
  const run = async (when: number) => {
    clock.set(when);
    const r = await billing.runDue();
    if (r.errors.length) throw new Error(JSON.stringify(r.errors));
    return r;
  };
  return { clock, gateway, store, billing, basic, pro, yearly, coupon, customer, subscribe, events, run };
}

export const SCHEDULE_EVENT_TYPES = [
  "subscription.change_scheduled",
  "subscription.scheduled_change_applied",
  "subscription.scheduled_change_skipped",
  "subscription.scheduled_change_canceled",
] as const;

/** The payload fields every scheduled-change event carries (docs/events.md). */
export const COMMON_FIELDS = ["payloadVersion", "changeId", "subscriptionId", "effectiveAt", "action", "alignedToRenewal", "status", "note", "createdAt", "settledAt"] as const;

export type Rebuilt = Pick<ScheduledChange, "id" | "subscriptionId" | "effectiveAt" | "action" | "status" | "note" | "createdAt" | "settledAt"> & { alignedToRenewal: boolean };

/** Every scheduled change, rebuilt from the event log alone: each event carries the change as it stands after it. */
export function rebuildFromEvents(events: readonly DomainEvent[]): Map<string, Rebuilt> {
  const out = new Map<string, Rebuilt>();
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    if (!(SCHEDULE_EVENT_TYPES as readonly string[]).includes(e.type)) continue;
    const d = e.data as Record<string, any>;
    if (d["payloadVersion"] !== 1) throw new Error(`event ${e.seq}: unknown payloadVersion ${d["payloadVersion"]}`);
    out.set(d["changeId"], {
      id: d["changeId"], subscriptionId: d["subscriptionId"], effectiveAt: d["effectiveAt"], action: d["action"],
      alignedToRenewal: d["alignedToRenewal"], status: d["status"], note: d["note"], createdAt: d["createdAt"], settledAt: d["settledAt"],
    });
  }
  return out;
}

/** The same shape, from the table. */
export function fromTables(store: Store): Map<string, Rebuilt> {
  const out = new Map<string, Rebuilt>();
  for (const r of store.db.all("SELECT data FROM scheduled_changes ORDER BY id")) {
    const c = JSON.parse(String(r["data"])) as ScheduledChange;
    out.set(c.id, { id: c.id, subscriptionId: c.subscriptionId, effectiveAt: c.effectiveAt, action: c.action, alignedToRenewal: c.alignedToRenewal === true, status: c.status, note: c.note, createdAt: c.createdAt, settledAt: c.settledAt });
  }
  return out;
}
