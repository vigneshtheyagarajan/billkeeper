/**
 * Make the upgrade fixtures with the ORIGINAL code (0.1.0, the commit before any scheduled-change work):
 *
 *   git archive ec25fd7 billkeeper | tar -x -C /tmp/orig && ln -s "$PWD/node_modules" /tmp/orig/billkeeper/node_modules
 *   npx tsx test/slice9/fixtures/generate.ts /tmp/orig/billkeeper test/slice9/fixtures
 *
 * It writes original-0.1.0.db (the book with the 0.1.0 two-engine replay damage) and original-0.1.0-plain.db (the
 * same book without it), plus original-0.1.0-empty.db (just the original schema). Ids are made deterministic (SHA-256
 * of a counter instead of random bytes) so the files are the same every time they are generated. The files are in WAL
 * mode, as the original code leaves every database it opens.
 */
import { createHash } from "node:crypto";
import crypto from "node:crypto";
import { rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
if (args.length !== 2) throw new Error("usage: generate.ts <source tree> <output folder>");
const root = resolve(args[0] as string);
const outDir = resolve(args[1] as string);

let counter = 0;
(crypto as { randomBytes: unknown }).randomBytes = (n: number) => {
  const chunks: Buffer[] = [];
  for (let k = 0; chunks.length * 32 < n; k++) chunks.push(createHash("sha256").update(`book:${counter}:${k}`).digest());
  counter += 1;
  return Buffer.concat(chunks).subarray(0, n);
};
syncBuiltinESMExports();

const from = (p: string) => import(pathToFileURL(join(root, "src", p)).href);
const { Billing } = await from("billing/engine.ts");
const { Store } = await from("storage/store.ts");
const { ManualClock } = await from("util/clock.ts");
const { dispatchDue } = await from("billing/dispatcher.ts");
const { writeBook } = await import("./book.js");

/** Write to a scratch file, then VACUUM INTO the fixture: one compact file, no -wal or -shm beside it. */
async function make(name: string, write: (path: string) => Promise<unknown>) {
  const scratch = join(outDir, `${name}.scratch`);
  const out = join(outDir, name);
  for (const f of [scratch, `${scratch}-wal`, `${scratch}-shm`, out]) rmSync(f, { force: true });
  counter = 0;
  await write(scratch);
  const db = new DatabaseSync(scratch);
  db.exec(`VACUUM INTO '${out}'`);
  db.close();
  // VACUUM INTO writes a rollback-journal file; the original code always runs in WAL mode, as will a real database.
  const wal = new DatabaseSync(out);
  wal.exec("PRAGMA journal_mode = WAL");
  wal.close();
  for (const f of [scratch, `${scratch}-wal`, `${scratch}-shm`]) rmSync(f, { force: true });
  console.log(`wrote ${out}`);
}

const engine = { Billing, Store, ManualClock, dispatchDue };
await make("original-0.1.0.db", (p) => writeBook(engine, p, { replayRace: true }));
await make("original-0.1.0-plain.db", (p) => writeBook(engine, p));
await make("original-0.1.0-empty.db", async (p) => Store.open(p).close());
