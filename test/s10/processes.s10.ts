/**
 * Slice 10 helpers for tests with other processes:
 *   - `spawnS10Worker(script, args)` runs test/s10/workers/<script> in its own Node process (same shape as the slice 9
 *     helper, which only knows its own workers directory). `send(text)` writes to its stdin, which the dispatch
 *     worker waits on before it starts.
 *   - `startReceiver()` is a webhook receiver on a loopback port. It counts requests per `billkeeper-delivery` id and
 *     holds every answer until `release()` is called, so the test decides how long deliveries are in flight.
 *   - `startHoldingGateway(fake)` serves a FakeGateway over HTTP like the slice 9 gateway, but holds every refund
 *     until `release()`, so a test can keep one refund in flight while another process tries a second one.
 * Every wait here is for an event (output printed, a request arrived, a process exited). The only timers are guards
 * that turn a hang into a clear failure.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import type { FakeGateway } from "../../src/gateway/fake.js";
import type { WorkerRun } from "../s9/processes.s9.js";

const WORKERS = fileURLToPath(new URL("./workers/", import.meta.url));

/** Resolves when `check()` becomes true, re-checked whenever `subscribe`'s callback fires; rejects after the guard. */
export function when(check: () => boolean, subscribe: (wake: () => void) => () => void, guardMs: number, what: () => string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (check()) return resolve();
    const guard = setTimeout(() => {
      unsubscribe();
      reject(new Error(what()));
    }, guardMs);
    const unsubscribe = subscribe(() => {
      if (!check()) return;
      clearTimeout(guard);
      unsubscribe();
      resolve();
    });
  });
}

export interface S10Worker extends WorkerRun {
  /** Write to the worker's stdin. */
  send(text: string): void;
}

export function spawnS10Worker(script: string, args: readonly string[]): S10Worker {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", `${WORKERS}${script}`, ...args], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
  onTestFinished(() => {
    if (child.exitCode === null) child.kill();
  });
  return {
    lines: done.then(() => undefined),
    done,
    send: (text) => void child.stdin.write(text),
    waitFor: (text, ms = 30_000) =>
      when(
        () => stdout.includes(text),
        (wake) => {
          child.stdout.on("data", wake);
          child.on("close", wake);
          return () => {
            child.stdout.off("data", wake);
            child.off("close", wake);
          };
        },
        ms,
        () => `worker ${script} never printed ${JSON.stringify(text)}; stderr: ${stderr}`,
      ),
  };
}

export interface Receiver {
  readonly url: string;
  /** Requests per delivery id, in arrival order of first sight. */
  readonly counts: Map<string, number>;
  /** Event ids in arrival order, per request path. */
  readonly eventsByPath: Map<string, string[]>;
  /** How many requests are being held right now. */
  held(): number;
  /** Answer everything held, and everything that comes later at once. */
  release(): void;
  /** Resolves once at least n requests have arrived. */
  waitForRequests(n: number, ms?: number): Promise<void>;
}

export async function startReceiver(): Promise<Receiver> {
  const counts = new Map<string, number>();
  const eventsByPath = new Map<string, string[]>();
  const arrivals = new Set<() => void>();
  let waiting: Array<() => void> = [];
  let released = false;
  let total = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const id = String(req.headers["billkeeper-delivery"]);
    counts.set(id, (counts.get(id) ?? 0) + 1);
    const path = req.url as string;
    eventsByPath.set(path, [...(eventsByPath.get(path) ?? []), JSON.parse(Buffer.concat(chunks).toString("utf8")).id]);
    total += 1;
    const held = released ? null : new Promise<void>((resolve) => waiting.push(resolve)); // answered on release()
    for (const wake of arrivals) wake();
    if (held) await held;
    res.writeHead(204).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const release = () => {
    released = true;
    const w = waiting;
    waiting = [];
    for (const r of w) r();
  };
  onTestFinished(() => new Promise<void>((resolve) => {
    release();
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    counts,
    eventsByPath,
    held: () => waiting.length,
    release,
    waitForRequests: (n, ms = 30_000) =>
      when(
        () => total >= n,
        (wake) => {
          arrivals.add(wake);
          return () => arrivals.delete(wake);
        },
        ms,
        () => `only ${total} of ${n} requests arrived`,
      ),
  };
}

export interface HoldingGateway {
  readonly url: string;
  /** Refund requests received so far (answered or held). */
  refundRequests(): number;
  /** Resolves once at least n refund requests have arrived (and are held). */
  waitForRefundRequests(n: number, ms?: number): Promise<void>;
  release(): void;
}

export async function startHoldingGateway(fake: FakeGateway): Promise<HoldingGateway> {
  let requests = 0;
  let released = false;
  let waiting: Array<() => void> = [];
  const arrivals = new Set<() => void>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (req.url === "/refund") {
      requests += 1;
      const held = released ? null : new Promise<void>((resolve) => waiting.push(resolve));
      for (const wake of arrivals) wake();
      if (held) await held;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await fake.refund(body)));
      return;
    }
    if (req.url === "/charge") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await fake.charge(body)));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const release = () => {
    released = true;
    const w = waiting;
    waiting = [];
    for (const r of w) r();
  };
  onTestFinished(() => new Promise<void>((resolve) => {
    release();
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    refundRequests: () => requests,
    waitForRefundRequests: (n, ms = 30_000) =>
      when(
        () => requests >= n,
        (wake) => {
          arrivals.add(wake);
          return () => arrivals.delete(wake);
        },
        ms,
        () => `only ${requests} of ${n} refund requests arrived`,
      ),
    release,
  };
}
