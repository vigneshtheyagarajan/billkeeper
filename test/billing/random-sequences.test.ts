import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Billing } from "../../src/billing/engine.js";
import { verifyIntegrity } from "../../src/billing/integrity.js";
import { customerStatement } from "../../src/billing/statements.js";
import type { Invoice } from "../../src/core/invoice.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { backupTo } from "../../src/storage/backup.js";
import { Store } from "../../src/storage/store.js";
import { DAY, HOUR, ManualClock } from "../../src/util/clock.js";
import { isBillingError } from "../../src/util/errors.js";
import { at } from "../fixtures.js";
import { money } from "./helpers.js";

/**
 * Long random sequences of everything that can happen to a subscription, with the billing run between every two
 * events. After every step:
 * 1. `billkeeper verify` finds nothing, not even a warning;
 * 2. the money adds up: every balance movement is explained by an invoice or a cancellation, every payment and
 *    gateway charge is counted exactly once, and the customer's statement agrees with the invoices;
 * 3. the upcoming-invoice preview equals the invoice a real run produces at that moment, on a copy of the database.
 * A failure prints the seed and the steps so far; rerun one seed with SEED=<n>. A longer campaign:
 * FIRST_SEED=301 SEEDS=300 STEPS=60 npx vitest run test/billing/random-sequences.test.ts (about 7 minutes).
 */

const FIRST = Number(process.env["FIRST_SEED"] ?? 1);
const SEEDS = process.env["SEED"] ? [Number(process.env["SEED"])] : Array.from({ length: Number(process.env["SEEDS"] ?? 16) }, (_, i) => FIRST + i);
const STEPS = Number(process.env["STEPS"] ?? 40);

/** A small deterministic generator (mulberry32), so every seed replays exactly. */
function generator(seed: number) {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number): number => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T;
  const chance = (p: number): boolean => next() < p;
  return { next, int, pick, chance };
}

const dir = mkdtempSync(join(tmpdir(), "billkeeper-random-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function world(seed: number) {
  const r = generator(seed);
  const clock = new ManualClock(at(2025, 1, 31) + r.int(0, 23) * HOUR);
  const gateway = new FakeGateway();
  const store = Store.open();
  const billing = new Billing(store, gateway, clock);
  const month = (count = 1) => ({ unit: "month", count });
  const plans = [
    billing.createPlan({ name: "Basic", currency: "USD", interval: month(), pricing: { model: "flat", amount: 2999 } }),
    billing.createPlan({ name: "Pro", currency: "USD", interval: month(), pricing: { model: "flat", amount: 4999 } }),
    billing.createPlan({ name: "Seats", currency: "USD", interval: month(), pricing: { model: "per_unit", unitAmount: 1234 } }),
    billing.createPlan({
      name: "Metered", currency: "USD", interval: month(), pricing: { model: "flat", amount: 1000 },
      usage: { meter: "calls", aggregation: "sum", includedUnits: 100, pricing: { model: "per_unit", unitAmount: 3 } },
    }),
    billing.createPlan({ name: "Quarterly", currency: "USD", interval: month(3), pricing: { model: "flat", amount: 7999 } }),
    billing.createPlan({ name: "Yearly", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "flat", amount: 29999 } }),
    billing.createPlan({ name: "Seats Yearly", currency: "USD", interval: { unit: "year", count: 1 }, pricing: { model: "per_unit", unitAmount: 11111 } }),
  ];
  const coupons = [
    billing.createCoupon({ code: "SAVE20", kind: "percent", percentOff: "20", duration: "forever" }),
    billing.createCoupon({ code: "FIVEOFF", kind: "fixed", amountOff: 500, currency: "USD", duration: "forever" }),
    billing.createCoupon({ code: "HALFONCE", kind: "percent", percentOff: "50", duration: "once" }),
    billing.createCoupon({ code: "TENX3", kind: "percent", percentOff: "10", duration: "repeating", durationInvoices: 3 }),
    billing.createCoupon({ code: "LIMITED", kind: "percent", percentOff: "15", duration: "forever", maxRedemptions: 2 }),
  ];
  const taxed = r.chance(0.5);
  if (taxed) {
    billing.createTaxRate({ name: "VAT", country: "DE", percent: "19" });
    billing.setTaxConfig({ sellerCountry: "US", reverseChargeCountries: [], rounding: r.chance(0.5) ? "per_invoice" : "per_line" });
  }
  const customer = billing.createCustomer({ email: `seed${seed}@example.com`, name: `Seed ${seed}`, ...(taxed ? { country: "DE" } : {}) });
  return { r, clock, gateway, store, billing, plans, coupons, customer, taxed, goodwill: 0 };
}

