/**
 * The randomized engine test (slice 4) extended with collection and webhook delivery. Random sequences of engine calls
 * (test/helpers/engineOps.ts) are mixed with webhook endpoints coming and going, endpoints that succeed, fail, flap or
 * time out, dispatches, and direct collection of open invoices. After every step:
 *   - the books balance (test/helpers/books.ts);
 *   - every new event has exactly one delivery for each endpoint that was active and listening when it happened, and
 *     none for any other endpoint;
 *   - nothing is ever sent to an endpoint that is disabled or deleted at the time of sending;
 *   - each endpoint acknowledges each event at most once, and a delivery is "delivered" exactly when it was acknowledged.
 * At the end of each sequence every endpoint turns healthy and time runs through the whole retry schedule: then every
 * delivery is either delivered (acknowledged exactly once) or dead.
 *
 * The runs are split over several tests so that no single test takes more than two seconds.
 */
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { type Fetcher, dispatchDue } from "../../src/billing/dispatcher.js";
import { matchesPattern } from "../../src/core/events.js";
import { isBillingError } from "../../src/util/errors.js";
import { type Op, opArb, step, world } from "../helpers/engineOps.js";
import { HOUR, type TestBilling, expectBooksBalance, webhookFixture } from "../helpers/index.js";

type Behaviour = "ok" | "fail" | "flaky" | "timeout";
type HookOp =
  | { op: "hook"; events: string[]; behaviour: Behaviour }
  | { op: "hookToggle"; h: number }
  | { op: "hookDelete"; h: number }
  | { op: "hookBehave"; h: number; behaviour: Behaviour }
  | { op: "dispatch" }
  | { op: "collect"; i: number };
type AnyOp = Op | HookOp;


// Sequential ids, so that a fast-check seed replays exactly the same sequence (see test/helpers/sequentialIds.ts).
vi.mock("../../src/util/ids.js", async (importOriginal) => (await import("../helpers/sequentialIds.js")).sequentialIds(await importOriginal()));

const behaviourArb = fc.constantFrom<Behaviour>("ok", "ok", "fail", "flaky", "timeout");
const patternArb: fc.Arbitrary<string[]> = fc
  .constantFrom(["*"], ["invoice.*"], ["subscription.*", "payment.*"], ["invoice.paid", "customer.created"], ["refund.created", "credit_note.created"])
  .map((p) => [...p]);
const hookOpArb: fc.Arbitrary<HookOp> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ op: fc.constant("hook" as const), events: patternArb, behaviour: behaviourArb }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("hookToggle" as const), h: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("hookDelete" as const), h: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("hookBehave" as const), h: fc.nat(), behaviour: behaviourArb }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant("dispatch" as const) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("collect" as const), i: fc.nat() }) },
);
const sequenceArb = fc.array(fc.oneof({ weight: 3, arbitrary: opArb as fc.Arbitrary<AnyOp> }, { weight: 2, arbitrary: hookOpArb as fc.Arbitrary<AnyOp> }), { minLength: 20, maxLength: 60 });

const totals = { sequences: 0, deliveries: 0, acknowledged: 0, dead: 0, dispatches: 0, collects: 0 };

/** Simulated endpoints: each hook has a behaviour; acknowledgements are counted per (hook, event id). */
class Endpoints {
  readonly behaviour = new Map<string, Behaviour>();
  readonly acks = new Map<string, number>();
  readonly violations: string[] = [];
  private flips = 0;
  constructor(private readonly t: TestBilling) {}

  readonly fetcher: Fetcher = async (url, init) => {
    const hookId = /^https:\/\/([a-z0-9_]+)\.example\.test\//.exec(url)?.[1] as string;
    const hook = this.t.store.getWebhook(hookId);
    if (!hook || !hook.active) this.violations.push(`sent to ${hook ? "disabled" : "deleted"} endpoint ${hookId}`);
    const eventId = (JSON.parse(init.body) as { id: string }).id;
    const b = this.behaviour.get(hookId) ?? "ok";
    if (b === "timeout") throw new Error("This operation was aborted");
    if (b === "fail" || (b === "flaky" && this.flips++ % 2 === 0)) return { status: 500 };
    const key = `${hookId}|${eventId}`;
    this.acks.set(key, (this.acks.get(key) ?? 0) + 1);
    return { status: 200 };
  };
}

async function hookStep(t: TestBilling, ep: Endpoints, o: HookOp, seq: { n: number }): Promise<void> {
  const hooks = t.store.listWebhooks();
  const pick = <T>(xs: T[], n: number) => (xs.length ? xs[n % xs.length] : undefined);
  switch (o.op) {
    case "hook": {
      const id = `whk_${String(++seq.n).padStart(4, "0")}`;
      t.store.tx(() => t.store.putWebhook(webhookFixture({ id, url: `https://${id}.example.test/h`, events: o.events, createdAt: t.now() })));
      ep.behaviour.set(id, o.behaviour);
      return;
    }
    case "hookToggle": {
      const h = pick(hooks, o.h);
      if (h) t.store.putWebhook({ ...h, active: !h.active });
      return;
    }
    case "hookDelete": {
      const h = pick(hooks, o.h);
      if (h) t.store.deleteWebhook(h.id);
      return;
    }
    case "hookBehave": {
      const h = pick(hooks, o.h);
      if (h) ep.behaviour.set(h.id, o.behaviour);
      return;
    }
    case "dispatch":
      totals.dispatches += 1;
      await dispatchDue(t.ctx, { fetcher: ep.fetcher, limit: 1000 });
      return;
    case "collect": {
      // Any invoice: open ones are charged, the others must be skipped without a gateway call.
      const all = t.store.listInvoices(null, 1000, null).items;
      const inv = pick(all, o.i);
      if (inv) {
        totals.collects += 1;
        await t.billing.collectInvoice(inv.id);
      }
      return;
    }
  }
}

