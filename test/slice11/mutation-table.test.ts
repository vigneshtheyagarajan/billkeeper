import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error: a plain ES module with no type declarations (it is a script first).
import { EXTRA, MUTATIONS } from "./mutations.mjs";

/**
 * The mutation check of docs/scheduled-changes.md ("Can the tests fail?") stays true as the code changes: the table
 * lists exactly the mutations of test/slice11/mutations.mjs, two per behavior for twelve behaviors, and every line a
 * mutation changes is still in the code exactly once (otherwise the mutation would no longer apply, and the script
 * stops). Running the mutations themselves takes minutes: `node test/slice11/mutations.mjs`.
 */

interface Mutation {
  readonly id: string;
  readonly behavior: number;
  readonly file: string;
  readonly what: string;
  readonly find: string;
  readonly replace: string;
  readonly tests: readonly string[];
}

const ROOT = new URL("../../", import.meta.url).pathname;
const DOC = readFileSync(join(ROOT, "docs/scheduled-changes.md"), "utf8");
const main = MUTATIONS as readonly Mutation[];
const extra = EXTRA as readonly Mutation[];

function tableAfter(marker: string): string[][] {
  const start = DOC.indexOf(marker);
  expect(start, marker).toBeGreaterThan(0);
  const lines = DOC.slice(start).split("\n");
  const first = lines.findIndex((l) => l.startsWith("| Mutation |"));
  const rows: string[][] = [];
  for (const l of lines.slice(first + 2)) {
    if (!l.startsWith("|")) break;
    rows.push(l.slice(1, -1).split(" | ").map((c) => c.trim()));
  }
  return rows;
}

describe("the mutation table in docs/scheduled-changes.md", () => {
  it("has two mutations for each of twelve behaviors, numbered in the list above it", () => {
    expect(main).toHaveLength(24);
    for (let b = 1; b <= 12; b++) expect(main.filter((m) => m.behavior === b).map((m) => m.id)).toEqual([`${b}a`, `${b}b`]);
    const section = DOC.slice(DOC.indexOf("## Can the tests fail?"), DOC.indexOf("## Revisions"));
    expect([...section.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]))).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });

  it("lists exactly the mutations of the script, with their behavior, change and file", () => {
    const shown = (rows: string[][]) => rows.map((r) => [r[0], Number(r[1]), r[2]]);
    const expected = (ms: readonly Mutation[]) => ms.map((m) => [m.id, m.behavior, `${m.what} (\`${m.file}\`)`]);
    expect(shown(tableAfter("The behaviors, money first"))).toEqual(expected(main));
    expect(shown(tableAfter("Four more probes"))).toEqual(expected(extra));
  });

  it("says every main mutation turned a test red", () => {
    for (const r of tableAfter("The behaviors, money first")) expect(r[3], r[0]).toMatch(/^\d+ of \d+: /);
  });

  it("each mutation still applies: the line it changes is in the code exactly once, and its tests exist", () => {
    for (const m of [...main, ...extra]) {
      const source = readFileSync(join(ROOT, m.file), "utf8");
      expect(source.split(m.find).length - 1, `${m.id} in ${m.file}`).toBe(1);
      expect(m.replace, m.id).not.toBe(m.find);
      for (const t of m.tests) expect(() => readFileSync(join(ROOT, t)), `${m.id}: ${t}`).not.toThrow();
    }
  });
});
