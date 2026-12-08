/**
 * Slice 8, item 8 (first half): the demo (examples/demo.ts) run as `npm run demo` runs it, in its own process.
 * Two runs print exactly the same thing, in the suite's time zone and in another one, and that output is the one
 * pinned in test/s8/demo.expected.txt (captured from the unchanged baseline, so the demo's output must not change).
 * The second half (demo-db.s8.test.ts) checks every number the demo prints against the database it wrote.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const EXPECTED = readFileSync(new URL("./demo.expected.txt", import.meta.url), "utf8");

function runDemo(tz?: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--disable-warning=ExperimentalWarning", "examples/demo.ts"], { cwd: ROOT, env: { ...process.env, ...(tz ? { TZ: tz } : {}) } });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
    child.on("exit", (code) => resolve({ code, out, err }));
  });
}

describe("the demo", () => {
  it("prints exactly the same output twice, and that output is the pinned one", async () => {
    const [a, b] = await Promise.all([runDemo(), runDemo()]);
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    expect(a.err).toBe("");
    expect(b.out).toBe(a.out);
    expect(a.out).toBe(EXPECTED);
    expect(a.out.trimEnd().endsWith("\nOK")).toBe(true);
  }, 60_000);

  it("prints the same output in other time zones (all dates are UTC)", async () => {
    for (const tz of ["America/St_Johns", "Asia/Kathmandu", "UTC"]) {
      const r = await runDemo(tz);
      expect(r.out, tz).toBe(EXPECTED);
    }
  }, 60_000);
});