/** Every new event got exactly one delivery per endpoint active and listening at the time, and no other. */
function expectQueuedExactlyOnce(t: TestBilling, beforeSeq: number, activeBefore: ReturnType<TestBilling["store"]["listWebhooks"]>): void {
  const events = t.store.listEvents(beforeSeq, 100_000);
  if (events.length === 0) return;
  const seqs = new Set(events.map((e) => e.seq));
  for (const h of t.store.listWebhooks()) {
    const got = t.store.listDeliveries(h.id, 100_000).filter((d) => seqs.has(d.eventSeq)).map((d) => d.eventSeq).sort((a, b) => a - b);
    const listening = activeBefore.find((a) => a.id === h.id);
    const want = listening ? events.filter((e) => listening.events.some((p) => matchesPattern(e.type, p))).map((e) => e.seq) : [];
    expect(got, `deliveries queued for ${h.id}`).toEqual(want);
  }
}

function expectAcknowledgedAtMostOnce(t: TestBilling, ep: Endpoints): void {
  expect(ep.violations).toEqual([]);
  for (const [key, n] of ep.acks) expect(n, `acknowledgements of ${key}`).toBe(1);
  for (const h of t.store.listWebhooks()) {
    for (const d of t.store.listDeliveries(h.id, 100_000)) {
      const eventId = t.store.getEvent(d.eventSeq)?.id;
      expect(d.status === "delivered", `${d.id} delivered <=> acknowledged`).toBe(ep.acks.get(`${h.id}|${eventId}`) === 1);
    }
  }
}

async function drain(t: TestBilling, ep: Endpoints): Promise<void> {
  // Endpoints that fail on every request stay broken (their deliveries must end dead); all others turn healthy.
  for (const h of t.store.listWebhooks()) if (ep.behaviour.get(h.id) !== "fail") ep.behaviour.set(h.id, "ok");
  for (let round = 0; round < 10; round++) {
    await dispatchDue(t.ctx, { fetcher: ep.fetcher, limit: 100_000 });
    t.advance(25 * HOUR);
  }
  for (const h of t.store.listWebhooks()) {
    for (const d of t.store.listDeliveries(h.id, 100_000)) {
      totals.deliveries += 1;
      if (d.status === "delivered") totals.acknowledged += 1;
      if (d.status === "dead") totals.dead += 1;
      expect(["delivered", "dead"], `${d.id} after draining`).toContain(d.status); // delivered ones were acknowledged once
    }
  }
}

async function play(ops: AnyOp[]): Promise<void> {
  const { t, plans } = await world();
  const ep = new Endpoints(t);
  const seq = { n: 0 };
  // Every world starts with two endpoints: one for everything, one flaky one for invoices.
  await hookStep(t, ep, { op: "hook", events: ["*"], behaviour: "ok" }, seq);
  await hookStep(t, ep, { op: "hook", events: ["invoice.*"], behaviour: "flaky" }, seq);
  try {
    for (const o of ops) {
      const beforeSeq = t.store.lastEventSeq();
      const activeBefore = t.store.listWebhooks(true);
      try {
        if (o.op.startsWith("hook") || o.op === "dispatch" || o.op === "collect") await hookStep(t, ep, o as HookOp, seq);
        else await step(t, plans, o as Op);
      } catch (e) {
        if (!isBillingError(e)) throw e;
      }
      expectBooksBalance(t);
      expectQueuedExactlyOnce(t, beforeSeq, activeBefore);
      expectAcknowledgedAtMostOnce(t, ep);
    }
    await drain(t, ep);
    expectAcknowledgedAtMostOnce(t, ep);
    totals.sequences += 1;
  } finally {
    t.close();
  }
}

const PARTS = [1, 2, 3, 4, 5, 6];
const RUNS_PER_TEST = Number(process.env.FC_RUNS ?? 300) >= 1000 ? 20 : 6;

// The last test checks what the parts above reached, so the order stays fixed even in a shuffled run.
describe("random engine sequences with collection and webhooks", { shuffle: false }, () => {
  // Several tests with different seeds instead of one long one, to keep every test under two seconds.
  for (const part of PARTS) {
    it(`keep the books balanced and deliver each event to each endpoint exactly once (part ${part})`, async () => {
      const base = fc.readConfigureGlobal().seed;
      await fc.assert(fc.asyncProperty(sequenceArb, play), { numRuns: RUNS_PER_TEST, ...(base === undefined ? {} : { seed: base + part }) });
    });
  }

  it("reached dispatches, collections, acknowledged and dead deliveries", () => {
    if (process.env.ENGINE_STATS) console.log(JSON.stringify(totals));
    expect(totals.sequences).toBeGreaterThanOrEqual(PARTS.length * RUNS_PER_TEST);
    expect(totals.dispatches).toBeGreaterThan(20);
    expect(totals.collects).toBeGreaterThan(5);
    expect(totals.acknowledged).toBeGreaterThan(50);
    expect(totals.dead).toBeGreaterThan(0);
  });
});