type World = ReturnType<typeof world>;

/** The customer's live subscription, if any. */
function live(w: World) {
  return w.store.listSubscriptionsForCustomer(w.customer.id).find((s) => s.status !== "canceled") ?? null;
}

/** One random event. Returns a description for the log. Refusals (validation, state, conflict) are part of the game. */
async function event(w: World): Promise<string> {
  const { r, billing, clock } = w;
  const sub = live(w);
  const activePlans = w.plans.filter((p) => w.store.requirePlan(p.id).active);
  if (!sub) {
    const plan = r.pick(activePlans.length ? activePlans : w.plans);
    const body: Record<string, unknown> = { customerId: w.customer.id, planId: plan.id, quantity: r.int(1, 4) };
    if (r.chance(0.3)) body["trialDays"] = r.int(1, 20);
    if (r.chance(0.4)) body["couponCode"] = r.pick(w.coupons).code;
    await billing.createSubscription(body);
    return `subscribe ${JSON.stringify({ ...body, customerId: undefined })}`;
  }
  const pending = w.store.pendingScheduledChanges(sub.id);
  const kind = r.pick([
    "advance", "advance", "advance", "advance", "advance", "boundary", "boundary", "toChange",
    "schedule", "schedule", "schedule", "schedule", "unschedule", "change", "change",
    "cancelNow", "cancelAtEnd", "undoCancel", "pause", "resume", "usage", "usage", "card", "payOpen", "archive", "goodwill",
  ]);
  switch (kind) {
    case "advance": {
      const ms = r.chance(0.15) ? r.int(32, 80) * DAY : r.int(1, 20 * 24) * HOUR;
      clock.advance(ms);
      return `advance ${(ms / DAY).toFixed(2)} days`;
    }
    case "boundary": {
      const to = sub.status === "paused" ? sub.resumesAt : sub.currentPeriodEnd;
      if (to !== null && to > clock.now()) clock.set(r.chance(0.2) ? to - DAY : to);
      return `to the period boundary (${new Date(clock.now()).toISOString()})`;
    }
    case "toChange": {
      const c = pending.find((x) => x.effectiveAt > clock.now());
      if (c) clock.set(c.effectiveAt);
      return `to the next change date (${new Date(clock.now()).toISOString()})`;
    }
    case "schedule": {
      const body: Record<string, unknown> = {};
      const when = r.int(0, 9);
      if (when < 4) body["atPeriodEnd"] = true;
      else if (when < 8) body["effectiveAt"] = clock.now() + r.int(1, 60 * 24) * HOUR;
      else if (when === 8) body["effectiveAt"] = sub.currentPeriodEnd - DAY;
      else body["effectiveAt"] = pending[0]?.effectiveAt ?? clock.now() - HOUR; // a clash or a past date: refused
      const what = r.int(0, 9);
      if (what === 0) {
        body["cancel"] = true;
        if (!body["atPeriodEnd"] && r.chance(0.5)) body["creditUnused"] = true;
      } else {
        if (what <= 4 || r.chance(0.3)) body["planId"] = r.pick(w.plans).id;
        if (what >= 4 || r.chance(0.3)) body["quantity"] = r.int(1, 6);
        if (what === 3 || r.chance(0.15)) {
          if (r.chance(0.3)) body["removeCoupon"] = true;
          else body["couponCode"] = r.pick(w.coupons).code;
        }
        if (r.chance(0.3)) body["prorationBehavior"] = r.pick(["create_prorations", "none", "always_invoice"]);
      }
      const made = billing.scheduleChange(sub.id, body);
      return `schedule ${JSON.stringify(body)} -> ${made.id} at ${new Date(made.effectiveAt).toISOString()}`;
    }
    case "unschedule": {
      const c = pending.length ? r.pick(pending) : null;
      if (c) billing.cancelScheduledChange(sub.id, c.id);
      return `withdraw ${c?.id ?? "nothing"}`;
    }
    case "change": {
      const body: Record<string, unknown> = {};
      if (r.chance(0.6)) body["planId"] = r.pick(w.plans).id;
      if (!body["planId"] || r.chance(0.4)) body["quantity"] = r.int(1, 6);
      if (r.chance(0.4)) body["prorationBehavior"] = r.pick(["create_prorations", "none", "always_invoice"]);
      await billing.changeSubscription(sub.id, body);
      return `change now ${JSON.stringify(body)}`;
    }
    case "cancelNow": {
      if (r.chance(0.5)) return "cancel now skipped";
      const creditUnused = r.chance(0.5);
      billing.cancelSubscription(sub.id, { atPeriodEnd: false, creditUnused });
      return `cancel now (creditUnused ${creditUnused})`;
    }
    case "cancelAtEnd":
      billing.cancelSubscription(sub.id, { atPeriodEnd: true });
      return "cancel at period end";
    case "undoCancel":
      billing.undoCancel(sub.id);
      return "undo cancel";
    case "pause": {
      const resumesAt = r.chance(0.4) ? null : clock.now() + r.int(1, 40 * 24) * HOUR;
      billing.pauseSubscription(sub.id, { resumesAt });
      return `pause until ${resumesAt === null ? "further notice" : new Date(resumesAt).toISOString()}`;
    }
    case "resume":
      await billing.resumeSubscription(sub.id);
      return "resume now";
    case "usage": {
      const q = r.int(1, 400);
      billing.recordUsage(sub.id, { meter: "calls", quantity: q, idempotencyKey: `u${clock.now()}-${q}` });
      return `usage ${q}`;
    }
    case "card": {
      const declining = r.chance(0.5);
      if (declining) w.gateway.decline(w.customer.id, r.pick(["insufficient_funds", "card_declined"]));
      else w.gateway.accept(w.customer.id);
      return declining ? "card starts declining" : "card works again";
    }
    case "payOpen": {
      const open = w.store.listInvoicesForCustomer(w.customer.id).filter((i) => i.status === "open" || i.status === "uncollectible");
      for (const i of open) billing.payManually(i.id, `wire-${i.id}`);
      return `pay ${open.length} open invoice(s) by hand`;
    }
    case "archive": {
      const p = r.pick(w.plans);
      const active = !w.store.requirePlan(p.id).active;
      billing.updatePlan(p.id, { active });
      return `${active ? "restore" : "archive"} plan ${p.name}`;
    }
    case "goodwill": {
      const amount = r.int(1, 2000);
      billing.adjustBalance(w.customer.id, amount, "goodwill");
      w.goodwill += amount;
      return `goodwill ${amount}`;
    }
  }
  return kind;
}

