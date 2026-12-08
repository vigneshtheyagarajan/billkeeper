/**
 * src/gateway/fake.ts: the scriptable in-memory gateway used by the demo, the CLI and these tests ("customers pay by
 * default; use decline, failNext and throwNext to script failures; charges and refunds are idempotent by key").
 * The generic promises are in contract.test.ts; this file covers the fake's own scripting and bookkeeping.
 */
import { describe, expect, it } from "vitest";
import { FakeGateway } from "../../src/gateway/fake.js";
import type { ChargeRequest } from "../../src/gateway/gateway.js";
import { ControlledGateway, DelayedGateway } from "../helpers/index.js";

const req = (customerId: string, idempotencyKey: string, amount = 1000): ChargeRequest => ({ customerId, amount, currency: "USD", description: "test", idempotencyKey });

describe("charges", () => {
  it("approves by default, numbering references ch_fake_000001, 000002, ... across customers", async () => {
    const g = new FakeGateway();
    expect(await g.charge(req("cus_a", "k1"))).toEqual({ ok: true, ref: "ch_fake_000001" });
    expect(await g.charge(req("cus_b", "k2"))).toEqual({ ok: true, ref: "ch_fake_000002" });
  });

  it("records every answered request with its result", async () => {
    const g = new FakeGateway();
    await g.charge(req("cus_a", "k1", 700));
    expect(g.charges).toEqual([{ ...req("cus_a", "k1", 700), result: { ok: true, ref: "ch_fake_000001" } }]);
  });

  it("counts only successful charges, per customer or overall", async () => {
    const g = new FakeGateway();
    await g.charge(req("cus_a", "k1", 700));
    await g.charge(req("cus_b", "k2", 300));
    g.decline("cus_a");
    await g.charge(req("cus_a", "k3", 5000));
    expect(g.totalCharged("cus_a")).toBe(700);
    expect(g.totalCharged("cus_b")).toBe(300);
    expect(g.totalCharged()).toBe(1000);
    expect(g.totalCharged("cus_nobody")).toBe(0);
  });
});

describe("declines", () => {
  it("declines every charge of a customer until accept, with card_declined by default", async () => {
    const g = new FakeGateway();
    g.decline("cus_a");
    const r = await g.charge(req("cus_a", "k1"));
    expect(r).toEqual({ ok: false, code: "card_declined", message: "the payment was declined (card_declined)", ref: "ch_fake_000001" });
    expect((await g.charge(req("cus_a", "k2"))).ok).toBe(false);
    expect((await g.charge(req("cus_b", "k3"))).ok).toBe(true); // only that customer
    g.accept("cus_a");
    expect((await g.charge(req("cus_a", "k4"))).ok).toBe(true);
  });

  it.each(["insufficient_funds", "card_stolen", "card_lost", "account_closed", "invalid_card", "fraudulent", "do_not_honor_permanent", "expired_card"])(
    "declines with the scripted code %s",
    async (code) => {
      const g = new FakeGateway();
      g.decline("cus_a", code);
      expect(await g.charge(req("cus_a", "k1"))).toMatchObject({ ok: false, code, message: `the payment was declined (${code})` });
    },
  );

  it("fails the next charges with the given codes, in order, then approves again", async () => {
    const g = new FakeGateway();
    g.failNext("cus_a", "insufficient_funds", "processing_error");
    g.failNext("cus_a", "card_declined"); // appended to the queue
    const codes = [];
    for (let i = 0; i < 4; i++) {
      const r = await g.charge(req("cus_a", `k${i}`));
      codes.push(r.ok ? "ok" : r.code);
    }
    expect(codes).toEqual(["insufficient_funds", "processing_error", "card_declined", "ok"]);
  });

  it("uses scripted failures before a standing decline, and the decline after them", async () => {
    const g = new FakeGateway();
    g.decline("cus_a", "card_stolen");
    g.failNext("cus_a", "insufficient_funds");
    const a = await g.charge(req("cus_a", "k1"));
    const b = await g.charge(req("cus_a", "k2"));
    expect([a.ok ? "ok" : a.code, b.ok ? "ok" : b.code]).toEqual(["insufficient_funds", "card_stolen"]);
  });

  it("forgets both the standing decline and the queued failures on accept", async () => {
    const g = new FakeGateway();
    g.decline("cus_a");
    g.failNext("cus_a", "x", "y");
    g.accept("cus_a");
    expect((await g.charge(req("cus_a", "k1"))).ok).toBe(true);
  });

  it("uses up a reference number for a declined charge too", async () => {
    const g = new FakeGateway();
    g.failNext("cus_a", "insufficient_funds");
    expect(await g.charge(req("cus_a", "k1"))).toMatchObject({ ref: "ch_fake_000001" });
    expect(await g.charge(req("cus_a", "k2"))).toMatchObject({ ref: "ch_fake_000002" });
  });
});

