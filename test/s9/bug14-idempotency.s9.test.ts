/**
 * Slice 9, item 2: BUG-14 fixed. The server used to look an idempotency key up before running the handler and store
 * it only afterwards, so a retry that arrived while the first request still waited on a slow gateway ran the work
 * again: a second subscription and a second charge. Now the key is reserved before the handler runs (D58): a request
 * with a key whose first request is still running gets 409 conflict "still in progress", and once the first has
 * finished, the stored answer is replayed.
 *
 * The slow gateway is the one test/s8/idempotency.s8.test.ts uses: the FakeGateway behind DelayedGateway, 250 ms.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hashRequest } from "../../src/api/http.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { ControlledGateway, DelayedGateway, MINUTE, errorOf, expectBooksBalance, makeBilling, useBilling, useTempDir } from "../helpers/index.js";
import { type Reply, startApi } from "../s8/http.s8.js";
import { World } from "../s8/routes.s8.js";

const IN_PROGRESS = "a request with this idempotency key is still being processed; retry in a moment";

async function slowWorld() {
  const fake = new FakeGateway();
  const t = useBilling({ gateway: new DelayedGateway(fake, 250) });
  return { t, fake, api: await startApi(t), w: new World(t) };
}

/** Exactly one answer did the work; every other one is "still in progress" or a replay of that answer. */
function oneRan(answers: Reply[], ok: number): Reply {
  const ran = answers.filter((a) => a.status === ok && a.headers["idempotent-replay"] !== "true");
  expect(ran).toHaveLength(1);
  for (const a of answers) {
    if (a === ran[0]) continue;
    if (a.headers["idempotent-replay"] === "true") expect(a.text).toBe(ran[0]?.text);
    else expect([a.status, errorOf(a.body)]).toEqual([409, { code: "conflict", message: IN_PROGRESS, details: { retryable: true } }]);
  }
  return ran[0] as Reply;
}

const twenty = (api: { req: (m: string, p: string, o: object) => Promise<Reply> }, method: string, path: string, body: unknown, key: string) =>
  Promise.all(Array.from({ length: 20 }, () => api.req(method, path, { body, headers: { "idempotency-key": key } })));

describe("20 requests with one key while the gateway is slow (BUG-14 fixed)", () => {
  it("POST /v1/subscriptions: one subscription, one charge, 19 answered 409 or replayed", async () => {
    const { t, fake, api, w } = await slowWorld();
    const customer = w.customer();
    const plan = w.plan({ pricing: { model: "flat", amount: 4900 } });
    const answers = await twenty(api, "POST", "/v1/subscriptions", { customerId: customer.id, planId: plan.id }, "subscribe-once-0001");
    const first = oneRan(answers, 201);
    expect(answers.filter((a) => a.status === 409).length).toBeGreaterThan(0); // the race really happened
    expect(t.store.listSubscriptionsForCustomer(customer.id).map((s) => s.id)).toEqual([first.body.subscription.id]);
    expect(fake.totalCharged(customer.id)).toBe(4900); // before the fix: 4900 x every request that got through
    // A retry now, after the first finished, gets its answer.
    const later = await api.req("POST", "/v1/subscriptions", { body: { customerId: customer.id, planId: plan.id }, headers: { "idempotency-key": "subscribe-once-0001" } });
    expect([later.status, later.headers["idempotent-replay"], later.text]).toEqual([201, "true", first.text]);
    expectBooksBalance(t);
  });

  it("POST /v1/invoices/:id/pay: one charge, one payment, no credit, 19 answered 409 or replayed", async () => {
    const { t, fake, api, w } = await slowWorld();
    const invoice = await w.open();
    const answers = await twenty(api, "POST", `/v1/invoices/${invoice.id}/pay`, undefined, "pay-once-000001");
    oneRan(answers, 200);
    expect(answers.filter((a) => a.status === 409).length).toBeGreaterThan(0);
    expect(fake.charges.filter((c) => c.result.ok && c.idempotencyKey.startsWith(invoice.id))).toHaveLength(1);
    expect(t.store.listPaymentsForInvoice(invoice.id).filter((p) => p.status === "succeeded")).toHaveLength(1);
    expect(t.store.requireInvoice(invoice.id).status).toBe("paid");
    expect(t.store.requireCustomer(invoice.customerId).balance).toBe(0);
    expectBooksBalance(t);
  });
});