/** 2. The money adds up, from first principles rather than through verify. */
function checkMoney(w: World): void {
  const invoices = w.store.listInvoicesForCustomer(w.customer.id);
  const ledger = w.store.listBalanceEntries(w.customer.id);
  const subs = new Set(w.store.listSubscriptionsForCustomer(w.customer.id).map((s) => s.id));
  const byRef = (reason: string, ref: string) => ledger.filter((e) => e.reason === reason && e.ref === ref);
  for (const inv of invoices) {
    expect(byRef("applied to invoice", inv.id).map((e) => e.amount), `${inv.id} credit applied`).toEqual(inv.creditApplied > 0 ? [-inv.creditApplied] : []);
    expect(byRef("credit from invoice", inv.id).map((e) => e.amount), `${inv.id} credit from it`).toEqual(inv.balanceCredited > 0 ? [inv.balanceCredited] : []);
    const paid = w.store.listPaymentsForInvoice(inv.id).filter((p) => p.status === "succeeded").reduce((s, p) => s + p.amount, 0);
    expect(paid, `${inv.id} payments`).toBe(inv.amountPaid);
    expect(inv.total, `${inv.id} total`).toBe(inv.creditApplied + inv.amountDue);
    if (inv.status === "paid") expect(inv.amountPaid, `${inv.id} paid`).toBe(inv.amountDue);
  }
  const explained = new Set(["applied to invoice", "credit from invoice", "unused time after cancellation", "goodwill"]);
  for (const e of ledger) {
    expect(explained.has(e.reason), `unexplained balance entry: ${e.reason}`).toBe(true);
    if (e.reason === "unused time after cancellation") expect(subs.has(e.ref as string)).toBe(true);
  }
  expect(ledger.filter((e) => e.reason === "goodwill").reduce((s, e) => s + e.amount, 0)).toBe(w.goodwill);
  expect(ledger.reduce((s, e) => s + e.amount, 0)).toBe(w.store.requireCustomer(w.customer.id).balance);
  // Every successful gateway charge is one succeeded payment, and every gateway-recorded payment was charged.
  const payments = invoices.flatMap((i) => w.store.listPaymentsForInvoice(i.id)).filter((p) => p.status === "succeeded" && !p.gatewayRef.startsWith("manual:"));
  const charged = w.gateway.charges.filter((c) => c.result.ok);
  expect(payments.map((p) => `${p.gatewayRef}:${p.amount}`).sort()).toEqual(charged.map((c) => `${c.result.ref}:${c.amount}`).sort());
  // The customer's statement ends at what the invoices still ask for.
  const outstanding = invoices.filter((i) => i.status !== "void").reduce((s, i) => s + i.amountDue - i.amountPaid, 0);
  expect(customerStatement(w.billing.ctx, w.customer.id, 0, Number.MAX_SAFE_INTEGER).closingOwed).toBe(outstanding);
}

