import { describe, expect, it } from "vitest";
import { DAY, HOUR } from "../../src/util/clock.js";
import { isBillingError } from "../../src/util/errors.js";
import { at } from "../fixtures.js";
import { checkWindow, engine, generator } from "./kit.js";

/**
 * The forecast against the real billing run. Each sequence alternates:
 * 1. a random phase: random actions (subscribe, schedule, change, cancel, pause, resume, cards that decline or time
 *    out, voided and manually paid invoices, archived plans, a changed dunning policy) with the billing run in between
 *    and time moving forward;
 * 2. a forecast window (kit.ts checkWindow): take the forecast for 1 to 4 months, make the cards behave as the forecast
 *    assumes, run the real billing run on time up to each forecast point and compare the real state there with the
 *    forecast row: MRR, subscriptions, at-risk MRR and every movement, per currency.
 * FORECAST_SEEDS / FORECAST_FIRST_SEED / FORECAST_WINDOWS make it longer.
 */

const FIRST = Number(process.env["FORECAST_FIRST_SEED"] ?? 1);
const SEEDS = Array.from({ length: Number(process.env["FORECAST_SEEDS"] ?? 4) }, (_, i) => FIRST + i);
const WINDOWS = Number(process.env["FORECAST_WINDOWS"] ?? 5);

function world(seed: number) {
  const r = generator(seed);
  const e = engine(at(2025, 1, 31) + r.int(0, 23) * HOUR);
  const { billing, clock } = e;
  const month = (count = 1) => ({ unit: "month", count });
  const plans = [
    billing.createPlan({ name: "Basic", currency: "USD", interval: month(), pricing: { model: "flat", amount: 2999 } }),
    billing.createPlan({ name: "Seats", currency: "USD", interval: month(), pricing: { model: "per_unit", unitAmount: 1234 } }),
    billing.createPlan({ name: "Quarterly", currency: "USD", interval: month(3), pricing: { model: "flat", amount: 7999 } }),
    billing.createPlan({ name: "Yearly", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "per_unit", unitAmount: 29999 } }),
    billing.createPlan({ name: "Weekly", currency: "EUR", interval: { unit: "week", count: 1 }, pricing: { model: "flat", amount: 999 } }),
    billing.createPlan({ name: "Volume", currency: "EUR", interval: month(), pricing: { model: "tiered_volume", tiers: [{ upTo: 3, unitAmount: 1500 }, { upTo: null, unitAmount: 1200 }] } }),
    billing.createPlan({ name: "Bimonthly", currency: "EUR", interval: month(2), pricing: { model: "flat", amount: 4501 } }),
    billing.createPlan({ name: "Free", currency: "EUR", interval: month(), pricing: { model: "flat", amount: 0 } }),
  ];
  const coupons = [
    billing.createCoupon({ code: "SAVE20", kind: "percent", percentOff: "20", duration: "forever" }),
    billing.createCoupon({ code: "ONCE", kind: "percent", percentOff: "50", duration: "once", maxRedemptions: 2 }),
    billing.createCoupon({ code: "SOON", kind: "percent", percentOff: "10", duration: "forever", expiresAt: clock.now() + r.int(20, 200) * DAY }),
    billing.createCoupon({ code: "EURFIX", kind: "fixed", amountOff: 500, currency: "EUR", duration: "repeating", durationInvoices: 2, maxRedemptions: 3 }),
  ];
  const customers = Array.from({ length: 4 }, (_, i) => billing.createCustomer({ email: `f${seed}-${i}@example.com`, name: `F ${seed} ${i}` }));
  return { ...e, r, plans, coupons, customers };
}

type World = ReturnType<typeof world>;

const KINDS = [
  "schedule", "schedule", "schedule", "schedule", "onTheFirst", "race", "pauseHeld", "pauseBriefly", "change", "cancelNow", "cancelAtEnd", "undo",
  "pause", "resume", "card", "card", "flaky", "void", "pay", "archive", "dunning", "wait", "unschedule", "batch",
] as const;

