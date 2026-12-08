/**
 * Slice 8 helpers for the command line (src/cli/index.ts):
 *   - `runCli(argv, env)` runs `main(argv)` in this process against the given environment, capturing stdout, stderr
 *     and the exit code, and restores the environment afterwards;
 *   - `buildCliWorld(path)` writes a small, fully deterministic billing history to a database file (with the ids
 *     mocked to be sequential by the calling test file, every id and number in the output is fixed);
 *   - `spawnCli(argv, env)` runs the real entry point in its own Node process, for `serve` and for crashes.
 * Every call points BILLKEEPER_DB at a temporary file, so nothing is ever written to the repository.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import { main } from "../../src/cli/index.js";
import { makeBilling } from "../helpers/index.js";

export interface CliResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

const KEYS = ["BILLKEEPER_DB", "BILLKEEPER_API_KEY", "BILLKEEPER_PORT", "BILLKEEPER_HOST", "BILLKEEPER_INVOICE_PREFIX", "BILLKEEPER_DUE_DAYS", "BILLKEEPER_SELLER_NAME", "BILLKEEPER_TICK_MS", "BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS"];

export async function runCli(argv: string[], env: Record<string, string>): Promise<CliResult> {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  let out = "";
  let err = "";
  const o = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => ((out += String(chunk)), true));
  const e = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((err += String(chunk)), true));
  try {
    const code = await main(argv);
    return { code, out, err };
  } finally {
    o.mockRestore();
    e.mockRestore();
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const ENTRY = fileURLToPath(new URL("../../src/cli/index.ts", import.meta.url));
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

export interface Spawned {
  readonly code: Promise<number | null>;
  readonly output: () => { out: string; err: string };
  /** Resolves when stdout contains `text`. */
  readonly waitFor: (text: string, ms?: number) => Promise<void>;
  readonly kill: (signal: NodeJS.Signals) => void;
}

export function spawnCli(argv: string[], env: Record<string, string>): Spawned {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !KEYS.includes(k))) as Record<string, string>;
  const child = spawn(process.execPath, ["--import", "tsx", "--disable-warning=ExperimentalWarning", ENTRY, ...argv], { cwd: ROOT, env: { ...clean, ...env } });
  let out = "";
  let err = "";
  child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
  child.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
  const code = new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
  return {
    code,
    output: () => ({ out, err }),
    // Checked on every chunk of output (and on exit); the timer only turns a hang into a clear failure.
    waitFor: (text, ms = 20_000) =>
      new Promise<void>((resolve, reject) => {
        const check = () => {
          if (!out.includes(text)) return;
          cleanup();
          resolve();
        };
        const guard = setTimeout(() => {
          cleanup();
          reject(new Error(`timed out waiting for ${JSON.stringify(text)}; stdout: ${out}; stderr: ${err}`));
        }, ms);
        const cleanup = () => {
          clearTimeout(guard);
          child.stdout.off("data", check);
          child.off("exit", check);
        };
        child.stdout.on("data", check);
        child.on("exit", check);
        check();
      }),
    kill: (signal) => void child.kill(signal),
  };
}

/** Facts about the world the tests can refer to. */
export interface CliWorld {
  readonly ada: string;
  readonly cy: string;
  readonly adaInvoice: string;
  readonly openInvoice: string;
}

/**
 * 1 March 2026, 10:00 UTC: Starter (EUR 19.99 monthly), Annual (USD 120.00 yearly) and Seats (EUR 5.00 per seat).
 * Ada takes Starter and gets 5.00 back; Ben takes Annual; Cy's card is declined on 3 Seats (an open invoice of 15.00);
 * Dee is in a 14-day trial of Starter. On 20 March at 12:00 Ada also buys 2 Seats (10.00, paid).
 */
export async function buildCliWorld(path: string): Promise<CliWorld> {
  const t = makeBilling({ dbPath: path, start: "2026-03-01T10:00:00Z" });
  try {
    const starter = t.plan({ name: "Starter", currency: "EUR", pricing: { model: "flat", amount: 1999 } });
    const annual = t.plan({ name: "Annual", currency: "USD", interval: { unit: "year" }, pricing: { model: "flat", amount: 12000 } });
    const seats = t.plan({ name: "Seats", currency: "EUR", pricing: { model: "per_unit", unitAmount: 500 } });
    const ada = t.customer({ email: "ada@example.test", name: "Ada Lovelace" });
    const adaSub = await t.subscribe({ customer: ada, plan: starter });
    const payment = t.store.listPaymentsForInvoice(adaSub.invoice!.id)[0]!;
    await t.billing.refundPayment({ paymentId: payment.id, amount: 500, reason: "late start" });
    const ben = t.customer({ email: "ben@example.test", name: "Ben Franklin" });
    await t.subscribe({ customer: ben, plan: annual });
    const cy = t.customer({ email: "cy@example.test", name: "Cy Young" });
    t.gateway.decline(cy.id, "insufficient_funds");
    const cySub = await t.subscribe({ customer: cy, plan: seats, body: { quantity: 3 } });
    const dee = t.customer({ email: "dee@example.test", name: "Dee Dee" });
    await t.subscribe({ customer: dee, plan: starter, body: { trialDays: 14 } });
    t.at("2026-03-20T12:00:00Z");
    await t.subscribe({ customer: ada, plan: seats, body: { quantity: 2 } });
    return { ada: ada.id, cy: cy.id, adaInvoice: adaSub.invoice!.id, openInvoice: cySub.invoice!.id };
  } finally {
    t.close();
  }
}
