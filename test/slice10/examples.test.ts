import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT } from "./kit.js";

/**
 * Item 3: the runnable examples print deterministic output, pinned here (test/slice10/expected/*.txt). The existing
 * demo is pinned too, so its output cannot change unnoticed. Each example runs as `npm run` would run it: its own Node
 * process, through tsx.
 */

const EXAMPLES: Array<[script: string, file: string]> = [
  ["demo", "demo.ts"],
  ["example:scheduled-changes", "scheduled-changes.ts"],
  ["example:forecast", "forecast.ts"],
  ["example:upgrade", "upgrade.ts"],
  ["example:webhooks", "webhook-receiver.ts"],
];

function run(file: string): { stdout: string; stderr: string; status: number | null } {
  const r = spawnSync(process.execPath, ["--import", "tsx", join("examples", file)], { cwd: ROOT, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
}

describe("runnable examples", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  for (const [script, file] of EXAMPLES) {
    it(`npm run ${script} prints exactly the pinned output`, () => {
      expect(pkg.scripts[script]).toBe(`tsx examples/${file}`);
      const r = run(file);
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(readFileSync(join(ROOT, "test/slice10/expected", file.replace(/\.ts$/, ".txt")), "utf8"));
    }, 20_000);
  }

  it("the upgrade example leaves the fixture it copies untouched", () => {
    const before = readFileSync(join(ROOT, "test/slice9/fixtures/original-0.1.0-plain.db"));
    run("upgrade.ts");
    expect(readFileSync(join(ROOT, "test/slice9/fixtures/original-0.1.0-plain.db")).equals(before)).toBe(true);
  }, 20_000);
});
