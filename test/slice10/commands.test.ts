import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildRoutes } from "../../src/api/routes.js";
import { matchRoute } from "../../src/api/http.js";
import { specOf } from "../../src/api/openapi.js";
import { Billing } from "../../src/billing/engine.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";
import { cli } from "../slice9/kit.js";
import { ROOT, codeBlocks, markdownFiles, read, tempDir } from "./kit.js";

/**
 * Item 2: every shell command in the documentation, checked. The commands are the lines of ```bash blocks and the
 * "$ " lines of ```text transcripts, in every Markdown file. Each one is:
 * - a `billkeeper` command: run (in this process, on a copy of a small real database, with the ids in the document
 *   replaced by real ones of the same kind). It must not be refused as unknown or as bad usage, and every --option
 *   it uses must be in that command's help;
 * - `npm run <script>` (and `npm test`, `npm install`): the script exists in package.json;
 * - an HTTP request (`curl`, or the docs' `api` helper): its method and path are a route, its query parameters and
 *   top-level body fields are ones the route takes, and it sends the API key (except to /healthz);
 * - anything else: listed with the reason it is not run here.
 * Every BILLKEEPER_* variable a command sets or reads must be in docs/configuration.md.
 */

interface Command {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

/** Every command line in the documentation (continuation lines joined). */
function documentedCommands(): Command[] {
  const out: Command[] = [];
  for (const file of markdownFiles()) {
    for (const b of codeBlocks(file)) {
      const lines = b.content.split("\n");
      if (b.lang === "bash") {
        for (let i = 0; i < lines.length; i++) {
          let text = lines[i] as string;
          const first = i;
          while (text.endsWith("\\") && i + 1 < lines.length) text = text.slice(0, -1) + " " + (lines[++i] as string).trim();
          if (text.trim() === "" || text.trim().startsWith("#")) continue;
          out.push({ file, line: b.line + 1 + first, text: text.trim() });
        }
      } else if (b.lang === "text") {
        lines.forEach((l, i) => l.startsWith("$ ") && out.push({ file, line: b.line + 1 + i, text: l.slice(2).trim() }));
      }
    }
  }
  return out;
}

/**
 * A small shell-words reader: quotes, escapes, $(...) kept as one word, comments, and the operators that separate
 * simple commands (| || && ; &). Redirections are dropped with their target. Returns the simple commands.
 */
function simpleCommands(line: string): string[][] {
  const commands: string[][] = [[]];
  let word: string | null = null;
  // After a redirection (> file, 2>/dev/null) the next word is its target, not an argument.
  let redirect = false;
  const push = () => {
    if (word !== null) {
      if (redirect) redirect = false;
      else commands[commands.length - 1]!.push(word);
    }
    word = null;
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      word = (word ?? "") + line.slice(i + 1, end);
      i = end;
    } else if (ch === '"') {
      let j = i + 1;
      let s = "";
      for (; j < line.length && line[j] !== '"'; j++) {
        if (line[j] === "\\" && j + 1 < line.length) s += line[++j];
        else s += line[j];
      }
      word = (word ?? "") + s;
      i = j;
    } else if (ch === "$" && line[i + 1] === "(") {
      let depth = 0;
      let j = i;
      for (; j < line.length; j++) {
        if (line[j] === "(") depth++;
        if (line[j] === ")" && --depth === 0) break;
      }
      word = (word ?? "") + line.slice(i, j + 1);
      i = j;
    } else if (ch === "\\" && i + 1 < line.length) {
      word = (word ?? "") + line[++i];
    } else if (ch === "#" && word === null) {
      break;
    } else if (/\s/.test(ch)) {
      push();
    } else if ("|&;".includes(ch)) {
      push();
      if (line[i + 1] === ch) i++;
      commands.push([]);
    } else if (ch === ">" || (/[0-9]/.test(ch) && line[i + 1] === ">" && word === null)) {
      push();
      if (ch !== ">") i++;
      if (line[i + 1] === ">") i++;
      redirect = true;
    } else word = (word ?? "") + ch;
  }
  push();
  return commands.filter((c) => c.length > 0);
}