/** One random action at the current time. Returns a line for the log. */
async function act(w: World): Promise<string> {
  const { r, billing, store, clock } = w;
  const customer = r.pick(w.customers);
  const live = store.listSubscriptionsForCustomer(customer.id).filter((s) => s.status !== "canceled");
  const sub = live.length ? r.pick(live) : null;
  const kind = sub === null || r.chance(0.1) ? "subscribe" : r.pick(KINDS);
  const now = clock.now();
  const s = sub!;
  const update = (): Record<string, unknown> => {
    const body: Record<string, unknown> = {};
    const what = r.int(0, 8);
    if (what === 0) body["cancel"] = true;
    else {
      if (what <= 3 || what === 8) body["planId"] = r.pick(w.plans).id;
      if (what >= 3) body["quantity"] = r.int(1, 7);
      if (what === 5 || what === 8) body["couponCode"] = r.pick(w.coupons).code;
      if (what === 6) body["removeCoupon"] = true;
    }
    return body;
  };
  switch (kind) {
    case "subscribe":
    case "batch": {
      const plan = r.pick(w.plans);
      const n = kind === "batch" ? r.int(2, 3) : 1;
      const body: Record<string, unknown> = { planId: plan.id, quantity: r.int(1, 6) };
      if (r.chance(0.3)) body["trialDays"] = r.int(1, 40);
      if (r.chance(0.25)) body["couponCode"] = r.pick(w.coupons).code;
      // A batch: several customers on the same plan at the same instant, so they renew (and change) together.
      for (let i = 0; i < n; i++) await billing.createSubscription({ ...body, customerId: (i === 0 ? customer : r.pick(w.customers)).id });
      return `subscribe x${n} ${JSON.stringify(body)}`;
    }
    case "schedule": {
      const body = { ...(r.chance(0.4) ? { atPeriodEnd: true } : { effectiveAt: now + r.int(1, 120 * 24) * HOUR }), ...update() };
      billing.scheduleChange(s.id, body);
      return `schedule ${s.id} ${JSON.stringify(body)}`;
    }
    case "onTheFirst": {
      // Exactly on a forecast point (00:00 UTC on the 1st): it belongs to that row.
      const d = new Date(now);
      const body = { effectiveAt: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + r.int(1, 3), 1), ...update() };
      billing.scheduleChange(s.id, body);
      return `schedule ${s.id} ${JSON.stringify(body)}`;
    }
    case "race": {
      // Two subscriptions renewing at the same instant both take the capped coupon there: only the first can.
      const same = store.listSubscriptions(null, 500, null).items.filter((x) => x.id !== s.id && x.status === s.status && x.currentPeriodEnd === s.currentPeriodEnd);
      const other = same.length ? r.pick(same) : null;
      const plan = r.pick(w.plans.filter((p) => p.currency === store.requirePlan(s.planId).currency));
      for (const x of other ? [s, other] : [s]) billing.scheduleChange(x.id, { atPeriodEnd: true, planId: plan.id, couponCode: "ONCE" });
      return `race ${s.id} ${other?.id ?? "(alone)"} -> ${plan.id} + ONCE`;
    }
    case "pauseHeld": {
      // Paused with a resume date, and an update dated during the pause: it is held and applies at the resume.
      const resumesAt = now + r.int(5, 60) * DAY;
      billing.pauseSubscription(s.id, { resumesAt });
      const body = { effectiveAt: now + r.int(1, (resumesAt - now) / HOUR - 1) * HOUR, ...update() };
      billing.scheduleChange(s.id, body);
      return `pause ${s.id} until ${new Date(resumesAt).toISOString()} with ${JSON.stringify(body)}`;
    }
    case "pauseBriefly": {
      // A change attached to the renewal, then a short pause that re-anchors the schedule: the change is detached.
      billing.scheduleChange(s.id, { atPeriodEnd: true, ...update() });
      const resumesAt = now + r.int(1, 72) * HOUR;
      billing.pauseSubscription(s.id, { resumesAt });
      return `schedule at period end and pause ${s.id} until ${new Date(resumesAt).toISOString()}`;
    }
    case "unschedule": {
      const pending = store.pendingScheduledChanges(s.id);
      if (pending.length) billing.cancelScheduledChange(s.id, r.pick(pending).id);
      return kind;
    }
    case "change": {
      const body = r.chance(0.5) ? { planId: r.pick(w.plans).id } : { quantity: r.int(1, 7) };
      await billing.changeSubscription(s.id, body);
      return `change ${s.id} ${JSON.stringify(body)}`;
    }
    case "cancelNow":
      billing.cancelSubscription(s.id, { atPeriodEnd: false });
      return `cancel now ${s.id}`;
    case "cancelAtEnd":
      billing.cancelSubscription(s.id, { atPeriodEnd: true });
      return `cancel at end ${s.id}`;
    case "undo":
      billing.undoCancel(s.id);
      return `undo ${s.id}`;
    case "pause": {
      const resumesAt = r.chance(0.3) ? null : now + r.int(1, 90 * 24) * HOUR;
      billing.pauseSubscription(s.id, { resumesAt });
      return `pause ${s.id} until ${resumesAt === null ? "further notice" : new Date(resumesAt).toISOString()}`;
    }
    case "resume":
      await billing.resumeSubscription(s.id);
      return `resume ${s.id}`;
    case "card":
      if (w.gateway.declined.has(customer.id)) w.gateway.declined.delete(customer.id);
      else w.gateway.declined.add(customer.id);
      return `card ${customer.id} ${w.gateway.declined.has(customer.id) ? "declines" : "pays"}`;
    case "flaky":
      if (w.gateway.throwing.has(customer.id)) w.gateway.throwing.delete(customer.id);
      else w.gateway.throwing.add(customer.id);
      return `gateway ${w.gateway.throwing.has(customer.id) ? "times out" : "answers"} for ${customer.id}`;
    case "void": {
      const open = store.listInvoicesForCustomer(customer.id).filter((i) => i.status === "open");
      if (open.length) billing.voidInvoice(r.pick(open).id);
      return `void ${customer.id}`;
    }
    case "pay": {
      const open = store.listInvoicesForCustomer(customer.id).filter((i) => i.status === "open" || i.status === "uncollectible");
      if (open.length) billing.payManually(r.pick(open).id, "wire");
      return `pay ${customer.id}`;
    }
    case "archive": {
      const p = r.pick(w.plans);
      billing.updatePlan(p.id, { active: !store.requirePlan(p.id).active });
      return `archive toggle ${p.id}`;
    }
    case "dunning": {
      const body = { retryDays: r.pick([[], [1], [1, 3], [1, 3, 5, 7], [2, 10], [20, 30], [30, 30, 30]]), finalAction: r.pick(["cancel", "mark_unpaid", "pause"]) };
      billing.setDunningPolicy(body);
      return `dunning ${JSON.stringify(body)}`;
    }
    case "wait": {
      clock.advance(r.int(1, 20 * 24) * HOUR);
      const run = await billing.runDue();
      expect(run.errors).toEqual([]);
      return `wait to ${new Date(clock.now()).toISOString()}`;
    }
  }
}