describe("failing answers (throwNext)", () => {
  it("throws like a network error the given number of times, recording nothing, then answers", async () => {
    const g = new FakeGateway();
    g.throwNext("cus_a", 2);
    await expect(g.charge(req("cus_a", "k1"))).rejects.toThrow("gateway timeout");
    await expect(g.charge(req("cus_a", "k1"))).rejects.toThrow("gateway timeout");
    expect(g.charges).toEqual([]);
    expect(await g.charge(req("cus_a", "k1"))).toEqual({ ok: true, ref: "ch_fake_000001" }); // the same key now charges once
    expect(g.charges).toHaveLength(1);
  });

  it("throws before any scripted failure, which stays queued", async () => {
    const g = new FakeGateway();
    g.failNext("cus_a", "insufficient_funds");
    g.throwNext("cus_a");
    await expect(g.charge(req("cus_a", "k1"))).rejects.toThrow();
    expect(await g.charge(req("cus_a", "k1"))).toMatchObject({ ok: false, code: "insufficient_funds" });
  });

  it("throws only for the scripted customer, and adds up repeated calls", async () => {
    const g = new FakeGateway();
    g.throwNext("cus_a");
    g.throwNext("cus_a");
    expect((await g.charge(req("cus_b", "kb"))).ok).toBe(true);
    await expect(g.charge(req("cus_a", "k1"))).rejects.toThrow();
    await expect(g.charge(req("cus_a", "k2"))).rejects.toThrow();
    expect((await g.charge(req("cus_a", "k3"))).ok).toBe(true);
  });

  it("answers a replayed key from memory even when a throw is scripted", async () => {
    const g = new FakeGateway();
    const first = await g.charge(req("cus_a", "k1"));
    g.throwNext("cus_a");
    expect(await g.charge(req("cus_a", "k1"))).toEqual(first);
  });
});

describe("replaying a key", () => {
  it("returns the first result without recording or charging again, whatever was scripted since", async () => {
    const g = new FakeGateway();
    const ok = await g.charge(req("cus_a", "k-ok"));
    g.decline("cus_a");
    expect(await g.charge(req("cus_a", "k-ok"))).toEqual(ok);
    const declined = await g.charge(req("cus_a", "k-declined"));
    g.accept("cus_a");
    expect(await g.charge(req("cus_a", "k-declined"))).toEqual(declined);
    expect(g.charges).toHaveLength(2);
    expect(g.totalCharged("cus_a")).toBe(1000);
  });

  it("returns the first result even when the replay asks for a different amount (a key is one charge)", async () => {
    const g = new FakeGateway();
    const first = await g.charge(req("cus_a", "k1", 1000));
    expect(await g.charge(req("cus_a", "k1", 9999))).toEqual(first);
    expect(g.totalCharged()).toBe(1000);
  });
});