/** What is not run here, and why. A command whose first word is not here, nor checked above, fails the test. */
const NOT_RUN: Record<string, string> = {
  "billkeeper-0.1.0": "the 0.1.0 release, which is not built from this repository",
  rm: "changes the operator's files (the restore of a backup; test/slice9/backup-restore.test.ts restores one)",
  cp: "changes the operator's files (the restore of a backup; test/slice9/backup-restore.test.ts restores one)",
  node: "a one-off script from a runbook procedure; its real output is in the transcript (test/slice10/runbook.test.ts)",
  kill: "stops a process of the runbook's real run",
  sleep: "waits for a retry in the runbook's real run",
  echo: "a standard shell tool",
  grep: "a standard shell tool",
  for: "a shell loop that looks for processes (Linux /proc); run in the runbook's real run",
  do: "part of a shell loop (see for)",
  done: "part of a shell loop (see for)",
  true: "a standard shell tool",
  ps: "a standard shell tool",
  npx: "runs the test suite itself (docs/testing.md), which is what is running now",
  "api()": "defines the docs' api helper (a curl wrapper); each use of it is checked as an HTTP request",
};

/** The CLI's help text, per command: the --options each command takes. */
async function helpOptions(): Promise<Map<string, Set<string>>> {
  const r = await cli(["help"], {});
  const map = new Map<string, Set<string>>();
  let current: string | null = null;
  let jsonForAll = false;
  for (const l of r.out.split("\n")) {
    // A heading at the left margin starts a group ("Scheduled changes (...; --json for JSON)" covers its commands).
    if (/^\S/.test(l)) {
      current = null;
      jsonForAll = l.includes("--json for JSON");
      continue;
    }
    const m = /^ {2}([a-z][a-z-]*)\b/.exec(l);
    if (m) {
      current = m[1] as string;
      map.set(current, new Set(jsonForAll ? ["json"] : []));
    }
    if (current) for (const o of l.matchAll(/--([a-z][a-z-]*)/g)) map.get(current)!.add(o[1] as string);
  }
  return map;
}

const tmp = tempDir();
afterAll(() => tmp.remove());
let fixture = "";
const ids: Record<string, string> = {};
const configured = new Set([...read("docs/configuration.md").matchAll(/^\| `(BILLKEEPER_\w+)`/gm)].map((m) => m[1] as string));
const scripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts as Record<string, string>;
const routes = buildRoutes(new Billing(Store.open(), new FakeGateway()), { apiKey: "x".repeat(16) });
const SERVER_PATHS = ["GET /healthz", "GET /openapi.json"];

beforeAll(async () => {
  // A small real book: two plans, a customer, a subscription with a pending change, an invoice and a payment.
  fixture = tmp.path("fixture.db");
  // It started ten days ago, so its current period is under way.
  const b = new Billing(Store.open(fixture), new FakeGateway(), new ManualClock(Date.now() - 10 * 86_400_000));
  const team = b.createPlan({ name: "Team", currency: "EUR", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });
  const business = b.createPlan({ name: "Business", currency: "EUR", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 2500 } });
  const c = b.createCustomer({ email: "docs@example.com", name: "Docs" });
  const { subscription, invoice } = await b.createSubscription({ customerId: c.id, planId: team.id, quantity: 5 });
  const change = b.scheduleChange(subscription.id, { effectiveAt: Date.now() + 5 * 86_400_000, quantity: 6 });
  Object.assign(ids, {
    sub: subscription.id, sch: change.id, plan: business.id, cus: c.id, inv: invoice!.id,
    pay: b.store.listPaymentsForInvoice(invoice!.id)[0]!.id,
  });
  b.store.close();
});

/** Replace the document's ids and shell variables with real ones of the same kind. */
function realIds(word: string): string {
  return word
    .replace(/\$SUB\b|\bsub_[0-9a-z]{16}\b/g, ids["sub"]!)
    .replace(/\$CHANGE\b|\bsch_[0-9a-z]{16}\b/g, ids["sch"]!)
    .replace(/\$(TEAM|BUSINESS)\b|\bplan_[0-9a-z]{16}\b/g, ids["plan"]!)
    .replace(/\binv_[0-9a-z]{16}\b/g, ids["inv"]!)
    .replace(/\bpay_[0-9a-z]{16}\b/g, ids["pay"]!)
    .replace(/\bcus_[0-9a-z]{16}\b/g, ids["cus"]!);
}

type Outcome = { kind: "ran" | "refused" | "script" | "http" | "setting" | "not run"; note: string };

