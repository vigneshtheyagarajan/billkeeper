import { afterEach, describe, expect, it, vi } from "vitest";
import { mrrForecast } from "../../src/billing/forecast.js";
import { mrrReport } from "../../src/billing/reports.js";
import type { ScheduledChange } from "../../src/core/schedule.js";
import type { ChargeRequest, ChargeResult, PaymentGateway, RefundRequest, RefundResult } from "../../src/gateway/gateway.js";
import { isBillingError } from "../../src/util/errors.js";
import { type TestServer, startServer } from "../api/server.js";
import { KEY as TEST_KEY } from "../api/server.js";
import { basics, fileEngine, parseResponses, rawHttp, tempDir } from "./kit.js";

/**
 * Regression tests for the defects found in slice 8. Each one fails on the code before its fix (checked by running
 * this file against the previous source) and passes now. The other defects have their regression tests next to the
 * item they belong to: the busy database (locked-db), the forecast snapshot (forecast-snapshot), and the command line
 * (cli-hostile).
 */

let t: TestServer | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
  vi.restoreAllMocks();
});

const DAY = 86_400_000;
const caught = (f: () => unknown): { code: string; message: string } | null => {
  try {
    f();
    return null;
  } catch (e) {
    if (!isBillingError(e)) throw e;
    return { code: e.code, message: e.message };
  }
};

describe("a scheduled change whose price cannot be billed", () => {
  async function bigPlan() {
    const e = fileEngine();
    const big = e.billing.createPlan({ name: "Big", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 10_000_000_000 } });
    const c = e.billing.createCustomer({ email: "big@example.com", name: "Big" });
    const sub = (await e.billing.createSubscription({ customerId: c.id, planId: big.id, quantity: 1 })).subscription;
    return { ...e, big, sub };
  }

  it("is refused when it is scheduled (it used to be accepted, then fail at every billing run)", async () => {
    const e = await bigPlan();
    const err = caught(() => e.billing.scheduleChange(e.sub.id, { atPeriodEnd: true, quantity: 1_000_000 }));
    expect(err?.code).toBe("validation_failed");
    expect(err?.message).toMatch(/after this change, one period would cost more than 1000000000000000 minor units/);
    expect(e.store.pendingScheduledChanges(e.sub.id)).toEqual([]);
  });

  it("one already stored is skipped by the run, which renews the subscription; the preview and the forecast work", async () => {
    const e = await bigPlan();
    // As if stored before this check existed.
    const legacy: ScheduledChange = {
      id: "sch_legacy0000000001", subscriptionId: e.sub.id, effectiveAt: e.sub.currentPeriodEnd, alignedToRenewal: true, status: "pending", note: null, createdAt: e.clock.now(), settledAt: null,
      action: { type: "update", planId: null, quantity: 1_000_000, coupon: null, prorationBehavior: "create_prorations" },
    };
    e.store.insertScheduledChange(legacy);
    expect(e.billing.previewNextInvoice(e.sub.id).total).toBe(10_000_000_000);
    expect(mrrForecast(e.billing.ctx, { months: 2, currency: null }).currencies[0]!.months.map((m) => m.closing)).toEqual([10_000_000_000, 10_000_000_000]);
    e.clock.set(e.sub.currentPeriodEnd);
    const run = await e.billing.runDue();
    expect(run.errors).toEqual([]);
    expect(e.store.requireScheduledChange(legacy.id)).toMatchObject({ status: "skipped", note: expect.stringMatching(/more than 1000000000000000 minor units/) });
    expect(e.store.requireSubscription(e.sub.id)).toMatchObject({ quantity: 1, currentPeriodStart: e.sub.currentPeriodEnd });
    expect((await e.billing.runDue()).errors).toEqual([]);
  });
});