/** How many compared rows had each kind of movement, and the events of every window, over every seed run here. */
const seenKinds = new Map<string, number>();
const seenEvents = new Map<string, number>();

describe("the MRR forecast matches what the billing run then does", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}`, async () => {
      const w = world(seed);
      const log: string[] = [];
      try {
        for (let k = 0; k < WINDOWS; k++) {
          const actions = w.r.int(10, 30);
          for (let i = 0; i < actions; i++) {
            let line: string;
            try {
              line = await act(w);
            } catch (e) {
              if (!isBillingError(e)) throw e;
              line = `refused: ${e.message}`;
            }
            if (w.r.chance(0.3)) {
              w.clock.advance(w.r.int(1, 72) * HOUR);
              const run = await w.billing.runDue();
              expect(run.errors).toEqual([]);
            }
            log.push(`${new Date(w.clock.now()).toISOString()} ${line}`);
          }
          log.push(`window ${k} from ${new Date(w.clock.now()).toISOString()}`);
          const res = await checkWindow(w, w.r.int(1, 4), `seed ${seed} window ${k}`);
          for (const c of res.forecast.currencies) {
            for (const m of c.months) for (const x of ["new", "expansion", "contraction", "churn", "atRisk"] as const) if (m[x] !== 0) seenKinds.set(x, (seenKinds.get(x) ?? 0) + 1);
          }
          for (const [t, n] of res.events) seenEvents.set(t, (seenEvents.get(t) ?? 0) + n);
        }
      } catch (e) {
        throw new Error(`${e instanceof Error ? e.message : String(e)}\n\nrerun with FORECAST_FIRST_SEED=${seed} FORECAST_SEEDS=1\n${log.join("\n")}`, { cause: e });
      }
    });
  }

  it("the sequences reached every kind of movement and the run's dunning, resume and change paths", () => {
    if (SEEDS.length < 4) return;
    if (process.env["FORECAST_STATS"]) console.log(JSON.stringify({ rows: Object.fromEntries(seenKinds), events: Object.fromEntries([...seenEvents].sort()) }, null, 1));
    for (const k of ["new", "expansion", "contraction", "churn", "atRisk"]) expect(seenKinds.get(k) ?? 0, k).toBeGreaterThan(0);
    for (const t of ["subscription.trial_ended", "subscription.resumed", "subscription.scheduled_change_applied", "subscription.canceled", "invoice.uncollectible"]) {
      expect(seenEvents.get(t) ?? 0, t).toBeGreaterThan(0);
    }
  });
});
