// Run each test file of a folder on its own (vitest started directly, as `node_modules/.bin/vitest run <file>`) and
// report its wall time, slowest first. Fails if any file takes 3 seconds or more. Usage: npm run test:timing [folder]
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const folder = process.argv[2] ?? "test/slice6";
const limitMs = 3000;
const files = readdirSync(folder).filter((f) => f.endsWith(".test.ts")).map((f) => join(folder, f));
const rows = [];
for (const file of files) {
  const start = process.hrtime.bigint();
  const r = spawnSync("node_modules/.bin/vitest", ["run", file], { encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  const ms = Number((process.hrtime.bigint() - start) / 1_000_000n);
  const tests = /Tests\s+(.*)/.exec(r.stdout)?.[1]?.trim() ?? "?";
  const duration = /Duration\s+([\d.]+m?s)/.exec(r.stdout)?.[1] ?? "?";
  rows.push({ file, ms, duration, tests, ok: r.status === 0 });
}
rows.sort((a, b) => b.ms - a.ms);
for (const r of rows) console.log(`${String(r.ms).padStart(5)} ms  (vitest ${r.duration.padStart(6)})  ${r.ok ? "pass" : "FAIL"}  ${r.file}  ${r.tests}`);
const slow = rows.filter((r) => r.ms >= limitMs);
const failed = rows.filter((r) => !r.ok);
console.log(`slowest: ${rows[0]?.file} at ${rows[0]?.ms} ms; limit ${limitMs} ms per file`);
if (slow.length || failed.length) {
  console.log(`${slow.length} file(s) over the limit, ${failed.length} failing`);
  process.exit(1);
}