async function check(cmd: Command, words: string[], help: Map<string, Set<string>>): Promise<Outcome> {
  const where = `${cmd.file}:${cmd.line}: ${cmd.text}`;
  const env: Record<string, string> = {};
  while (words.length > 0 && /^[A-Z_][A-Z0-9_]*=/.test(words[0] as string)) {
    const [k, ...v] = (words.shift() as string).split("=");
    env[k as string] = v.join("=");
  }
  const [program, ...args] = words;
  if (program === undefined) return { kind: "setting", note: Object.keys(env).join(" ") };
  if (program === "export") return { kind: "setting", note: args.map((a) => a.split("=")[0]).join(" ") };
  if (program === "billkeeper") {
    const [command, ...rest] = args;
    expect(help.has(command as string), `${where}: billkeeper has no command ${command}`).toBe(true);
    for (const a of rest) if (a.startsWith("--")) expect(help.get(command as string)!.has(a.slice(2)), `${where}: ${command} has no option ${a}`).toBe(true);
    if (command === "serve") return { kind: "not run", note: "billkeeper serve: starts a server that runs until stopped; test/slice10/serve.test.ts starts it" };
    const db = tmp.path(`run-${cmd.file.replace(/\W/g, "_")}-${cmd.line}.db`);
    copyFileSync(fixture, db);
    let argv = rest.map(realIds);
    if (command === "backup") argv = [tmp.path(`backup-${cmd.line}-${Math.random().toString(36).slice(2)}.db`)];
    // The document's database and port are its own; the command runs on the copy.
    const { BILLKEEPER_DB: _db, ...keep } = env;
    const r = await cli([command as string, ...argv], { ...keep, BILLKEEPER_DB: db });
    const said = r.err + r.out;
    expect(said, `${where}: refused as bad usage`).not.toMatch(/unknown command|unknown option|usage:|needs a value|unexpected argument|is given more than once/);
    if (r.code === 0 || r.code === 2) return { kind: "ran", note: `exit ${r.code}` };
    // A rule of the book refused it (a date now in the past, an id with nothing to reverse): the command and its
    // options were understood, which is what this checks.
    expect(r.err, `${where}: failed without an error code: ${r.err}`).toMatch(/^error: [a-z_]+: |^\{"error"/);
    return { kind: "refused", note: `exit ${r.code}: ${r.err.split("\n")[0]}` };
  }
  if (program === "npm") {
    const [sub, name] = args;
    if (sub === "install") return { kind: "script", note: "npm install" };
    const script = sub === "run" ? name : sub;
    expect(Object.keys(scripts), `${where}: package.json has no script ${script}`).toContain(script);
    return { kind: "script", note: `npm run ${script}` };
  }
  if (program === "curl" || program === "api") {
    let method = "GET";
    let url: string | undefined;
    let body: string | undefined;
    let authorized = program === "api";
    if (program === "api") [method, url, body] = args as [string, string, string | undefined];
    else {
      for (let i = 0; i < args.length; i++) {
        const a = args[i] as string;
        if (a === "-X") method = args[++i] as string;
        else if (a === "-d" || a === "--data") body = args[++i];
        else if (a === "-H") authorized ||= /^authorization: Bearer /i.test(args[++i] as string);
        else if (a === "-o" || a === "-D") i++;
        else if (/localhost:|^\/(v1|metrics|healthz|openapi)/.test(a)) url = a;
      }
      if (body !== undefined && !args.includes("-X")) method = "POST";
    }
    expect(url, `${where}: no URL`).toBeDefined();
    const u = new URL(url!.replace(/^localhost:[^/]*/, "http://localhost").replace(/^\//, "http://localhost/"));
    if (SERVER_PATHS.includes(`${method} ${u.pathname}`)) return { kind: "http", note: `${method} ${u.pathname}` };
    expect(authorized, `${where}: sends no API key`).toBe(true);
    const route = routes.find((r) => matchRoute(r, method, u.pathname));
    expect(route, `${where}: no route ${method} ${u.pathname}`).toBeDefined();
    const spec = specOf(route!);
    for (const q of u.searchParams.keys()) expect(Object.keys(spec.query ?? {}), `${where}: ${route!.pattern} takes no query parameter ${q}`).toContain(q);
    if (body !== undefined) {
      const props = (spec.body as { properties?: Record<string, unknown> } | undefined)?.properties;
      expect(props, `${where}: ${route!.pattern} takes no body`).toBeDefined();
      for (const k of Object.keys(JSON.parse(body) as object)) expect(Object.keys(props!), `${where}: ${route!.pattern} takes no field ${k}`).toContain(k);
    }
    return { kind: "http", note: `${method} ${route!.pattern}` };
  }
  const reason = NOT_RUN[program];
  expect(reason, `${where}: a command this test does not know how to check (${program}); add it`).toBeDefined();
  return { kind: "not run", note: `${program}: ${reason}` };
}

describe("every shell command in the documentation", () => {
  it("is run, or checked against the code, or listed with the reason it is not run", async () => {
    const help = await helpOptions();
    const all = documentedCommands();
    const tally = new Map<string, number>();
    const skipped = new Map<string, string>();
    const refused: string[] = [];
    for (const cmd of all) {
      for (const v of cmd.text.matchAll(/\bBILLKEEPER_(?!TEST_)[A-Z_]+/g)) expect(configured, `${cmd.file}:${cmd.line}: ${v[0]} is not in docs/configuration.md`).toContain(v[0]);
      // A shell function definition (the docs' api helper): its uses are checked, not its body.
      const parts = /^\w+\(\)\s*\{/.test(cmd.text) ? [["api()"]] : simpleCommands(cmd.text);
      for (const words of parts) {
        const o = await check(cmd, [...words], help);
        tally.set(o.kind, (tally.get(o.kind) ?? 0) + 1);
        if (o.kind === "not run") skipped.set(o.note.split(":")[0] as string, o.note);
        if (o.kind === "refused") refused.push(`${cmd.file}:${cmd.line}: ${o.note}`);
      }
    }
    // The summary shows in the test output: how many of each, and what was not run and why.
    console.log(`${all.length} command lines: ${[...tally].map(([k, n]) => `${n} ${k}`).join(", ")}\nnot run:\n${[...skipped.values()].map((s) => `  ${s}`).join("\n")}\nrefused by a rule of the book:\n${refused.map((s) => `  ${s}`).join("\n")}`);
    expect(all.length).toBeGreaterThan(80);
    expect(tally.get("ran")).toBeGreaterThan(30);
    expect(tally.get("http")).toBeGreaterThan(15);
  }, 60_000);
});

describe("the checker itself", () => {
  it("catches an unknown command or option, a missing script, a route that does not exist, a wrong parameter", async () => {
    const help = await helpOptions();
    const bad = ["billkeeper verfiy", "billkeeper verify --quiet", "billkeeper forecast --month 3", "npm run nonexistent", "curl -H 'authorization: Bearer k' localhost:8080/v1/plan", "api DELETE /v1/plans", "api GET '/v1/events?typ=x'", `api POST /v1/customers '{"mail": "a@example.com"}'`, "curl localhost:8080/v1/plans", "frobnicate --all"];
    for (const text of bad) await expect(check({ file: "x.md", line: 1, text }, simpleCommands(text)[0]!, help), text).rejects.toThrow();
    expect((await check({ file: "x.md", line: 1, text: "billkeeper verify --strict" }, ["billkeeper", "verify", "--strict"], help)).kind).toBe("ran");
  });
});

describe("the shell-words reader", () => {
  it("splits pipelines and lists, keeps quoted text and $(...) whole, drops comments and redirections", () => {
    expect(simpleCommands(`billkeeper events --after 0 | grep -E 'a|b'`)).toEqual([["billkeeper", "events", "--after", "0"], ["grep", "-E", "a|b"]]);
    expect(simpleCommands(`billkeeper backup "/x/b-$(date +%F).db" && billkeeper verify   # nightly`)).toEqual([["billkeeper", "backup", "/x/b-$(date +%F).db"], ["billkeeper", "verify"]]);
    expect(simpleCommands(`echo 200 > endpoint-status`)).toEqual([["echo", "200"]]);
    expect(simpleCommands(`ls -l $p/fd 2>/dev/null | grep -q x`)).toEqual([["ls", "-l", "$p/fd"], ["grep", "-q", "x"]]);
    expect(simpleCommands(`curl -d '{"planId": "'$BUSINESS'"}'`)).toEqual([["curl", "-d", '{"planId": "$BUSINESS"}']]);
    expect(simpleCommands(`billkeeper serve &`)).toEqual([["billkeeper", "serve"]]);
  });
});