describe("refunds", () => {
  async function charged(g: FakeGateway, amount = 1000): Promise<string> {
    const r = await g.charge(req("cus_a", `charge-${Math.random()}`, amount));
    if (!r.ok) throw new Error("setup charge failed");
    return r.ref;
  }

  it("refunds in full and in parts, up to the charged amount", async () => {
    const g = new FakeGateway();
    const ref = await charged(g, 1000);
    const r1 = await g.refund({ chargeRef: ref, amount: 400, currency: "USD", idempotencyKey: "r1" });
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1.ref).toMatch(/^refund_[0-9a-z]{16}$/);
    expect((await g.refund({ chargeRef: ref, amount: 600, currency: "USD", idempotencyKey: "r2" })).ok).toBe(true);
    expect(await g.refund({ chargeRef: ref, amount: 1, currency: "USD", idempotencyKey: "r3" })).toEqual({ ok: false, code: "amount_too_large", message: "refund is more than the charge" });
  });

  it("refuses a refund above the charge, and does not count the refused attempt", async () => {
    const g = new FakeGateway();
    const ref = await charged(g, 1000);
    expect(await g.refund({ chargeRef: ref, amount: 1001, currency: "USD", idempotencyKey: "r1" })).toMatchObject({ ok: false, code: "amount_too_large" });
    expect((await g.refund({ chargeRef: ref, amount: 1000, currency: "USD", idempotencyKey: "r2" })).ok).toBe(true);
  });

  it("refuses refunds of unknown and of declined charges", async () => {
    const g = new FakeGateway();
    expect(await g.refund({ chargeRef: "ch_fake_999999", amount: 1, currency: "USD", idempotencyKey: "r1" })).toEqual({ ok: false, code: "unknown_charge", message: "no such charge" });
    g.decline("cus_a");
    const declined = await g.charge(req("cus_a", "k1"));
    expect(await g.refund({ chargeRef: declined.ref, amount: 1, currency: "USD", idempotencyKey: "r2" })).toMatchObject({ ok: false, code: "unknown_charge" });
  });

  it("answers a repeated refund key with the first result and refunds only once", async () => {
    const g = new FakeGateway();
    const ref = await charged(g, 1000);
    const first = await g.refund({ chargeRef: ref, amount: 600, currency: "USD", idempotencyKey: "same" });
    expect(await g.refund({ chargeRef: ref, amount: 600, currency: "USD", idempotencyKey: "same" })).toEqual(first);
    expect((await g.refund({ chargeRef: ref, amount: 400, currency: "USD", idempotencyKey: "other" })).ok).toBe(true);
    expect(g.refunds.filter((r) => r.result.ok).reduce((s, r) => s + r.amount, 0)).toBe(1000);
  });

  it("records every answered refund request, refused ones included", async () => {
    const g = new FakeGateway();
    const ref = await charged(g, 100);
    await g.refund({ chargeRef: ref, amount: 500, currency: "USD", idempotencyKey: "r1" });
    await g.refund({ chargeRef: ref, amount: 50, currency: "USD", idempotencyKey: "r2" });
    expect(g.refunds.map((r) => [r.idempotencyKey, r.result.ok])).toEqual([["r1", false], ["r2", true]]);
  });

  // BUG-17 (docs/testing.md): the fake does not check amounts. A negative refund is "refunded" and lowers the running
  // total, so afterwards more than the charge can be refunded. The contract suite pins the general rule as well.
  it("BUG-17: never lets refunds add up to more than the charge, whatever amounts are asked for", async () => {
    const g = new FakeGateway();
    const ref = await charged(g, 1000);
    await g.refund({ chargeRef: ref, amount: -500, currency: "USD", idempotencyKey: "r1" });
    await g.refund({ chargeRef: ref, amount: 1500, currency: "USD", idempotencyKey: "r2" });
    const refunded = g.refunds.filter((r) => r.result.ok && r.amount > 0).reduce((s, r) => s + r.amount, 0);
    expect(refunded).toBeLessThanOrEqual(1000);
  });
});

describe("calls from two places at once", () => {
  it("charges once for many simultaneous calls with one key", async () => {
    const g = new FakeGateway();
    const results = await Promise.all(Array.from({ length: 20 }, () => g.charge(req("cus_a", "same"))));
    expect(new Set(results.map((r) => r.ref)).size).toBe(1);
    expect(g.charges).toHaveLength(1);
  });

  it("gives simultaneous calls with different keys distinct references", async () => {
    const g = new FakeGateway();
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => g.charge(req(`cus_${i % 3}`, `k${i}`))));
    expect(new Set(results.map((r) => r.ref)).size).toBe(20);
  });

  it("lets only as much through as was charged when refunds race", async () => {
    const g = new FakeGateway();
    const c = await g.charge(req("cus_a", "k1", 1000));
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => g.refund({ chargeRef: c.ref, amount: 300, currency: "USD", idempotencyKey: `r${i}` })));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
  });
});

describe("slow answers", () => {
  it("charges once when a retry with the same key overtakes a slow first call", async () => {
    const gateway = new ControlledGateway();
    const held = gateway.holdNextCharge();
    const slow = gateway.charge(req("cus_a", "k1"));
    await held.reached;
    const retry = await gateway.charge(req("cus_a", "k1")); // the caller gave up waiting and retried
    held.release();
    expect(await slow).toEqual(retry);
    expect(gateway.fake.charges).toHaveLength(1);
  });

  it("leaves nothing behind when a slow call finally fails, so a retry with the same key charges once", async () => {
    const gateway = new ControlledGateway();
    const held = gateway.holdNextCharge();
    const slow = gateway.charge(req("cus_a", "k1"));
    await held.reached;
    held.fail(new Error("socket hang up"));
    await expect(slow).rejects.toThrow("socket hang up");
    expect(gateway.fake.charges).toEqual([]);
    expect((await gateway.charge(req("cus_a", "k1"))).ok).toBe(true);
    expect(gateway.fake.totalCharged()).toBe(1000);
  });

  it("answers in completion order when calls take different times", async () => {
    const delays = [40, 5];
    const gateway = new DelayedGateway(new FakeGateway(), () => delays.shift() ?? 0);
    const order: string[] = [];
    await Promise.all([
      gateway.charge(req("cus_a", "slow")).then(() => order.push("slow")),
      gateway.charge(req("cus_a", "fast")).then(() => order.push("fast")),
    ]);
    expect(order).toEqual(["fast", "slow"]);
  });
});