describe("money that no longer adds up exactly", () => {
  it("a balance past 2^53 is refused (it used to be stored rounded)", async () => {
    const e = fileEngine();
    const { customer } = await basics(e.billing);
    e.billing.adjustBalance(customer.id, Number.MAX_SAFE_INTEGER, "huge");
    expect(caught(() => e.billing.adjustBalance(customer.id, Number.MAX_SAFE_INTEGER, "huge again"))?.message).toMatch(/the balance would be more than 9007199254740991 minor units/);
    expect(e.store.requireCustomer(customer.id).balance).toBe(Number.MAX_SAFE_INTEGER);
    expect(e.store.listBalanceEntries(customer.id).map((x) => x.balanceAfter)).toEqual([Number.MAX_SAFE_INTEGER]);
  });

  it("an MRR total past 2^53 is a clean error, not a rounded number; the metrics still answer", async () => {
    const e = fileEngine();
    const huge = e.billing.createPlan({ name: "Huge", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 9_999_999_999 } });
    const one = e.billing.createPlan({ name: "One", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 1 } });
    for (let i = 0; i < 10; i++) {
      const c = e.billing.createCustomer({ email: `h${i}@example.com`, name: `H${i}` });
      await e.billing.createSubscription({ customerId: c.id, planId: huge.id, quantity: 100_000 });
    }
    const c = e.billing.createCustomer({ email: "one@example.com", name: "One" });
    await e.billing.createSubscription({ customerId: c.id, planId: one.id });
    // The true total is 10 x 999999999900000 + 1 = 9999999999000001, which a double cannot hold.
    expect(caught(() => mrrReport(e.billing.ctx))?.message).toMatch(/the MRR in USD is too large to report exactly/);
    expect(caught(() => mrrForecast(e.billing.ctx, { months: 1, currency: null }))?.code).toBe("invalid_state");
    const { collectMetrics } = await import("../../src/billing/metrics.js");
    expect(collectMetrics(e.billing.ctx)).toMatch(/billkeeper_mrr_minor_units\{currency="USD"\} 9999999999000000/);
  });

  it("usage that would make a period unbillable is refused when it is recorded (the renewal used to fail at every run)", async () => {
    const e = fileEngine();
    const metered = e.billing.createPlan({
      name: "Metered", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 1000 },
      usage: { meter: "calls", aggregation: "sum", pricing: { model: "per_unit", unitAmount: 10_000 } },
    });
    const c = e.billing.createCustomer({ email: "u@example.com", name: "U" });
    const sub = (await e.billing.createSubscription({ customerId: c.id, planId: metered.id })).subscription;
    e.billing.recordUsage(sub.id, { meter: "calls", quantity: 50_000_000_000, idempotencyKey: "a" }); // 5 x 10^14: fine
    expect(caught(() => e.billing.recordUsage(sub.id, { meter: "calls", quantity: 1_000_000_000_000, idempotencyKey: "b" }))?.message).toMatch(/usage of the period would cost more than/);
    expect(caught(() => e.billing.recordUsage(sub.id, { meter: "calls", quantity: 60_000_000_000, idempotencyKey: "c" }))?.message).toMatch(/usage of the period would cost more than/);
    e.clock.set(sub.currentPeriodEnd);
    const run = await e.billing.runDue();
    expect(run.errors).toEqual([]);
    expect(e.store.requireSubscription(sub.id).currentPeriodStart).toBe(sub.currentPeriodEnd);
  });
});

