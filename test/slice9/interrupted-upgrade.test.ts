import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { Store } from "../../src/storage/store.js";
import { ORIGINAL, copyOf, rawRows, runScript, schemaOf, tempDir } from "./kit.js";

/**
 * Item 3: kill the process (SIGKILL: no cleanup at all) while it upgrades an original database, at several moments,
 * then look at the file and restart. The database must be either fully upgraded or fully unchanged (never a schema
 * half applied, never a broken file), and the restart must upgrade it with every row intact.
 *
 * The real upgrade holds the write lock for about 2 ms, so most kills land before or after it. To cut it in the
 * middle too, the "slow" rounds add work to the last migration (write and drop a 300 000-row table, in the same
 * transaction), which makes it last about a second; one round watches the WAL file grow and kills at that moment.
 */

const tmp = tempDir();
afterAll(() => tmp.remove());
const seen = { unchanged: 0, upgraded: 0 };

type State = "unchanged" | "upgraded";

/** What the killed process left, as a fresh connection sees it after SQLite's own recovery. */
function inspect(path: string, rowsBefore: ReturnType<typeof rawRows>, schemaBefore: string[]): State {
  const db = new DatabaseSync(path);
  try {
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    const version = Number((db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r["name"]));
    expect(tables).not.toContain("slow_upgrade");
    expect([3, 4]).toContain(version);
    expect(tables.includes("scheduled_changes")).toBe(version === 4);
    if (version === 3) expect(schemaOf(path)).toEqual(schemaBefore);
  } finally {
    db.close();
  }
  expect(rawRows(path)).toEqual(rowsBefore);
  const v = Number(new DatabaseSync(path, { readOnly: true }).prepare("SELECT MAX(version) AS v FROM schema_migrations").get()?.["v"]);
  return v === 4 ? "upgraded" : "unchanged";
}

/** Restart: the current code opens it (upgrading what is left to upgrade); every row is still there. */
function restart(path: string, rowsBefore: ReturnType<typeof rawRows>): void {
  const store = Store.open(path);
  try {
    expect(store.db.schemaVersion()).toBe(4);
  } finally {
    store.close();
  }
  expect(rawRows(path)).toEqual(rowsBefore);
}

async function killedAt(name: string, delayMs: number | "wal-growing", slow: boolean): Promise<State> {
  const path = copyOf(ORIGINAL, tmp.path(`${name}.db`));
  const rowsBefore = rawRows(path);
  const schemaBefore = schemaOf(path);
  const child = runScript("open.ts", slow ? [path, "--slow", "300000"] : [path]);
  await child.waitFor("opening");
  if (delayMs === "wal-growing") {
    // Kill once the transaction has written a lot into the WAL but cannot have committed yet.
    for (let i = 0; i < 5000; i++) {
      if (existsSync(`${path}-wal`) && statSync(`${path}-wal`).size > 8_000_000) break;
      await new Promise((r) => setTimeout(r, 2));
    }
  } else if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  child.child.kill("SIGKILL");
  await child.exited;
  const state = inspect(path, rowsBefore, schemaBefore);
  seen[state] += 1;
  restart(path, rowsBefore);
  return state;
}

describe("an upgrade killed part way", () => {
  for (const delay of [0, 30, 80, 150, 300]) {
    it(`the real upgrade, killed ${delay} ms after the process said it was opening: fully upgraded or untouched`, async () => {
      await killedAt(`real-${delay}`, delay, false);
    }, 20_000);
  }

  for (const delay of [50, 200, 400, 600, 900, 1400]) {
    it(`a slow upgrade, killed after ${delay} ms: fully upgraded or untouched`, async () => {
      await killedAt(`slow-${delay}`, delay, true);
    }, 20_000);
  }

  it("a slow upgrade killed while its transaction is writing: untouched", async () => {
    expect(await killedAt("slow-watched", "wal-growing", true)).toBe("unchanged");
  }, 20_000);

  it("the kills landed on both sides: some left the database untouched, some fully upgraded", () => {
    expect(seen.unchanged).toBeGreaterThan(0);
    expect(seen.upgraded).toBeGreaterThan(0);
  });
});
