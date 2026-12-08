import { describe, expect, it } from "vitest";
import { dispatchDue } from "../../src/billing/dispatcher.js";
import { Billing } from "../../src/billing/engine.js";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { matchesPattern } from "../../src/core/events.js";
import type { Webhook } from "../../src/core/webhooks.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { DAY, HOUR, ManualClock } from "../../src/util/clock.js";
import { isBillingError } from "../../src/util/errors.js";
import { at } from "../fixtures.js";
import { fromTables, rebuildFromEvents } from "./kit.js";

/**
 * The randomized test of test/billing/random-sequences.test.ts (which stays as it is), extended to the event log, the
 * webhook deliveries and the integrity checks. After every step:
 * 1. every scheduled change rebuilt from the events alone equals the table;
 * 2. every event has exactly one delivery per active endpoint whose filter matches it, and none for the others;
 *    every few steps the deliveries are dispatched, and no delivery is ever sent twice;
 * 3. `billkeeper verify` finds nothing, not even a warning.
 * SLICE6_SEEDS / SLICE6_STEPS / SLICE6_FIRST_SEED make it longer (the defaults keep the file under three seconds).
 */

const FIRST = Number(process.env["SLICE6_FIRST_SEED"] ?? 1);
const SEEDS = Array.from({ length: Number(process.env["SLICE6_SEEDS"] ?? 2) }, (_, i) => FIRST + i);
const STEPS = Number(process.env["SLICE6_STEPS"] ?? 50);

function generator(seed: number) {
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

function world(seed: number) {
  const r = generator(seed);
  const clock = new ManualClock(at(2025, 1, 31) + r.int(0, 23) * HOUR);
  const gateway = new FakeGateway();
  const billing = new Billing(Store.open(), gateway, clock);
  const store = billing.store;
  const hooks: Webhook[] = [
    { id: "whk_all0000000000000", url: "https://example.com/all", secret: "whsec_all_0000000000", events: ["*"], active: true, createdAt: clock.now() },
    { id: "whk_subs000000000000", url: "https://example.com/subs", secret: "whsec_subs_000000000", events: ["subscription.*"], active: true, createdAt: clock.now() },
    { id: "whk_some000000000000", url: "https://example.com/some", secret: "whsec_some_000000000", events: ["invoice.paid", "subscription.scheduled_change_applied", "subscription.scheduled_change_canceled"], active: true, createdAt: clock.now() },
    { id: "whk_off0000000000000", url: "https://example.com/off", secret: "whsec_off_0000000000", events: ["*"], active: false, createdAt: clock.now() },
  ];
  for (const h of hooks) store.putWebhook(h);
  const month = { unit: "month", count: 1 };
  const plans = [
    billing.createPlan({ name: "Basic", currency: "USD", interval: month, pricing: { model: "flat", amount: 2999 } }),
    billing.createPlan({ name: "Seats", currency: "USD", interval: month, pricing: { model: "per_unit", unitAmount: 1234 } }),
    billing.createPlan({ name: "Quarterly", currency: "USD", interval: { unit: "month", count: 3 }, pricing: { model: "flat", amount: 7999 } }),
    billing.createPlan({ name: "Yearly", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "per_unit", unitAmount: 11111 } }),
  ];
  const coupons = [
    billing.createCoupon({ code: "SAVE20", kind: "percent", percentOff: "20", duration: "forever" }),
    billing.createCoupon({ code: "ONCE", kind: "percent", percentOff: "50", duration: "once", maxRedemptions: 3 }),
  ];
  const customer = billing.createCustomer({ email: `r${seed}@example.com`, name: `R ${seed}` });
  return { r, clock, gateway, billing, store, hooks, plans, coupons, customer, sent: new Set<string>() };
}

type World = ReturnType<typeof world>;

