import { type ChildProcess, spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Billing } from "../../src/billing/engine.js";
import { dispatchDue } from "../../src/billing/dispatcher.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";
import { BookGateway, type Engine } from "./fixtures/book.js";

/** Shared set-up for the slice 9 (upgrade safety) tests. */

export const ROOT = new URL("../../", import.meta.url).pathname;
export const FIXTURES = new URL("./fixtures/", import.meta.url).pathname;
/** The book written by the original code, with the 0.1.0 two-engine replay damage in it. */
export const ORIGINAL = join(FIXTURES, "original-0.1.0.db");
/** The same book without the replay damage: comparable with the same steps run by the current code. */
export const ORIGINAL_PLAIN = join(FIXTURES, "original-0.1.0-plain.db");
/** Just the schema the original code creates, no rows. */
export const ORIGINAL_EMPTY = join(FIXTURES, "original-0.1.0-empty.db");
/** The schema version the original code writes. */
export const ORIGINAL_VERSION = 3;

/** The current engine, in the shape the book's steps take. */
export const CURRENT: Engine = { Billing, Store, ManualClock, dispatchDue };

export function tempDir(prefix = "bk-slice9-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, path: (name: string) => join(dir, name), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A private copy of a fixture (tests must never write to the fixtures themselves). */
export function copyOf(fixture: string, to: string): string {
  copyFileSync(fixture, to);
  return to;
}

/** Every table the book uses, in a fixed order (schema_migrations and SQLite's own tables are looked at separately). */
export const BOOK_TABLES = [
  "customers", "plans", "coupons", "redemptions", "tax_rates", "subscriptions", "invoices", "payments", "refunds", "credit_notes",
  "balance_entries", "usage_records", "events", "webhooks", "deliveries", "settings", "sequences", "idempotency_keys",
] as const;

/** Every row of every book table exactly as stored, in insertion order, with its rowid. */
export function rawRows(path: string, tables: readonly string[] = BOOK_TABLES): Record<string, unknown[]> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const out: Record<string, unknown[]> = {};
    for (const t of tables) out[t] = db.prepare(`SELECT rowid AS _rowid, * FROM ${t} ORDER BY rowid`).all().map((r) => ({ ...r }));
    return out;
  } finally {
    db.close();
  }
}

const ID = /\b(cus|plan|sub|inv|li|cpn|pay|re|use|tax|evt|whk|dlv|cn|sch)_[0-9a-z]{16}\b/g;

/**
 * The rows of `tables` with every id replaced by its kind and order of first appearance (cus#1, inv#7, ...), read in
 * insertion order. Two books written by the same steps compare equal this way even though their random ids differ,
 * and a payment pointing at the wrong invoice still shows.
 */
export function canonical(path: string, tables: readonly string[] = BOOK_TABLES): Record<string, string[]> {
  const rows = rawRows(path, tables);
  const names = new Map<string, string>();
  const counts = new Map<string, number>();
  const rename = (s: string) =>
    s.replace(ID, (id, kind: string) => {
      let n = names.get(id);
      if (!n) {
        const k = (counts.get(kind) ?? 0) + 1;
        counts.set(kind, k);
        n = `${kind}#${k}`;
        names.set(id, n);
      }
      return n;
    });
  const out: Record<string, string[]> = {};
  for (const t of tables) {
    out[t] = (rows[t] ?? []).map((r) => {
      const { _rowid, ...rest } = r as Record<string, unknown>;
      void _rowid;
      return rename(JSON.stringify(rest));
    });
  }
  return out;
}

/** The schema as SQLite keeps it: every table, index and trigger with its SQL. */
export function schemaOf(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all().map((r) => `${r["type"]} ${r["name"]}: ${r["sql"]}`);
  } finally {
    db.close();
  }
}

export function versionsOf(path: string): Array<{ version: number; name: string }> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT version, name FROM schema_migrations ORDER BY version").all().map((r) => ({ version: Number(r["version"]), name: String(r["name"]) }));
  } finally {
    db.close();
  }
}

/** An engine on an (upgraded) file, with the book's gateway and a manual clock. */
export function engineOn(path: string, at: number, gateway = new BookGateway()) {
  const store = Store.open(path);
  const clock = new ManualClock(at);
  return { store, clock, gateway, billing: new Billing(store, gateway, clock) };
}

// ------------------------------------------------------------------ child processes

export interface Child {
  readonly child: ChildProcess;
  readonly out: () => string;
  readonly err: () => string;
  readonly exited: Promise<number | null>;
  /** Resolves when the child wrote a line containing `text` to stdout. */
  waitFor(text: string, ms?: number): Promise<void>;
}

/** Run test/slice9/harness/<script> in its own Node process with `args`. */
export function runScript(script: string, args: string[], env: Record<string, string> = {}): Child {
  const child = spawn(process.execPath, ["--import", "tsx", join("test/slice9/harness", script), ...args], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE_NO_WARNINGS: "1", ...env },
  });
  let out = "";
  let err = "";
  const waiters: Array<{ text: string; resolve: () => void }> = [];
  child.stdout!.on("data", (c: Buffer) => {
    out += c.toString();
    for (const w of [...waiters]) if (out.includes(w.text)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve();
    }
  });
  child.stderr!.on("data", (c: Buffer) => (err += c.toString()));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  return {
    child,
    out: () => out,
    err: () => err,
    exited,
    waitFor(text, ms = 20_000) {
      if (out.includes(text)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        waiters.push({ text, resolve });
        setTimeout(() => reject(new Error(`no "${text}" from ${script} within ${ms} ms; stdout: ${out}; stderr: ${err}`)), ms);
        void exited.then(() => setTimeout(() => reject(new Error(`${script} exited before "${text}"; stdout: ${out}; stderr: ${err}`)), 50));
      });
    },
  };
}

// ------------------------------------------------------------------ the command line, in process

/** Run `billkeeper ...args` in this process with the given environment; returns the exit code and what it printed. */
export async function cli(args: string[], env: Record<string, string>): Promise<{ code: number; out: string; err: string }> {
  const { vi } = await import("vitest");
  const { main } = await import("../../src/cli/index.js");
  const saved = new Map<string, string | undefined>();
  for (const k of Object.keys(process.env)) if (k.startsWith("BILLKEEPER_")) saved.set(k, process.env[k]);
  for (const k of saved.keys()) delete process.env[k];
  Object.assign(process.env, { BILLKEEPER_LOG: "off", ...env });
  const out: string[] = [];
  const err: string[] = [];
  const o = vi.spyOn(process.stdout, "write").mockImplementation((s) => void out.push(String(s)) as unknown as boolean);
  const e = vi.spyOn(process.stderr, "write").mockImplementation((s) => void err.push(String(s)) as unknown as boolean);
  try {
    return { code: await main(args), out: out.join(""), err: err.join("") };
  } finally {
    o.mockRestore();
    e.mockRestore();
    for (const k of Object.keys(process.env)) if (k.startsWith("BILLKEEPER_")) delete process.env[k];
    for (const [k, v] of saved) if (v !== undefined) process.env[k] = v;
  }
}
