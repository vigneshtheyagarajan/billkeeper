/**
 * The webhook dispatcher (src/billing/dispatcher.ts; docs/architecture.md "Events and webhooks": deliveries are sent in
 * event order, signed, retried with backoff from 1 minute up to 24 hours, then marked dead). Most tests inject the
 * fetcher; the ones about real HTTP behaviour (redirects, timeouts, refused connections) use a local server. Every test
 * here stays well under two seconds: time is moved with the manual clock, and network timeouts are set to 100-200 ms.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { type Fetcher, dispatchDue } from "../../src/billing/dispatcher.js";
import { DELIVERY_BACKOFF_MS } from "../../src/core/webhooks.js";
import { HOUR, MINUTE, type TestBilling, useBilling, webhookFixture } from "../helpers/index.js";

type Sent = { url: string; headers: Record<string, string>; body: any; at: number };

/** A fetcher that records every request and answers with `status(url, n)` (n = how many requests that URL has had). */
function recorder(t: TestBilling, status: (url: string, n: number) => number | Error = () => 200): { fetcher: Fetcher; sent: Sent[] } {
  const sent: Sent[] = [];
  const counts = new Map<string, number>();
  const fetcher: Fetcher = async (url, init) => {
    const n = (counts.get(url) ?? 0) + 1;
    counts.set(url, n);
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body), at: t.now() });
    const s = status(url, n);
    if (s instanceof Error) throw s;
    return { status: s };
  };
  return { fetcher, sent };
}

function hooks(t: TestBilling, ...specs: Array<{ id: string; url?: string; events?: string[] }>): void {
  t.store.tx(() => specs.forEach((s) => t.store.putWebhook(webhookFixture({ url: s.url ?? `https://${s.id}.example.com/h`, ...s }))));
}

