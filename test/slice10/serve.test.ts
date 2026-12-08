import { spawn } from "node:child_process";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { listen } from "../../src/api/server.js";
import { Billing } from "../../src/billing/engine.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock, SystemClock } from "../../src/util/clock.js";
import { jsonLogger } from "../../src/util/log.js";
import { ROOT, tempDir } from "./kit.js";

/**
 * The server as docs/operations.md describes it: `billkeeper serve` in its own process (start, health, metrics,
 * logs, stop), and two defects found while writing that guide:
 * - a port already in use printed "listening on ..." and then crashed with a stack trace;
 * - the background billing loop threw away the errors of the run: a subscription the run could not process was
 *   logged nowhere, so an operator running only `serve` never saw it.
 */

const tmp = tempDir();
afterAll(() => tmp.remove());
const KEY = "operations-test-key-0123456789";

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

function serve(env: Record<string, string>) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli/index.ts", "serve"], { cwd: ROOT, env: { ...process.env, NODE_NO_WARNINGS: "1", BILLKEEPER_LOG: "on", BILLKEEPER_API_KEY: KEY, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (c: Buffer) => (out += c.toString()));
  child.stderr.on("data", (c: Buffer) => (err += c.toString()));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  const listening = new Promise<void>((resolve, reject) => {
    const t = setInterval(() => {
      if (out.includes("listening on")) {
        clearInterval(t);
        resolve();
      }
    }, 20);
    void exited.then(() => {
      clearInterval(t);
      reject(new Error(`serve exited: ${out} ${err}`));
    });
  });
  // A test that expects the start to fail does not wait for "listening": that rejection is expected, not unhandled.
  listening.catch(() => undefined);
  return { child, out: () => out, err: () => err, exited, listening };
}

describe("billkeeper serve", () => {
  it("starts, answers /healthz without a key and /metrics with one, logs applied changes as JSON, and stops on SIGTERM", async () => {
    const db = tmp.path("serve.db");
    const b = new Billing(Store.open(db), new FakeGateway(), new SystemClock());
    const plan = b.createPlan({ name: "Team", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });
    const c = b.createCustomer({ email: "ops@example.com", name: "Ops" });
    const sub = (await b.createSubscription({ customerId: c.id, planId: plan.id, quantity: 2 })).subscription;
    b.scheduleChange(sub.id, { effectiveAt: Date.now() + 300, quantity: 3 });
    b.store.close();
    const port = await freePort();
    const s = serve({ BILLKEEPER_DB: db, BILLKEEPER_PORT: String(port), BILLKEEPER_TICK_MS: "1000" });
    await s.listening;
    expect(s.out()).toBe(`listening on http://127.0.0.1:${port}\n`);
    const base = `http://127.0.0.1:${port}`;
    expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ ok: true });
    expect((await fetch(`${base}/metrics`)).status).toBe(401);
    const metrics = await (await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${KEY}` } })).text();
    expect(metrics).toMatch(/^# HELP billkeeper_subscriptions /m);
    // The loop runs every second: the change applies and one JSON line says so on stderr.
    for (let i = 0; i < 100 && !s.err().includes("scheduled change applied"); i++) await new Promise((r) => setTimeout(r, 50));
    const line = JSON.parse(s.err().split("\n").find((l) => l.includes("scheduled change applied"))!);
    expect(Object.keys(line)).toEqual(["t", "level", "msg", "changeId", "subscriptionId", "customerId", "effectiveAt", "timing", "kinds", "invoiceIds"]);
    expect(line).toMatchObject({ level: "info", msg: "scheduled change applied", subscriptionId: sub.id, timing: "mid_period", kinds: ["quantity"] });
    s.child.kill("SIGTERM");
    expect(await s.exited).toBe(0);
  }, 30_000);

  it("a port already in use is one clear error and exit code 1 (it used to print 'listening' and crash)", async () => {
    const busy = createServer().listen(0, "127.0.0.1");
    await new Promise((r) => busy.once("listening", r));
    const port = (busy.address() as AddressInfo).port;
    try {
      const s = serve({ BILLKEEPER_DB: tmp.path("busy-port.db"), BILLKEEPER_PORT: String(port) });
      expect(await s.exited).toBe(1);
      expect(s.out()).toBe("");
      expect(s.err()).toBe(`error: cannot listen on 127.0.0.1:${port}: the port is already in use\n`);
    } finally {
      busy.close();
    }
  }, 30_000);
});

describe("the server's background billing loop", () => {
  it("logs a subscription the run cannot process, every time it tries (it used to be silent)", async () => {
    const db = tmp.path("stuck.db");
    const clock = new ManualClock(Date.UTC(2025, 0, 31, 9));
    const lines: string[] = [];
    const billing = new Billing(Store.open(db), new FakeGateway(), clock, { logger: jsonLogger((l) => lines.push(l)) });
    const plan = billing.createPlan({ name: "Gone", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 1000 } });
    const c = billing.createCustomer({ email: "stuck@example.com", name: "Stuck" });
    const sub = (await billing.createSubscription({ customerId: c.id, planId: plan.id })).subscription;
    // A damaged row: the plan is gone (a bad manual edit), so the renewal can never be invoiced.
    const raw = new DatabaseSync(db);
    raw.prepare("DELETE FROM plans WHERE id = ?").run(plan.id);
    raw.close();
    clock.set(sub.currentPeriodEnd);
    const port = await freePort();
    const running = listen(billing, { apiKey: KEY, port, tickMs: 1000 });
    try {
      await running.ready;
      for (let i = 0; i < 60 && lines.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
      const logged = JSON.parse(lines[0]!);
      expect(logged).toMatchObject({ level: "error", msg: "billing run: a subscription could not be processed", subscriptionId: sub.id, error: `plan ${plan.id} does not exist` });
    } finally {
      await running.stop();
      billing.store.close();
    }
  }, 30_000);
});
