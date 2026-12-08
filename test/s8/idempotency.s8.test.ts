/**
 * Slice 8, item 2: the Idempotency-Key header on every route that accepts it (every write: POST, PUT, PATCH, DELETE).
 * For each one:
 *   - a replay of the same request returns the first status and body byte for byte, with `idempotent-replay: true`,
 *     and changes nothing in the database (every table but idempotency_keys is compared row by row);
 *   - the same key with a different body is a 409 conflict and changes nothing; so is the same JSON with different
 *     spacing (D47: the key guards the raw bytes);
 *   - the same key on a different route is a 409 conflict;
 *   - 20 requests with the same key at once: with a gateway that answers at once, exactly one runs and 19 are
 *     replays, on every route.
 * BUG-14 (a retry that arrives while the first request still waits on the gateway ran again) is fixed in slice 9; the
 * last block shows, with a gateway that takes 250 ms, that the four routes that wait on the gateway now run once.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeGateway } from "../../src/gateway/fake.js";
import { DelayedGateway, HOUR, type TestBilling, errorOf, expectBooksBalance, makeBilling, useBilling } from "../helpers/index.js";
import { type Api, type Reply, fingerprint, startApi, startApiFor } from "./http.s8.js";
import { ROUTES, World, routeKey } from "./routes.s8.js";

const WRITES = ROUTES.filter((r) => r.method !== "GET");
let keySeq = 0;
const newKey = (): string => `idem-${++keySeq}-${"x".repeat(8)}`;
const changed = (t: TestBilling) => fingerprint(t, ["idempotency_keys"]);
/** Since the BUG-49 fix a replayed webhook creation shows the secret masked (first 10 characters, then ***). */
const masked = (text: string) => text.replace(/("secret":"whsec_[0-9a-f]{4})[0-9a-f]{44}"/, '$1***"');

it("covers the 31 write routes, the only ones that read the header", () => {
  expect(WRITES).toHaveLength(31);
});

for (const rc of WRITES) {
  describe(routeKey(rc), () => {
    let t: TestBilling;
    let api: Api;
    let w: World;
    beforeAll(async () => {
      t = makeBilling();
      api = await startApiFor(t);
      w = new World(t);
    });
    afterAll(async () => {
      await api.close();
      t.close();
    });

    it("replays the first answer, byte for byte, and does nothing the second time", async () => {
      const call = await rc.prepare(w);
      const key = newKey();
      const first = await api.req(rc.method, call.path, { body: call.body, headers: { "idempotency-key": key } });
      expect(first.status).toBe(rc.ok);
      expect(first.headers["idempotent-replay"]).toBeUndefined();
      const before = changed(t);
      t.advance(HOUR); // a replay later on still answers with the first result
      const second = await api.req(rc.method, call.path, { body: call.body, headers: { "idempotency-key": key } });
      expect(second.status).toBe(first.status);
      expect(second.text).toBe(masked(first.text));
      expect(second.headers["idempotent-replay"]).toBe("true");
      expect(changed(t)).toEqual(before);
    });

    it("refuses the same key with a different body, even the same JSON spaced differently (D47), and does nothing", async () => {
      const call = await rc.prepare(w);
      const key = newKey();
      const body = call.body === undefined ? undefined : JSON.stringify(call.body);
      await api.req(rc.method, call.path, { body, headers: { "idempotency-key": key } });
      const before = changed(t);
      const other = body === undefined ? "{}" : ` ${body}`; // one leading space: the same JSON, other bytes
      const r = await api.req(rc.method, call.path, { body: other, headers: { "idempotency-key": key } });
      expect(r.status).toBe(409);
      expect(errorOf(r.body)).toMatchObject({ code: "conflict", message: "this idempotency key was already used with a different request" });
      expect(changed(t)).toEqual(before);
    });

    it("refuses a key already used on another route, even with the very same body", async () => {
      const call = await rc.prepare(w);
      const key = newKey();
      const body = call.body === undefined ? undefined : JSON.stringify(call.body);
      // POST /v1/run ignores its body, so it takes this route's exact bytes: only the path differs.
      const elsewhere = routeKey(rc) === "POST /v1/run" ? "/v1/webhooks/dispatch" : "/v1/run";
      expect((await api.req("POST", elsewhere, { body, headers: { "idempotency-key": key } })).status).toBe(200);
      const before = changed(t);
      const r = await api.req(rc.method, call.path, { body, headers: { "idempotency-key": key } });
      expect(r.status).toBe(409);
      expect(errorOf(r.body).code).toBe("conflict");
      expect(changed(t)).toEqual(before);
    });

    it("runs 20 simultaneous requests with one key exactly once: one answer and 19 replays of it", async () => {
      const call = await rc.prepare(w);
      const key = newKey();
      const before = t.events().length;
      const answers = await Promise.all(Array.from({ length: 20 }, () => api.req(rc.method, call.path, { body: call.body, headers: { "idempotency-key": key } })));
      expect(answers.filter((a) => a.headers["idempotent-replay"] === "true")).toHaveLength(19);
      expect(new Set(answers.map((a) => `${a.status} ${masked(a.text)}`)).size).toBe(1);
      expect(answers[0]?.status).toBe(rc.ok);
      // The events of one run, not twenty (routes that emit nothing stay at 0).
      const added = t.events().length - before;
      const single = await (async () => {
        const again = await rc.prepare(w);
        const n = t.events().length;
        await api.req(rc.method, again.path, { body: again.body });
        return t.events().length - n;
      })();
      expect(added).toBe(single);
    });
  });
}

describe("BUG-14 fixed (slice 9): with a gateway that takes 250 ms, 20 requests with one key still run once", () => {
  // Before the fix, every request that arrived while the first waited on the gateway ran again. Now the key is
  // reserved first: the others get 409 conflict "still in progress" (or, arriving after the first finished, a replay).
  async function slowWorld() {
    // Slow enough that all 20 requests arrive while the first one still waits, even on a busy machine.
    const t = useBilling({ gateway: new DelayedGateway(new FakeGateway(), 250) });
    const api = await startApi(t);
    return { t, api, w: new World(t) };
  }
  const fire = (api: Api, method: string, path: string, body: unknown, key: string) =>
    Promise.all(Array.from({ length: 20 }, () => api.req(method, path, { body, headers: { "idempotency-key": key } })));
  /** One answer did the work; every other one is a 409 "still in progress" or a replay of that answer. */
  const expectOnce = (answers: Reply[], ok: number) => {
    const ran = answers.filter((a) => a.headers["idempotent-replay"] !== "true" && a.status === ok);
    expect(ran).toHaveLength(1);
    for (const a of answers) {
      if (a === ran[0]) continue;
      if (a.headers["idempotent-replay"] === "true") expect(a.text).toBe(ran[0]?.text);
      else expect([a.status, errorOf(a.body).code, errorOf(a.body).message]).toEqual([409, "conflict", "a request with this idempotency key is still being processed; retry in a moment"]);
    }
  };

  it("POST /v1/subscriptions: one subscription, one charge", async () => {
    const { t, api, w } = await slowWorld();
    const customer = w.customer();
    const plan = w.plan();
    expectOnce(await fire(api, "POST", "/v1/subscriptions", { customerId: customer.id, planId: plan.id }, newKey()), 201);
    expect(t.store.listSubscriptionsForCustomer(customer.id)).toHaveLength(1);
    expect(w.fake.charges.filter((c) => c.result.ok)).toHaveLength(1);
    expectBooksBalance(t);
  });

  it("POST /v1/invoices/:id/pay: one charge, one payment, no credit", async () => {
    const { t, api, w } = await slowWorld();
    const invoice = await w.open();
    expectOnce(await fire(api, "POST", `/v1/invoices/${invoice.id}/pay`, undefined, newKey()), 200);
    expect(w.fake.charges.filter((c) => c.result.ok && c.idempotencyKey.startsWith(invoice.id))).toHaveLength(1);
    expect(t.store.listPaymentsForInvoice(invoice.id).filter((p) => p.status === "succeeded")).toHaveLength(1);
    expect(t.store.requireCustomer(invoice.customerId).balance).toBe(0);
    expectBooksBalance(t);
  });

  it("POST /v1/refunds: one refund; a retry afterwards replays it", async () => {
    const { t, api, w } = await slowWorld();
    const payment = await w.payment();
    const key = newKey();
    expectOnce(await fire(api, "POST", "/v1/refunds", { paymentId: payment.id, amount: 100 }, key), 201);
    expect(t.store.listRefundsForInvoice(payment.invoiceId)).toHaveLength(1);
    expect(w.fake.refunds.filter((r) => r.result.ok)).toHaveLength(1);
    expect((await api.req("POST", "/v1/refunds", { body: { paymentId: payment.id, amount: 100 }, headers: { "idempotency-key": key } })).headers["idempotent-replay"]).toBe("true");
  });

  it("POST /v1/subscriptions/:id/resume: one resume, one invoice", async () => {
    const { t, api, w } = await slowWorld();
    const { subscription } = await w.active();
    t.billing.pauseSubscription(subscription.id, {});
    t.advance(HOUR);
    expectOnce(await fire(api, "POST", `/v1/subscriptions/${subscription.id}/resume`, undefined, newKey()), 200);
    expect(t.store.listInvoicesForSubscription(subscription.id)).toHaveLength(2);
  });
});