let forks = 0;

type Outcome = { invoice: ReturnType<typeof money> & { createdAt: number } } | { refused: string } | { none: true };

function outcomeOf(i: Invoice | null): Outcome {
  return i === null ? { none: true } : { invoice: { ...money(i), createdAt: i.createdAt } };
}

/**
 * 3. The preview equals the next invoice the run really issues. A copy of the database is run forward the way a
 * scheduler running on time would: at each time the subscription is due, until an invoice for a new period appears
 * (or a final usage invoice, when it ends). A preview refused as invalid or conflicting must be refused in the copy.
 */
async function checkPreview(w: World): Promise<void> {
  const sub = live(w);
  if (!sub) return;
  let preview: Outcome;
  try {
    preview = outcomeOf(w.billing.previewNextInvoice(sub.id));
  } catch (e) {
    if (!isBillingError(e)) throw e;
    preview = e.code === "invalid_state" ? { none: true } : { refused: e.code };
  }
  const path = join(dir, `fork-${++forks}.db`);
  backupTo(w.store, path);
  const clock = new ManualClock(w.clock.now());
  const fork = new Billing(Store.open(path), new FakeGateway(), clock);
  try {
    const known = new Set(fork.store.listInvoicesForSubscription(sub.id).map((i) => i.id));
    const next = (): Invoice | null => {
      const fresh = fork.store.listInvoicesForSubscription(sub.id).filter((i) => !known.has(i.id)).sort((a, b) => String(a.number).localeCompare(String(b.number)));
      const ended = fork.store.requireSubscription(sub.id).status === "canceled";
      return fresh.find((i) => i.periodStart !== null) ?? (ended ? (fresh.filter((i) => i.lines.every((l) => l.kind === "usage")).at(-1) ?? null) : null);
    };
    let real: Outcome = { none: true };
    try {
      if (sub.status === "past_due" || sub.status === "unpaid") {
        for (const i of fork.store.listInvoicesForSubscription(sub.id)) if (i.status === "open" || i.status === "uncollectible") fork.payManually(i.id, "fork");
      }
      if (fork.store.requireSubscription(sub.id).status === "paused" && sub.resumesAt === null) {
        await fork.resumeSubscription(sub.id);
        real = outcomeOf(next());
      } else {
        for (let step = 0; step < 20; step++) {
          const due = fork.store.storedDueAt(sub.id);
          if (due === null || due === undefined) break;
          clock.set(Math.max(clock.now(), due));
          const run = await fork.runDue();
          expect(run.errors).toEqual([]);
          const found = next();
          if (found !== null || fork.store.requireSubscription(sub.id).status === "canceled") {
            real = outcomeOf(found);
            break;
          }
        }
      }
    } catch (e) {
      if (!isBillingError(e)) throw e;
      real = { refused: e.code };
    }
    expect(preview).toEqual(real);
  } finally {
    fork.store.close();
    rmSync(path, { force: true });
  }
}

describe("random sequences of events, with the billing run between them", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}`, async () => {
      const w = world(seed);
      const log: string[] = [`seed ${seed}${w.taxed ? " (taxed)" : ""}`];
      try {
        for (let step = 0; step < STEPS; step++) {
          let line: string;
          try {
            line = await event(w);
          } catch (e) {
            if (!isBillingError(e)) throw e;
            line = `refused: ${e.message}`;
          }
          const run = await w.billing.runDue();
          const s = live(w);
          log.push(`${step}. ${new Date(w.clock.now()).toISOString()} ${line} | ${s ? `${s.status} ${w.plans.find((p) => p.id === s.planId)?.name} x${s.quantity}` : "no live subscription"}`);
          expect(run.errors).toEqual([]);
          expect(verifyIntegrity(w.billing.ctx).findings).toEqual([]);
          checkMoney(w);
          await checkPreview(w);
        }
      } catch (e) {
        throw new Error(`${e instanceof Error ? e.message : String(e)}\n\nrerun with SEED=${seed}\n${log.join("\n")}`, { cause: e });
      }
    });
  }
});