describe("two collectors of one failing invoice", () => {
  /** Holds the charge of one customer until released; declines another. */
  class Latched implements PaymentGateway {
    release!: () => void;
    private readonly gate = new Promise<void>((r) => (this.release = r));
    readonly calls: string[] = [];
    constructor(private readonly held: string, private readonly declined: string) {}
    async charge(req: ChargeRequest): Promise<ChargeResult> {
      this.calls.push(req.idempotencyKey);
      if (req.customerId === this.held) await this.gate;
      return req.customerId === this.declined ? { ok: false, code: "insufficient_funds", message: "declined", ref: `ref_${req.idempotencyKey}` } : { ok: true, ref: `ref_${req.idempotencyKey}` };
    }
    async refund(_r: RefundRequest): Promise<RefundResult> {
      return { ok: true, ref: "re" };
    }
  }

  it("the run does not retry at once an invoice that another collector charged after the run listed it", async () => {
    const dir = tempDir();
    try {
      const path = dir.path("c.db");
      const setup = fileEngine(path);
      const plan = setup.billing.createPlan({ name: "P", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 1000 } });
      const first = setup.billing.createCustomer({ email: "first@example.com", name: "First" });
      const second = setup.billing.createCustomer({ email: "second@example.com", name: "Second" });
      // Two subscriptions whose first invoices are not charged yet (the gateway did not answer when they were made).
      const offline: PaymentGateway = { charge: async () => { throw new Error("timeout"); }, refund: async () => ({ ok: true, ref: "x" }) };
      const made = fileEngine(path, { gateway: offline });
      await made.billing.createSubscription({ customerId: first.id, planId: plan.id });
      made.clock.advance(1000);
      const s2 = (await made.billing.createSubscription({ customerId: second.id, planId: plan.id })).subscription;
      const gw = new Latched(first.id, second.id);
      const runner = fileEngine(path, { gateway: gw, start: made.clock.now() });
      const other = fileEngine(path, { gateway: gw, start: made.clock.now() });
      // The run lists both invoices, then waits on the first customer's charge...
      const running = runner.billing.runDue();
      await new Promise((r) => setTimeout(r, 20));
      // ...while someone presses "pay now" on the second one, which fails: retry in a day.
      const inv2 = other.store.listInvoicesForSubscription(s2.id)[0]!;
      expect((await other.billing.collectInvoice(inv2.id)).outcome).toBe("retry_scheduled");
      gw.release();
      const report = await running;
      expect(report.collected.map((c) => c.outcome)).toEqual(["paid", "skipped"]);
      const after = other.store.requireInvoice(inv2.id);
      expect(after.attemptCount).toBe(1);
      expect(other.store.listPaymentsForInvoice(inv2.id)).toHaveLength(1);
      expect(gw.calls.filter((k) => k.startsWith(inv2.id))).toEqual([`${inv2.id}:1`]);
    } finally {
      dir.remove();
    }
  });
});

describe("input that was silently changed", () => {
  it('a metadata key "__proto__" is refused (it used to vanish)', async () => {
    const e = fileEngine();
    const err = caught(() => e.billing.createCustomer({ email: "m@example.com", name: "M", metadata: JSON.parse('{"__proto__":"x","plain":"y"}') }));
    expect(err).toEqual({ code: "validation_failed", message: "metadata keys cannot be __proto__" });
    expect(e.billing.createCustomer({ email: "m@example.com", name: "M", metadata: { constructor: "kept", plain: "y" } }).metadata).toEqual({ constructor: "kept", plain: "y" });
  });

  it("two Idempotency-Key headers are refused (they used to be joined into a third key that no retry matches)", async () => {
    t = await startServer();
    const body = JSON.stringify({ email: "i@example.com", name: "I" });
    const send = (keys: string[]) =>
      rawHttp(t!.base, `POST /v1/customers HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${TEST_KEY}\r\ncontent-type: application/json\r\n${keys.map((k) => `idempotency-key: ${k}\r\n`).join("")}content-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
    const [r] = parseResponses((await send(["key-aaaaaaaa", "key-bbbbbbbb"])).text);
    expect(r?.status).toBe(400);
    expect(r?.body.error.message).toBe("Idempotency-Key is given more than once; send exactly one");
    expect(t.store.listCustomers(10, null).items).toEqual([]);
    expect(parseResponses((await send(["key-aaaaaaaa"])).text)[0]?.status).toBe(201);
  });

  it("a client that hangs up in the middle of its body is not logged as a server error", async () => {
    t = await startServer();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { closed } = await rawHttp(t.base, `POST /v1/customers HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${TEST_KEY}\r\ncontent-type: application/json\r\ncontent-length: 500\r\n\r\n{"email":`, 300);
    expect(closed).toBe(false);
    await new Promise((r) => setTimeout(r, 100));
    expect(logged).not.toHaveBeenCalled();
    expect((await t.call("GET", "/v1/customers?limit=1")).status).toBe(200);
  });
});

void DAY;
