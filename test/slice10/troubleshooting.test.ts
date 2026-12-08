import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ADVICE } from "../../src/billing/integrity-advice.js";
import { classifyFailure } from "../../src/core/dunning.js";
import * as errors from "../../src/util/errors.js";
import { ROOT, filesUnder, read } from "./kit.js";

/**
 * Item 8: docs/troubleshooting.md against the source. The error codes, the payment failure codes and the integrity
 * checks listed there must be exactly the ones the code has, with the same HTTP status, kind and advice.
 */

const doc = read("docs/troubleshooting.md");
const source = (dir: string) => filesUnder(dir).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(join(ROOT, f), "utf8"));

/** The rows of the Markdown table that follows a heading. */
function table(heading: string): string[][] {
  const start = doc.indexOf(`\n${heading}\n`);
  expect(start, heading).toBeGreaterThan(0);
  const rows: string[][] = [];
  let inTable = false;
  for (const l of doc.slice(start + heading.length + 2).split("\n")) {
    if (l.startsWith("|")) {
      inTable = true;
      const cells = l.slice(1, -1).split(" | ").map((c) => c.trim());
      if (!/^-+$/.test(cells[0] ?? "") && cells[0] !== "Code" && cells[0] !== "Check" && !cells[0]!.startsWith("Message")) rows.push(cells);
    } else if (inTable) break;
  }
  return rows;
}
const code = (cell: string) => cell.replace(/`/g, "");

describe("troubleshooting.md lists exactly the codes and checks the code has", () => {
  it("every error code in src/ is in the guide with its HTTP status, and every code in the guide exists", () => {
    const fromSource = new Map<string, string>();
    // BillingError subclasses: super(message, "code", status).
    for (const [, c, status] of readFileSync(join(ROOT, "src/util/errors.ts"), "utf8").matchAll(/"([a-z_]+)",\s*(\d{3})/g)) fromSource.set(c as string, status as string);
    // Errors written directly by the server and the command line: { code: "..." }.
    for (const text of [...source("src/api"), ...source("src/cli")]) for (const [, c] of text.matchAll(/code: "([a-z_]+)"/g)) if (!fromSource.has(c as string)) fromSource.set(c as string, "");
    const documented = new Map(table("## Error codes").map((r) => [code(r[0] as string), r[1] as string]));
    expect([...documented.keys()].sort()).toEqual([...fromSource.keys()].sort());
    for (const [c, status] of fromSource) if (status) expect(documented.get(c), c).toBe(status);
    // The classes really carry those codes and statuses.
    const samples: Array<[errors.BillingError, string, number]> = [
      [new errors.ValidationError("x"), "validation_failed", 400], [new errors.NotFoundError("plan", "p"), "not_found", 404],
      [new errors.ConflictError("x"), "conflict", 409], [new errors.StateError("x"), "invalid_state", 409], [new errors.AuthError(), "unauthorized", 401],
      [new errors.GatewayError("x"), "gateway_error", 502], [new errors.BusyError(), "busy", 503], [new errors.SchemaTooNewError(5, 4), "schema_too_new", 500],
      [new errors.MigrationError(4, "n", 3, new Error("x")), "migration_failed", 500],
    ];
    for (const [e, c, s] of samples) expect([e.code, e.status]).toEqual([c, s]);
  });

  it("every message quoted in 'Messages you are likely to meet' is one the code really produces", () => {
    const all = [...source("src")].join("\n");
    for (const row of table("### Messages you are likely to meet")) {
      // <placeholders> stand for the variable parts; every fixed part must be in the source.
      for (const part of code(row[0] as string).split(/<[^>]*>/).map((x) => x.trim()).filter((x) => x.length > 3)) expect(all.includes(part), part).toBe(true);
    }
  });

  it("the payment failure codes are the gateway codes the code knows, classified the same way", () => {
    const dunning = readFileSync(join(ROOT, "src/core/dunning.ts"), "utf8");
    const hard = [...(/HARD_CODES = new Set\(\[([^\]]*)\]\)/.exec(dunning)?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((m) => m[1] as string);
    const fake = readFileSync(join(ROOT, "src/gateway/fake.ts"), "utf8");
    const fakeCodes = [...fake.matchAll(/code(?::| =) "([a-z_]+)"/g)].map((m) => m[1] as string);
    const rows = table("## Payment failure codes");
    expect(rows.map((r) => code(r[0] as string)).sort()).toEqual([...new Set([...hard, ...fakeCodes])].sort());
    for (const r of rows) {
      const c = code(r[0] as string);
      if (r[1] === "hard" || r[1] === "soft") expect(classifyFailure(c), c).toBe(r[1]);
    }
    expect(hard.length).toBe(6);
  });

  it("every integrity check is in the guide with its severity, meaning and advice, and nothing else is", () => {
    const integrity = readFileSync(join(ROOT, "src/billing/integrity.ts"), "utf8");
    const raised = new Set([...integrity.matchAll(/bad\("([a-z-]+)"/g)].map((m) => m[1] as string));
    const rows = table("## Integrity checks");
    expect(rows.map((r) => code(r[0] as string)).sort()).toEqual([...raised].sort());
    expect([...raised].sort()).toEqual(Object.keys(ADVICE).sort());
    for (const r of rows) {
      const a = ADVICE[code(r[0] as string)]!;
      expect([r[1], r[2], r[3]]).toEqual([a.severity, a.meaning, `${a.action}${a.repair ? " (automatic repair available)" : ""}`]);
    }
  });
});