describe("the reservation", () => {
  it("holds across two servers on one database file: the second answers 409 while the first runs", async () => {
    const path = join(useTempDir(), "two-servers.db");
    const fake = new FakeGateway();
    const gatewayA = new ControlledGateway(fake); // A's charge is held in flight until the test lets it through
    const a = makeBilling({ dbPath: path, gateway: gatewayA });
    const b = makeBilling({ dbPath: path, gateway: new ControlledGateway(fake) });
    try {
      const [apiA, apiB] = [await startApi(a), await startApi(b)];
      const customer = a.customer();
      const plan = a.plan();
      const body = { customerId: customer.id, planId: plan.id };
      const held = gatewayA.holdNextCharge();
      const first = apiA.req("POST", "/v1/subscriptions", { body, headers: { "idempotency-key": "two-servers-001" } });
      await held.reached; // A has reserved the key and waits on the gateway
      const second = await apiB.req("POST", "/v1/subscriptions", { body, headers: { "idempotency-key": "two-servers-001" } });
      expect([second.status, errorOf(second.body).message]).toEqual([409, IN_PROGRESS]);
      held.release();
      expect((await first).status).toBe(201);
      const replay = await apiB.req("POST", "/v1/subscriptions", { body, headers: { "idempotency-key": "two-servers-001" } });
      expect(replay.headers["idempotent-replay"]).toBe("true");
      expect(a.store.listSubscriptionsForCustomer(customer.id)).toHaveLength(1);
    } finally {
      a.close();
      b.close();
    }
  });

  it("is given back when the request fails, so a corrected request can use the key (D16)", async () => {
    const t = useBilling();
    const api = await startApi(t);
    const bad = await api.req("POST", "/v1/customers", { body: { email: "not-an-email", name: "X" }, headers: { "idempotency-key": "fix-and-retry-1" } });
    expect(bad.status).toBe(400);
    expect(t.store.getIdempotent("fix-and-retry-1")).toBeUndefined();
    const good = await api.req("POST", "/v1/customers", { body: { email: "ok@example.test", name: "X" }, headers: { "idempotency-key": "fix-and-retry-1" } });
    expect([good.status, good.headers["idempotent-replay"]]).toEqual([201, undefined]);
  });

  it("left behind by a process that died is taken over after 2 minutes, and refused before", async () => {
    const t = useBilling();
    const api = await startApi(t);
    // What a process that died in the middle of a request leaves: a pending reservation.
    const body = { email: "orphan@example.test", name: "Orphan" };
    expect(t.store.claimIdempotent("orphan-key-0001", hashRequest("POST", "/v1/customers", JSON.stringify(body)), t.now()).state).toBe("claimed");
    const early = await api.req("POST", "/v1/customers", { body, headers: { "idempotency-key": "orphan-key-0001" } });
    expect([early.status, errorOf(early.body).message]).toEqual([409, IN_PROGRESS]);
    t.advance(2 * MINUTE);
    const late = await api.req("POST", "/v1/customers", { body, headers: { "idempotency-key": "orphan-key-0001" } });
    expect(late.status).toBe(201);
    expect(t.store.getIdempotent("orphan-key-0001")?.status).toBe(201);
  });

  it("refuses a different request under a pending key with the usual 409, not \"in progress\"", async () => {
    const gateway = new ControlledGateway();
    const t = useBilling({ gateway });
    const api = await startApi(t);
    const w = new World(t);
    const plan = w.plan();
    const body = { customerId: w.customer().id, planId: plan.id };
    const held = gateway.holdNextCharge();
    const first = api.req("POST", "/v1/subscriptions", { body, headers: { "idempotency-key": "pending-key-0001" } });
    await held.reached; // the first request holds the key and waits on the gateway
    const other = await api.req("POST", "/v1/subscriptions", { body: { ...body, quantity: 2 }, headers: { "idempotency-key": "pending-key-0001" } });
    expect(errorOf(other.body).message).toBe("this idempotency key was already used with a different request");
    held.release();
    await first;
  });
});