/** A local HTTP server; `handle` decides the answer per path. */
async function localServer(handle: (path: string, res: import("node:http").ServerResponse) => void): Promise<{ base: string; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url as string);
    handle(req.url as string, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

describe("delivery on success", () => {
  it.each([200, 201, 202, 204, 299])("marks a delivery delivered on %i, with one signed POST carrying the event", async (status) => {
    const t = useBilling();
    hooks(t, { id: "whk_a" });
    const customer = t.customer({ email: "anna@example.test" });
    const { fetcher, sent } = recorder(t, () => status);
    const report = await dispatchDue(t.ctx, { fetcher });
    expect(report).toEqual({ attempted: 1, delivered: 1, retrying: 0, dead: 0 });
    const [event] = t.store.listEvents(0, 10);
    const [d] = t.store.listDeliveries("whk_a", 10);
    expect(d).toMatchObject({ status: "delivered", attempts: 1, nextAttemptAt: null, lastStatusCode: status, lastError: null, deliveredAt: t.now() });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://whk_a.example.com/h");
    expect(sent[0]?.headers).toMatchObject({ "content-type": "application/json", "billkeeper-event": "customer.created", "billkeeper-delivery": d?.id, "billkeeper-signature": expect.stringMatching(/^t=\d+,v1=[0-9a-f]{64}$/) });
    expect(sent[0]?.body).toEqual({ id: event?.id, type: "customer.created", created: new Date(t.now()).toISOString(), subject: customer.id, customerId: customer.id, data: { email: "anna@example.test" } });
    expect(await dispatchDue(t.ctx, { fetcher })).toEqual({ attempted: 0, delivered: 0, retrying: 0, dead: 0 });
  });
});

describe("the retry schedule", () => {
  it("retries a failing endpoint after 1 min, 5 min, 30 min, 2 h, 6 h and 24 h, then gives up: 7 attempts", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_a" });
    t.customer();
    const start = t.now();
    const { fetcher, sent } = recorder(t, () => 500);
    const outcomes: string[] = [];
    for (let i = 0; i < 7; i++) {
      const report = await dispatchDue(t.ctx, { fetcher });
      outcomes.push(report.dead ? "dead" : report.retrying ? "retry" : "?");
      const d = t.store.listDeliveries("whk_a", 1)[0];
      if (d?.nextAttemptAt) {
        t.at(d.nextAttemptAt - 1);
        expect((await dispatchDue(t.ctx, { fetcher })).attempted, "nothing before the next attempt is due").toBe(0);
        t.at(d.nextAttemptAt);
      }
    }
    expect(outcomes).toEqual(["retry", "retry", "retry", "retry", "retry", "retry", "dead"]);
    const offsets = sent.map((s) => s.at - start);
    const expected = [0];
    for (const delay of DELIVERY_BACKOFF_MS) expected.push((expected.at(-1) as number) + delay);
    expect(offsets).toEqual(expected);
    expect(offsets.at(-1)).toBe(MINUTE + 5 * MINUTE + 30 * MINUTE + 2 * HOUR + 6 * HOUR + 24 * HOUR);
  });

  it("gives up after the last attempt: dead, with the last status and error, never sent again", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_a" });
    t.customer();
    const { fetcher, sent } = recorder(t, () => 503);
    for (let i = 0; i < 7; i++) {
      await dispatchDue(t.ctx, { fetcher });
      t.advance(25 * HOUR);
    }
    expect(t.store.listDeliveries("whk_a", 1)[0]).toMatchObject({ status: "dead", attempts: 7, nextAttemptAt: null, lastStatusCode: 503, lastError: "the endpoint answered 503", deliveredAt: null });
    t.advance(1000 * HOUR);
    expect(await dispatchDue(t.ctx, { fetcher })).toMatchObject({ attempted: 0 });
    expect(sent).toHaveLength(7);
  });

  it("recovers in the middle of the schedule: delivered on the attempt that succeeds", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_a" });
    t.customer();
    const { fetcher } = recorder(t, (_u, n) => (n < 4 ? 500 : 204));
    for (let i = 0; i < 4; i++) {
      await dispatchDue(t.ctx, { fetcher });
      t.advance(3 * HOUR);
    }
    expect(t.store.listDeliveries("whk_a", 1)[0]).toMatchObject({ status: "delivered", attempts: 4, lastStatusCode: 204, lastError: null });
  });

  it("treats 4xx and 5xx alike: both are retried on the same schedule (D30)", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_404" }, { id: "whk_410" }, { id: "whk_500" }, { id: "whk_503" });
    t.customer();
    const { fetcher } = recorder(t, (url) => Number(/whk_(\d+)/.exec(url)?.[1]));
    expect(await dispatchDue(t.ctx, { fetcher })).toEqual({ attempted: 4, delivered: 0, retrying: 4, dead: 0 });
    for (const id of ["whk_404", "whk_410", "whk_500", "whk_503"]) {
      expect(t.store.listDeliveries(id, 1)[0]).toMatchObject({ status: "pending", attempts: 1, nextAttemptAt: t.now() + MINUTE, lastStatusCode: Number(id.slice(4)) });
    }
  });

  it("retries when the request itself fails, recording the error and no status", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_a" });
    t.customer();
    const { fetcher } = recorder(t, () => new Error("ECONNRESET"));
    await dispatchDue(t.ctx, { fetcher });
    expect(t.store.listDeliveries("whk_a", 1)[0]).toMatchObject({ status: "pending", attempts: 1, lastStatusCode: null, lastError: "ECONNRESET" });
  });
});

