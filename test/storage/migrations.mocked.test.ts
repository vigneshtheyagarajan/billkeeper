/**
 * The migration runner in src/storage/db.ts, driven with a scripted migration list: steps run in order, once, each in
 * its own transaction, and a step that fails halfway leaves no trace and does not move the version.
 */
import { join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Migration } from "../../src/storage/migrations.js";
import { useTempDir } from "../helpers/index.js";

const scripted = vi.hoisted(() => ({ list: [] as Migration[] }));
vi.mock("../../src/storage/migrations.js", () => ({ MIGRATIONS: scripted.list }));

const { Db } = await import("../../src/storage/db.js");

const step1: Migration = { version: 1, name: "log", sql: "CREATE TABLE log (version INTEGER); INSERT INTO log VALUES (1); CREATE TABLE a (x INTEGER);" };
const step2: Migration = { version: 2, name: "second", sql: "INSERT INTO log VALUES (2); INSERT INTO a VALUES (42);" };
const step3: Migration = { version: 3, name: "needs step 1", sql: "INSERT INTO log VALUES (3); ALTER TABLE a ADD COLUMN y TEXT;" };
const failing: Migration = { version: 3, name: "fails halfway", sql: "INSERT INTO log VALUES (3); CREATE TABLE half (x INTEGER); INSERT INTO no_such_table VALUES (1);" };


/** Tests close some handles themselves; teardown must not fail on those. */
function closeQuietly(db: { close(): void }): void {
  try {
    db.close();
  } catch {
    /* already closed */
  }
}

const setList = (...ms: Migration[]) => scripted.list.splice(0, scripted.list.length, ...ms);
const openDb = (path: string) => {
  const db = new Db(path);
  onTestFinished(() => closeQuietly(db));
  return db;
};
const log = (db: InstanceType<typeof Db>) => db.all("SELECT version FROM log").map((r) => Number(r["version"]));

beforeEach(() => setList());

describe("the migration runner", () => {
  it("applies steps in order, so a step can rely on the ones before it", () => {
    setList(step1, step2, step3);
    const db = openDb(join(useTempDir(), "a.db"));
    expect(log(db)).toEqual([1, 2, 3]);
    expect(db.schemaVersion()).toBe(3);
    expect(db.get("SELECT x, y FROM a")).toEqual({ x: 42, y: null });
  });

  it("applies only the missing steps to a database that is one step behind, and each step only once", () => {
    const path = join(useTempDir(), "a.db");
    setList(step1, step2);
    openDb(path).close();
    setList(step1, step2, step3);
    const db = openDb(path);
    expect(log(db)).toEqual([1, 2, 3]);
    db.close();
    expect(log(openDb(path))).toEqual([1, 2, 3]);
  });

  it("rolls back a step that fails halfway and leaves the version where it was", () => {
    const path = join(useTempDir(), "a.db");
    setList(step1, step2);
    openDb(path).close();
    setList(step1, step2, failing);
    expect(() => new Db(path)).toThrow(/no such table/);
    setList(step1, step2);
    const db = openDb(path);
    expect(db.schemaVersion()).toBe(2);
    expect(log(db)).toEqual([1, 2]); // the step's first statement is gone too
    expect(db.get("SELECT name FROM sqlite_master WHERE name = 'half'")).toBeUndefined();
    expect(db.all("SELECT version FROM schema_migrations").map((r) => r["version"])).toEqual([1, 2]);
  });

  it("applies a corrected step on the next open", () => {
    const path = join(useTempDir(), "a.db");
    setList(step1, step2, failing);
    expect(() => new Db(path)).toThrow();
    setList(step1, step2, step3);
    const db = openDb(path);
    expect(db.schemaVersion()).toBe(3);
    expect(log(db)).toEqual([1, 2, 3]);
  });

  it("keeps the steps before a failing one (each step is its own transaction)", () => {
    const path = join(useTempDir(), "a.db");
    setList(step1, step2, failing);
    expect(() => new Db(path)).toThrow();
    setList(step1, step2);
    const db = openDb(path);
    expect(db.schemaVersion()).toBe(2);
    expect(log(db)).toEqual([1, 2]);
  });

  it("fails the same way in memory, where nothing survives anyway", () => {
    setList(step1, failing);
    expect(() => new Db(":memory:")).toThrow(/no such table/);
  });
});
