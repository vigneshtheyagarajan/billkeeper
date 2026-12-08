import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Billing } from "../../src/billing/engine.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";
import { at } from "../fixtures.js";
import { type TestServer, seed, startServer } from "./server.js";

/**
 * Two clients writing to the same scheduled change at the same time: one wins, the other gets a clear refusal in the
 * documented error shape, and nothing is applied or billed twice. Requests really are sent in parallel over HTTP; the
 * last test uses two separate servers on one database file, as two processes would.
 */

const servers: TestServer[] = [];
let dir = "";
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

async function server(opts: Parameters<typeof startServer>[0] = {}) {
  const s = await startServer(opts);
  servers.push(s);
  return s;
}

const path = (sub: string, rest = "") => `/v1/subscriptions/${sub}/scheduled-changes${rest}`;
const statuses = (replies: Array<{ status: number }>) => replies.map((r) => r.status).sort();

describe("two writers at once", () => {
  it("two clients cancel the same change: one 200, one 409, canceled once", async () => {
    const t = await server();
    const { subscription } = await seed(t);
    const c = (await t.call("POST", path(subscription.id), { atPeriodEnd: true, quantity: 3 })).body;
    const replies = await Promise.all([t.call("POST", path(subscription.id, `/${c.id}/cancel`)), t.call("POST", path(subscription.id, `/${c.id}/cancel`))]);
    expect(statuses(replies)).toEqual([200, 409]);
    const refused = replies.find((r) => r.status === 409)!;
    expect(refused.body.error).toMatchObject({ code: "invalid_state", message: "the scheduled change is already canceled" });
    expect(t.store.listEvents(0, 1000).filter((e) => e.type === "subscription.scheduled_change_canceled")).toHaveLength(1);
  });

  it("a cancel racing the billing run that applies the change: exactly one of them happens", async () => {
    for (const first of ["cancel", "run"] as const) {
      const t = await server();
      const { subscription } = await seed(t, `${first}@example.com`);
      const c = (await t.call("POST", path(subscription.id), { effectiveAt: at(2025, 2, 14), quantity: 3 })).body;
      t.clock.set(at(2025, 2, 14));
      const cancel = () => t.call("POST", path(subscription.id, `/${c.id}/cancel`));
      const run = () => t.call("POST", "/v1/run");
      const [a, b] = await Promise.all(first === "cancel" ? [cancel(), run()] : [run(), cancel()]);
      const canceled = (first === "cancel" ? a : b).status === 200;
      const final = (await t.call("GET", path(subscription.id, `/${c.id}`))).body;
      expect(final.status).toBe(canceled ? "canceled" : "applied");
      if (!canceled) expect((first === "cancel" ? a : b).body.error).toMatchObject({ code: "invalid_state", message: "the scheduled change is already applied" });
      const prorations = (await t.call("GET", `/v1/subscriptions/${subscription.id}/invoices`)).body.items.filter((i: any) => i.periodStart === null);
      expect(prorations).toHaveLength(canceled ? 0 : 1);
      await t.call("POST", "/v1/run"); // a second run changes nothing
      expect((await t.call("GET", `/v1/subscriptions/${subscription.id}/invoices`)).body.items.filter((i: any) => i.periodStart === null)).toHaveLength(canceled ? 0 : 1);
    }
  });

  it("two clients schedule for the same instant: one 201, one 409", async () => {
    const t = await server();
    const { subscription } = await seed(t);
    const replies = await Promise.all([3, 4].map((q) => t.call("POST", path(subscription.id), { effectiveAt: at(2025, 2, 14), quantity: q })));
    expect(statuses(replies)).toEqual([201, 409]);
    expect(replies.find((r) => r.status === 409)!.body.error.code).toBe("conflict");
    expect((await t.call("GET", path(subscription.id))).body.items).toHaveLength(1);
  });

  it("the same Idempotency-Key sent twice at once runs the request once", async () => {
    const t = await server();
    const { subscription } = await seed(t);
    const headers = { "idempotency-key": "parallel-schedule-1" };
    const replies = await Promise.all([0, 1, 2, 3].map(() => t.call("POST", path(subscription.id), { atPeriodEnd: true, quantity: 3 }, headers)));
    const made = replies.filter((r) => r.status === 201);
    expect(made.length).toBeGreaterThanOrEqual(1);
    for (const r of replies) {
      if (r.status === 201) expect(r.body).toEqual(made[0]!.body); // the first answer, or a replay of it
      else expect(r.body.error).toMatchObject({ code: "conflict", message: "a request with this idempotency key is still being processed; retry in a moment" });
    }
    expect((await t.call("GET", path(subscription.id))).body.items).toHaveLength(1);
    // Afterwards the key replays the stored answer.
    const later = await t.call("POST", path(subscription.id), { atPeriodEnd: true, quantity: 3 }, headers);
    expect([later.status, later.headers.get("idempotent-replay"), later.body]).toEqual([201, "true", made[0]!.body]);
  });

  it("an existing route too: a subscription created five times at once with one key is created once", async () => {
    // A payment gateway answers over the network; while it does, the other requests get to run. Before the key was
    // claimed up front, each of them found no answer stored yet and created a subscription (and charged it) again.
    const slow = new (class extends FakeGateway {
      override async charge(req: Parameters<FakeGateway["charge"]>[0]) {
        await new Promise((r) => setTimeout(r, 20));
        return super.charge(req);
      }
    })();
    const t = await server({ billing: new Billing(Store.open(), slow, new ManualClock(at(2025, 1, 31))) });
    const plan = (await t.call("POST", "/v1/plans", { name: "Basic", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 3000 } })).body;
    const customer = (await t.call("POST", "/v1/customers", { email: "once@example.com", name: "Once" })).body;
    const headers = { "idempotency-key": "create-subscription-once" };
    const replies = await Promise.all([0, 1, 2, 3, 4].map(() => t.call("POST", "/v1/subscriptions", { customerId: customer.id, planId: plan.id }, headers)));
    for (const r of replies) {
      if (r.status !== 201) expect(r.body.error).toMatchObject({ code: "conflict", message: "a request with this idempotency key is still being processed; retry in a moment" });
    }
    expect(t.store.listSubscriptionsForCustomer(customer.id)).toHaveLength(1);
    expect(slow.charges).toHaveLength(1);
  });

  it("two servers on one database file: the same outcomes", async () => {
    dir = mkdtempSync(join(tmpdir(), "billkeeper-two-servers-"));
    const file = join(dir, "shared.db");
    const clock = new ManualClock(at(2025, 1, 31));
    const one = await server({ billing: new Billing(Store.open(file), new FakeGateway(), clock) });
    const two = await server({ billing: new Billing(Store.open(file), new FakeGateway(), clock) });
    const { subscription } = await seed(one);
    const [x, y] = await Promise.all([
      one.call("POST", path(subscription.id), { effectiveAt: at(2025, 2, 14), quantity: 3 }),
      two.call("POST", path(subscription.id), { effectiveAt: at(2025, 2, 14), quantity: 5 }),
    ]);
    expect(statuses([x, y])).toEqual([201, 409]);
    const c = (x.status === 201 ? x : y).body;
    const cancels = await Promise.all([one.call("POST", path(subscription.id, `/${c.id}/cancel`)), two.call("POST", path(subscription.id, `/${c.id}/cancel`))]);
    expect(statuses(cancels)).toEqual([200, 409]);
    const again = (await one.call("POST", path(subscription.id), { effectiveAt: at(2025, 2, 20), quantity: 4 })).body;
    clock.set(at(2025, 2, 20));
    await Promise.all([one.call("POST", "/v1/run"), two.call("POST", "/v1/run")]);
    expect((await two.call("GET", path(subscription.id, `/${again.id}`))).body.status).toBe("applied");
    const invoices = (await one.call("GET", `/v1/subscriptions/${subscription.id}/invoices`)).body.items;
    expect(invoices.filter((i: any) => i.periodStart === null)).toHaveLength(1); // one proration, not two
    expect(one.store.listEvents(0, 1000).filter((e) => e.type === "subscription.scheduled_change_applied")).toHaveLength(1);
  });
});
