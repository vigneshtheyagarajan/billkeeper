import { createInterface } from "node:readline";
import { performance } from "node:perf_hooks";
import { createApp } from "../../../src/api/server.js";
import { dispatchDue } from "../../../src/billing/dispatcher.js";
import { Billing } from "../../../src/billing/engine.js";
import { Store } from "../../../src/storage/store.js";
import { type Clock, ManualClock, SystemClock } from "../../../src/util/clock.js";
import { SharedGateway } from "./shared-gateway.js";

/**
 * A separate process with its own engine on a shared database file, driven by JSON lines on stdin (one answer per
 * line on stdout). Used by the slice 8 tests to run two billing runs, a dispatcher, an API server and writers at
 * the same time for real: separate processes, separate SQLite connections, real locks.
 *
 * Commands: open, run, loop, dispatch, serve, shuffle, exit. See test/slice8/kit.ts for the calling side.
 */

interface Cmd {
  readonly op: string;
  readonly [k: string]: unknown;
}

let store: Store | null = null;
let billing: Billing | null = null;
let gateway: SharedGateway | null = null;
let clock: Clock = new SystemClock();
let manual: ManualClock | null = null;

const reply = (v: unknown): void => void process.stdout.write(JSON.stringify(v) + "\n");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function need(): Billing {
  if (!billing) throw new Error("open first");
  return billing;
}

async function handle(c: Cmd): Promise<unknown> {
  switch (c.op) {
    case "open": {
      store?.close();
      gateway?.close();
      const delayMin = Number(c["delayMin"] ?? 0);
      const delayMax = Number(c["delayMax"] ?? 0);
      const after = Number(c["afterMs"] ?? 0);
      gateway = new SharedGateway(String(c["gateway"]), () => delayMin + Math.floor(Math.random() * (delayMax - delayMin + 1)), () => after);
      store = Store.open(String(c["db"]), { busyTimeoutMs: Number(c["busyMs"] ?? 10_000) });
      if (typeof c["clock"] === "number") {
        manual = new ManualClock(c["clock"]);
        clock = manual;
      } else {
        manual = null;
        clock = new SystemClock();
      }
      billing = new Billing(store, gateway, clock);
      return { pid: process.pid };
    }
    case "run": {
      if (typeof c["at"] === "number") manual?.set(c["at"]);
      if (typeof c["waitMs"] === "number") await sleep(c["waitMs"]);
      const r = await need().runDue();
      return { processed: r.processed, invoices: r.invoices, outcomes: r.collected.map((x) => x.outcome), errors: r.errors };
    }
    case "dispatch": {
      if (typeof c["at"] === "number") manual?.set(c["at"]);
      return await dispatchDue(need().ctx, { limit: 100_000, fetcher: fetcher() });
    }
    case "loop": {
      // Run the billing run (or the dispatcher) again and again for durationMs.
      const until = performance.now() + Number(c["durationMs"] ?? 1000);
      const pause = Number(c["pauseMs"] ?? 5);
      let rounds = 0;
      const errors: unknown[] = [];
      const outcomes: Record<string, number> = {};
      while (performance.now() < until) {
        try {
          if (c["what"] === "dispatch") await dispatchDue(need().ctx, { limit: 100_000, fetcher: fetcher() });
          else {
            const r = await need().runDue();
            errors.push(...r.errors);
            for (const x of r.collected) outcomes[x.outcome] = (outcomes[x.outcome] ?? 0) + 1;
          }
        } catch (e) {
          errors.push({ thrown: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
        }
        rounds += 1;
        await sleep(pause);
      }
      return { rounds, errors, outcomes };
    }
    case "serve": {
      const { server } = createApp(need(), { apiKey: String(c["apiKey"]), rateLimitPerMinute: 0 });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const addr = server.address();
      return { port: typeof addr === "object" && addr ? addr.port : 0 };
    }
    case "shuffle": {
      // A writer for the snapshot test: move one seat from one subscription to another in one transaction, again and
      // again, so the total number of seats (and the MRR) never changes. Reports how long each commit took.
      const ids = c["ids"] as string[];
      const until = performance.now() + Number(c["durationMs"] ?? 1000);
      let commits = 0;
      let maxMs = 0;
      const latencies: number[] = [];
      let i = 0;
      while (performance.now() < until) {
        const a = ids[i % ids.length] as string;
        const b = ids[(i * 7 + 3) % ids.length] as string;
        i += 1;
        if (a === b) continue;
        const started = performance.now();
        store!.tx(() => {
          const from = store!.requireSubscription(a);
          const to = store!.requireSubscription(b);
          if (from.quantity <= 1) return;
          store!.updateSubscription(from, { ...from, quantity: from.quantity - 1, version: from.version + 1 });
          store!.updateSubscription(to, { ...to, quantity: to.quantity + 1, version: to.version + 1 });
        });
        const ms = performance.now() - started;
        latencies.push(ms);
        maxMs = Math.max(maxMs, ms);
        commits += 1;
        await sleep(0);
      }
      latencies.sort((x, y) => x - y);
      return { commits, maxMs, p99Ms: latencies[Math.floor(latencies.length * 0.99)] ?? 0 };
    }
    case "hold": {
      // Hold the write lock for `ms`, as a long transaction in another process would.
      store!.db.exec("BEGIN IMMEDIATE");
      await sleep(Number(c["ms"] ?? 100));
      store!.db.exec("ROLLBACK");
      return { held: true };
    }
    case "exit":
      store?.close();
      gateway?.close();
      setTimeout(() => process.exit(0), 10);
      return { bye: true };
    default:
      throw new Error(`unknown op ${c.op}`);
  }
}

function fetcher() {
  return async (_url: string, init: { headers: Record<string, string>; body: string }) => {
    const delivery = init.headers["billkeeper-delivery"] ?? "?";
    const event = (JSON.parse(init.body) as { id: string }).id;
    gateway!.recordSent(delivery, event);
    return { status: 200 };
  };
}

const rl = createInterface({ input: process.stdin });
// Commands are handled one at a time, in order.
let chain = Promise.resolve();
rl.on("line", (line) => {
  chain = chain.then(async () => {
    let cmd: Cmd;
    try {
      cmd = JSON.parse(line) as Cmd;
    } catch {
      return reply({ ok: false, error: "bad json" });
    }
    try {
      reply({ ok: true, value: await handle(cmd) });
    } catch (e) {
      reply({ ok: false, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
    }
  });
});
reply({ ready: true });