describe("ordering", () => {
  it("sends one endpoint's deliveries in event order", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_a" });
    for (let i = 0; i < 6; i++) t.customer({ email: `c${i}@example.test` });
    const { fetcher, sent } = recorder(t);
    await dispatchDue(t.ctx, { fetcher });
    expect(sent.map((s) => s.body.data.email)).toEqual([0, 1, 2, 3, 4, 5].map((i) => `c${i}@example.test`));
  });

  it("does not hold later events back behind a failing one: they are delivered, and the failed one comes later (D31)", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_a" });
    t.customer({ email: "first@example.test" });
    t.customer({ email: "second@example.test" });
    const { fetcher, sent } = recorder(t, (_url, n) => (n === 1 ? 500 : 200));
    await dispatchDue(t.ctx, { fetcher });
    t.advance(MINUTE);
    await dispatchDue(t.ctx, { fetcher });
    expect(sent.map((s) => s.body.data.email)).toEqual(["first@example.test", "second@example.test", "first@example.test"]);
  });

  it("hands out at most `limit` deliveries per dispatch, oldest events first", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_a" });
    for (let i = 0; i < 5; i++) t.customer({ email: `c${i}@example.test` });
    const { fetcher, sent } = recorder(t);
    expect(await dispatchDue(t.ctx, { fetcher, limit: 3 })).toMatchObject({ attempted: 3 });
    expect(sent.map((s) => s.body.data.email)).toEqual(["c0@example.test", "c1@example.test", "c2@example.test"]);
    expect(await dispatchDue(t.ctx, { fetcher, limit: 3 })).toMatchObject({ attempted: 2 });
  });
});

describe("slow endpoints and timeouts", () => {
  it("aborts a request that takes longer than the timeout and retries it", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_a" });
    t.customer();
    const fetcher: Fetcher = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("This operation was aborted")));
    });
    const started = Date.now();
    expect(await dispatchDue(t.ctx, { fetcher, timeoutMs: 100 })).toMatchObject({ retrying: 1 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(t.store.listDeliveries("whk_a", 1)[0]).toMatchObject({ status: "pending", lastError: "This operation was aborted" });
  });

  it("aborts a real slow HTTP endpoint too (default fetcher)", async () => {
    const { base, hits } = await localServer(() => {}); // never answers; the connection is closed when the test ends
    const t = useBilling();
    hooks(t, { id: "whk_a", url: `${base}/slow` });
    t.customer();
    expect(await dispatchDue(t.ctx, { allowPrivateHosts: true, timeoutMs: 150 })).toMatchObject({ retrying: 1 });
    expect(hits).toEqual(["/slow"]);
    expect(t.store.listDeliveries("whk_a", 1)[0]?.lastError).toMatch(/abort/i);
  });

  // BUG-33 (docs/testing.md): deliveries are sent one after another, each waiting up to the timeout (10 s by default), so
  // one slow or dead endpoint delays every other endpoint's webhooks, and with the server's single billing loop, the
  // next billing run too. Probe: a fast endpoint's five deliveries went out at 205, 406, 607, 810 and 1019 ms behind a
  // slow endpoint with a 200 ms timeout.
  it("BUG-33: does not make a fast endpoint wait for a slow one", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_slow" }, { id: "whk_fast" });
    for (let i = 0; i < 5; i++) t.customer();
    const started = Date.now();
    const fastAt: number[] = [];
    const fetcher: Fetcher = (url, init) => {
      if (url.includes("whk_fast")) {
        fastAt.push(Date.now() - started);
        return Promise.resolve({ status: 200 });
      }
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    await dispatchDue(t.ctx, { fetcher, timeoutMs: 100 });
    expect(fastAt).toHaveLength(5);
    expect(Math.max(...fastAt)).toBeLessThan(150); // five slow requests one after another would take 500 ms
  });
});

