/**
 * Slice 9 helpers for tests that need other processes on the same database file:
 *   - `startSharedGateway()` serves a FakeGateway over HTTP on a loopback port, so several processes charge through one
 *     gateway that remembers idempotency keys across all of them (as a real gateway does). With `barrier: n`, a charge
 *     is answered only once n requests with the same key have arrived (or after `barrierMs`): that makes runners in
 *     different processes be in flight at the same time, every time, instead of by luck.
 *   - `spawnWorker(script, args)` runs test/s9/workers/<script> in its own Node process and collects its output.
 */
import { spawn } from "node:child_process";
import { type IncomingMessage, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import { FakeGateway } from "../../src/gateway/fake.js";

export interface SharedGateway {
  readonly url: string;
  readonly fake: FakeGateway;
  /** How many charge requests arrived per idempotency key. */
  readonly requests: Map<string, number>;
}

const readJson = async (req: IncomingMessage): Promise<any> => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};

export async function startSharedGateway(opts: { barrier?: number; barrierMs?: number } = {}): Promise<SharedGateway> {
  const fake = new FakeGateway();
  const requests = new Map<string, number>();
  const waiting = new Map<string, Array<() => void>>();
  const barrier = opts.barrier ?? 1;
  const server = createServer(async (req, res) => {
    const body = await readJson(req);
    if (req.url === "/charge") {
      const key = body.idempotencyKey as string;
      requests.set(key, (requests.get(key) ?? 0) + 1);
      await new Promise<void>((release) => {
        const list = [...(waiting.get(key) ?? []), release];
        if (list.length >= barrier) {
          waiting.delete(key);
          for (const r of list) r();
        } else {
          waiting.set(key, list);
          setTimeout(release, opts.barrierMs ?? 3000); // never wait forever on a runner that did not come
        }
      });
      const result = await fake.charge(body);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
      return;
    }
    if (req.url === "/refund") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await fake.refund(body)));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, fake, requests };
}

const WORKERS = fileURLToPath(new URL("./workers/", import.meta.url));

export interface WorkerRun {
  readonly lines: Promise<void>;
  readonly done: Promise<{ code: number | null; stdout: string; stderr: string }>;
  /** Resolves when the worker has printed `text`. */
  waitFor(text: string, ms?: number): Promise<void>;
}

export function spawnWorker(script: string, args: readonly string[]): WorkerRun {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", `${WORKERS}${script}`, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
  return {
    lines: done.then(() => undefined),
    done,
    // Checked on every chunk of output (and on exit); the timer only turns a hang into a clear failure.
    waitFor: (text, ms = 30_000) =>
      new Promise<void>((resolve, reject) => {
        const check = () => {
          if (!stdout.includes(text)) return;
          cleanup();
          resolve();
        };
        const guard = setTimeout(() => {
          cleanup();
          reject(new Error(`worker ${script} never printed ${JSON.stringify(text)}; stderr: ${stderr}`));
        }, ms);
        const cleanup = () => {
          clearTimeout(guard);
          child.stdout.off("data", check);
          child.off("close", check);
        };
        child.stdout.on("data", check);
        child.on("close", check);
        check();
      }),
  };
}