async function step(w: World): Promise<string> {
  const { r, billing, clock } = w;
  const sub = w.store.listSubscriptionsForCustomer(w.customer.id).find((s) => s.status !== "canceled");
  if (!sub) {
    const body = { customerId: w.customer.id, planId: r.pick(w.plans).id, quantity: r.int(1, 4), ...(r.chance(0.3) ? { trialDays: r.int(1, 20) } : {}), ...(r.chance(0.3) ? { couponCode: r.pick(w.coupons).code } : {}) };
    await billing.createSubscription(body);
    return "subscribe";
  }
  const pending = w.store.pendingScheduledChanges(sub.id);
  const kind = r.pick(["advance", "advance", "advance", "boundary", "toChange", "schedule", "schedule", "schedule", "unschedule", "change", "cancelNow", "cancelAtEnd", "undo", "pause", "resume", "card", "pay", "archive"]);
  switch (kind) {
    case "advance":
      clock.advance(r.chance(0.1) ? r.int(32, 70) * DAY : r.int(1, 15 * 24) * HOUR);
      return kind;
    case "boundary": {
      const to = sub.status === "paused" ? sub.resumesAt : sub.currentPeriodEnd;
      if (to !== null && to > clock.now()) clock.set(to);
      return kind;
    }
    case "toChange": {
      const c = pending.find((x) => x.effectiveAt > clock.now());
      if (c) clock.set(c.effectiveAt);
      return kind;
    }
    case "schedule": {
      const body: Record<string, unknown> = r.chance(0.4) ? { atPeriodEnd: true } : { effectiveAt: clock.now() + r.int(1, 50 * 24) * HOUR };
      const what = r.int(0, 7);
      if (what === 0) body["cancel"] = true;
      else {
        if (what <= 3) body["planId"] = r.pick(w.plans).id;
        if (what >= 3) body["quantity"] = r.int(1, 6);
        if (what === 5) body["couponCode"] = r.pick(w.coupons).code;
        if (what === 6) body["removeCoupon"] = true;
      }
      billing.scheduleChange(sub.id, body);
      return `schedule ${JSON.stringify(body)}`;
    }
    case "unschedule":
      if (pending.length) billing.cancelScheduledChange(sub.id, r.pick(pending).id);
      return kind;
    case "change":
      await billing.changeSubscription(sub.id, r.chance(0.5) ? { planId: r.pick(w.plans).id } : { quantity: r.int(1, 6) });
      return kind;
    case "cancelNow":
      if (r.chance(0.4)) billing.cancelSubscription(sub.id, { atPeriodEnd: false });
      return kind;
    case "cancelAtEnd":
      billing.cancelSubscription(sub.id, { atPeriodEnd: true });
      return kind;
    case "undo":
      billing.undoCancel(sub.id);
      return kind;
    case "pause":
      billing.pauseSubscription(sub.id, { resumesAt: r.chance(0.4) ? null : clock.now() + r.int(1, 30 * 24) * HOUR });
      return kind;
    case "resume":
      await billing.resumeSubscription(sub.id);
      return kind;
    case "card":
      if (r.chance(0.5)) w.gateway.decline(w.customer.id, "insufficient_funds");
      else w.gateway.accept(w.customer.id);
      return kind;
    case "pay":
      for (const i of w.store.listInvoicesForCustomer(w.customer.id)) if (i.status === "open" || i.status === "uncollectible") billing.payManually(i.id, "wire");
      return kind;
    case "archive": {
      const p = r.pick(w.plans);
      billing.updatePlan(p.id, { active: !w.store.requirePlan(p.id).active });
      return kind;
    }
  }
  return kind;
}

/** 2. Exactly one delivery per (active, matching endpoint, event); none for the others. */
function checkDeliveries(w: World): void {
  const have = new Set(w.store.db.all("SELECT webhook_id, event_seq FROM deliveries").map((r) => `${r["webhook_id"]}#${r["event_seq"]}`));
  const rows = w.store.db.all("SELECT webhook_id, event_seq, COUNT(*) AS n FROM deliveries GROUP BY webhook_id, event_seq HAVING n > 1");
  expect(rows).toEqual([]);
  const want = new Set<string>();
  for (const e of w.store.listEvents(0, 1_000_000)) {
    for (const h of w.hooks) if (h.active && h.events.some((p) => matchesPattern(e.type, p))) want.add(`${h.id}#${e.seq}`);
  }
  expect([...have].sort()).toEqual([...want].sort());
}

describe("random sequences: events, deliveries and integrity after every step", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}`, async () => {
      const w = world(seed);
      const log: string[] = [];
      try {
        for (let i = 0; i < STEPS; i++) {
          let line: string;
          try {
            line = await step(w);
          } catch (e) {
            if (!isBillingError(e)) throw e;
            line = `refused: ${e.message}`;
          }
          const run = await w.billing.runDue();
          log.push(`${i}. ${new Date(w.clock.now()).toISOString()} ${line}`);
          expect(run.errors).toEqual([]);
          expect(rebuildFromEvents(w.store.listEvents(0, 1_000_000))).toEqual(fromTables(w.store));
          checkDeliveries(w);
          if (i % 10 === 9) {
            const report = await dispatchDue(w.billing.ctx, {
              limit: 100_000,
              fetcher: async (_u, init) => {
                const id = init.headers["billkeeper-delivery"] as string;
                expect(w.sent.has(id), `delivery ${id} sent twice`).toBe(false);
                w.sent.add(id);
                return { status: 200 };
              },
            });
            expect(report.dead + report.retrying).toBe(0);
            expect(w.store.db.get("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'pending' AND webhook_id <> 'whk_off0000000000000'")?.["n"]).toBe(0);
          }
          expect(verifyIntegrity(w.billing.ctx).findings).toEqual([]);
        }
        expect(w.store.listScheduledChanges(w.store.listSubscriptionsForCustomer(w.customer.id)[0]!.id).length + w.sent.size).toBeGreaterThan(0);
      } catch (e) {
        throw new Error(`${e instanceof Error ? e.message : String(e)}\n\nrerun with SLICE6_FIRST_SEED=${seed} SLICE6_SEEDS=1\n${log.join("\n")}`, { cause: e });
      }
    });
  }
});