describe("redirects and refused connections", () => {
  it.each([301, 302, 303, 307, 308])("does not follow a %i redirect: the target is never called, and the delivery is retried", async (code) => {
    const { base, hits } = await localServer((path, res) => {
      if (path === "/hook") {
        res.writeHead(code, { location: "/elsewhere" });
        res.end();
      } else {
        res.writeHead(200);
        res.end();
      }
    });
    const t = useBilling();
    hooks(t, { id: "whk_a", url: `${base}/hook` });
    t.customer();
    expect(await dispatchDue(t.ctx, { allowPrivateHosts: true, timeoutMs: 500 })).toMatchObject({ delivered: 0, retrying: 1 });
    expect(hits).toEqual(["/hook"]);
    expect(t.store.listDeliveries("whk_a", 1)[0]).toMatchObject({ lastStatusCode: code, lastError: `the endpoint answered ${code}` });
  });

  it("retries when nothing listens on the port", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_a", url: "http://127.0.0.1:1/h" });
    t.customer();
    expect(await dispatchDue(t.ctx, { allowPrivateHosts: true, timeoutMs: 500 })).toMatchObject({ retrying: 1 });
    expect(t.store.listDeliveries("whk_a", 1)[0]).toMatchObject({ status: "pending", lastStatusCode: null, lastError: expect.any(String) });
  });

  it("never contacts a private address unless allowed, but keeps retrying it (and finally gives up)", async () => {
    const { base, hits } = await localServer((_p, res) => (res.writeHead(200), res.end()));
    const t = useBilling();
    hooks(t, { id: "whk_a", url: `${base}/h` });
    t.customer();
    for (let i = 0; i < 7; i++) {
      await dispatchDue(t.ctx, { timeoutMs: 500 });
      t.advance(25 * HOUR);
    }
    expect(hits).toEqual([]);
    expect(t.store.listDeliveries("whk_a", 1)[0]).toMatchObject({ status: "dead", attempts: 7, lastError: "the endpoint points at a private address" });
  });
});

describe("dead deliveries", () => {
  it("die without an attempt when the endpoint was disabled or its event is gone, and are never sent again", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_off" }, { id: "whk_gone_event" });
    t.customer();
    const hook = t.store.getWebhook("whk_off");
    t.store.putWebhook({ ...(hook as NonNullable<typeof hook>), active: false });
    const gone = t.store.listDeliveries("whk_gone_event", 1)[0];
    t.store.db.exec("PRAGMA foreign_keys = OFF"); // simulate a lost event row
    t.store.db.run("DELETE FROM events WHERE seq = ?", gone?.eventSeq as number);
    t.store.db.exec("PRAGMA foreign_keys = ON");
    const { fetcher, sent } = recorder(t);
    expect(await dispatchDue(t.ctx, { fetcher })).toEqual({ attempted: 2, delivered: 0, retrying: 0, dead: 2 });
    expect(sent).toEqual([]);
    for (const id of ["whk_off", "whk_gone_event"]) {
      expect(t.store.listDeliveries(id, 1)[0]).toMatchObject({ status: "dead", attempts: 0, lastError: "endpoint or event no longer exists" });
    }
    t.advance(48 * HOUR);
    expect(await dispatchDue(t.ctx, { fetcher })).toMatchObject({ attempted: 0 });
  });

  it("stay listed with their history for the operator (there is no redelivery; see Q9)", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_a" });
    t.customer();
    const { fetcher } = recorder(t, () => 500);
    for (let i = 0; i < 7; i++) {
      await dispatchDue(t.ctx, { fetcher });
      t.advance(25 * HOUR);
    }
    const [d] = t.store.listDeliveries("whk_a", 10);
    expect(d).toMatchObject({ status: "dead", attempts: 7, lastStatusCode: 500 });
    expect(t.store.getEvent(d?.eventSeq as number)?.type).toBe("customer.created"); // the event itself is kept
  });
});

describe("two dispatchers at once", () => {
  // BUG-36 (docs/testing.md): dispatchDue reads the due deliveries and sends them without claiming them first, so two
  // dispatchers running at the same time (the server's loop and a cron `billkeeper run`, or two servers) send every
  // due delivery twice. Receivers can de-duplicate with the billkeeper-delivery header, but the docs promise nothing.
  it("BUG-36: sends each due delivery once, however many dispatchers run", async () => {
    const t = useBilling();
    hooks(t, { id: "whk_a" });
    t.customer();
    const ids: string[] = [];
    let bothStarted: () => void = () => {};
    const gate = new Promise<void>((r) => (bothStarted = r));
    const fetcher: Fetcher = async (_url, init) => {
      await gate; // no answer until both dispatchers are running
      ids.push(init.headers["billkeeper-delivery"] as string);
      return { status: 200 };
    };
    const both = Promise.all([dispatchDue(t.ctx, { fetcher }), dispatchDue(t.ctx, { fetcher })]);
    bothStarted();
    await both;
    expect(ids).toHaveLength(1);
  });
});
