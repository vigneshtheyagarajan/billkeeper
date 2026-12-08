import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildRoutes } from "../../src/api/routes.js";
import { Billing } from "../../src/billing/engine.js";
import { ADVICE } from "../../src/billing/integrity-advice.js";
import { collectMetrics } from "../../src/billing/metrics.js";
import { CHANGE_COMMANDS } from "../../src/cli/changes.js";
import { loadConfig } from "../../src/config.js";
import { EVENT_TYPES } from "../../src/core/events.js";
import { CURRENCY_EXPONENTS } from "../../src/core/money.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";
import { cli } from "../slice9/kit.js";
import { ROOT, read } from "./kit.js";

/**
 * Item 10: the numbers the README, the changelog and the docs state (routes, commands, event types, checks,
 * currencies, settings, metric families) are counted in the code here. The README's layout table lists every folder
 * under src/ and at the top of the repository, and nothing that does not exist.
 */

const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const num = (w: string): number => (/^\d+$/.test(w) ? Number(w) : WORDS.indexOf(w.toLowerCase()));

const actual: Record<string, number> = {};

beforeAll(async () => {
  const routes = buildRoutes(new Billing(Store.open(), new FakeGateway()), { apiKey: "x".repeat(16) });
  const help = (await cli(["help"], {})).out;
  const commands = [...help.matchAll(/^ {2}([a-z][a-z-]*)\b/gm)].map((m) => m[1] as string);
  // Every metric family shows once the database has a delivery and a scheduled change.
  const b = new Billing(Store.open(), new FakeGateway(), new ManualClock(Date.UTC(2025, 0, 31, 9)));
  b.store.putWebhook({ id: "whk_counts0000000001", url: "https://example.com/hook", secret: "whsec_counts_0123456789", events: ["*"], active: true, createdAt: b.clock.now() });
  const plan = b.createPlan({ name: "Team", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });
  const c = b.createCustomer({ email: "counts@example.com", name: "Counts" });
  const sub = (await b.createSubscription({ customerId: c.id, planId: plan.id })).subscription;
  b.scheduleChange(sub.id, { atPeriodEnd: true, quantity: 2 });
  const checks = Object.keys(ADVICE);
  Object.assign(actual, {
    currencies: Object.keys(CURRENCY_EXPONENTS).length,
    routes: routes.length,
    "scheduled-change routes": routes.filter((r) => r.pattern.includes("/scheduled-changes")).length,
    commands: commands.length,
    "scheduled-change commands": CHANGE_COMMANDS.length,
    "event types": EVENT_TYPES.length,
    "scheduled-change event kinds": EVENT_TYPES.filter((t) => /scheduled_change|change_scheduled/.test(t)).length,
    checks: checks.length,
    "checks about scheduled changes": checks.filter((k) => k.includes("change")).length,
    "scheduled-change-* checks": checks.filter((k) => k.startsWith("scheduled-change-")).length,
    settings: Object.keys(loadConfig({})).length,
    "metric families": [...collectMetrics(b.ctx).matchAll(/^# TYPE /gm)].length,
  });
  b.store.close();
  // The help lists commands the command line accepts. A bad setting stops each one before it does anything, so this
  // runs none of them; an unknown command is refused before the settings are read.
  for (const cmd of commands) expect((await cli([cmd], { BILLKEEPER_PORT: "not-a-port" })).err, cmd).toMatch(/^error: validation_failed: BILLKEEPER_PORT/);
  expect((await cli(["frobnicate"], { BILLKEEPER_PORT: "not-a-port" })).err).toMatch(/^unknown command: frobnicate/);
});

/** Which count a phrase claims: from the noun and the words around it ("7 new X checks", "9 checks about Y"). */
function claimOf(qualifier: string, noun: string, after = ""): string | null {
  const q = `${qualifier} ${after}`.toLowerCase();
  const n = noun.toLowerCase();
  if (n === "currencies") return "currencies";
  if (n === "routes") return q.includes("scheduled-change") ? "scheduled-change routes" : "routes";
  if (n === "commands") return q.includes("scheduled-change") ? "scheduled-change commands" : "commands";
  if (n === "event types") return "event types";
  if (n === "kinds") return q.includes("scheduled-change") ? "scheduled-change event kinds" : null;
  if (n === "checks") return q.includes("scheduled-change-*") ? "scheduled-change-* checks" : /schedul/.test(q) ? "checks about scheduled changes" : "checks";
  if (n === "settings" || n === "environment variables") return "settings";
  if (n === "metric families") return "metric families";
  return null;
}

const COUNT = new RegExp(`\\b(\\d+|${WORDS.join("|")})\\s+((?:[\`*\\w-]+\\s+){0,3}?)(routes|commands|event types|kinds|checks|currencies|settings|environment variables|metric families)\\b((?:\\s+(?:for|about|on)\\s+[\\w-]+(?:\\s+[\\w-]+)?)?)`, "gi");

function claims(file: string): Array<{ text: string; claim: string; n: number }> {
  const text = read(file).replace(/\n\s*/g, " ");
  const out: Array<{ text: string; claim: string; n: number }> = [];
  for (const m of text.matchAll(COUNT)) {
    const claim = claimOf(m[2] as string, m[3] as string, m[4] as string);
    // Currencies are counted only where the supported ones are meant (a walk-through's "two currencies" is not).
    if (claim === null || (claim === "currencies" && !["README.md", "CHANGELOG.md", "docs/architecture.md"].includes(file))) continue;
    out.push({ text: m[0], claim, n: num(m[1] as string) });
  }
  return out;
}

describe("the numbers the documents state", () => {
  it("the README's table: every number is the one in the code", () => {
    const readme = read("README.md");
    const table = readme.slice(readme.indexOf("### In numbers"), readme.indexOf("\n## ", readme.indexOf("### In numbers")));
    const rows = [...table.matchAll(/^\| ([^|]+) \| (\d+) \|$/gm)].map((m) => ({ label: m[1] as string, n: Number(m[2]) }));
    const labelToClaim: Record<string, string> = {
      Currencies: "currencies",
      "HTTP API routes": "routes",
      "Scheduled-change routes": "scheduled-change routes",
      "Command-line commands": "commands",
      "Scheduled-change commands": "scheduled-change commands",
      "Event types": "event types",
      "Integrity checks": "checks",
      "Integrity checks about scheduled changes": "checks about scheduled changes",
      "Settings (environment variables)": "settings",
      "Metric families": "metric families",
    };
    expect(rows.map((r) => r.label)).toEqual(Object.keys(labelToClaim));
    for (const r of rows) expect(r.n, r.label).toBe(actual[labelToClaim[r.label]!]);
  });

  it("every count in the README, the changelog and the docs is the one in the code", () => {
    const files = ["README.md", "CHANGELOG.md", ...readdirSync(join(ROOT, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`)];
    const found = files.flatMap((f) => claims(f).map((c) => ({ ...c, file: f })));
    for (const c of found) expect(c.n, `${c.file}: "${c.text}" (${c.claim} is ${actual[c.claim]})`).toBe(actual[c.claim]);
    // The ones this release states must be among them (so a rewording cannot make the check vacuous).
    const seen = new Set(found.map((c) => `${c.file} ${c.claim}`));
    for (const must of ["README.md currencies", "docs/architecture.md routes", "docs/architecture.md commands", "CHANGELOG.md scheduled-change-* checks", "docs/scheduled-changes.md scheduled-change routes", "docs/scheduled-changes.md scheduled-change commands", "docs/events.md scheduled-change event kinds"]) {
      expect(seen, must).toContain(must);
    }
  });

  it("the phrase reader tells the counts apart", () => {
    const c = (s: string) => [...s.matchAll(COUNT)].map((m) => [claimOf(m[2] as string, m[3] as string, m[4] as string), num(m[1] as string)]);
    expect(c("69 HTTP API routes and 21 command-line commands")).toEqual([["routes", 69], ["commands", 21]]);
    expect(c("The four scheduled-change routes; the five scheduled-change CLI commands")).toEqual([["scheduled-change routes", 4], ["scheduled-change commands", 5]]);
    expect(c("Seven `scheduled-change-*` checks, 9 checks about schedules")).toEqual([["scheduled-change-* checks", 7], ["checks about scheduled changes", 9]]);
    expect(c("Two kinds of plain lines")).toEqual([[null, 2]]);
  });
});

describe("the README's layout table", () => {
  const readme = read("README.md");
  const layout = readme.slice(readme.indexOf("## Layout"), readme.indexOf("\n## ", readme.indexOf("## Layout") + 1));
  const listed = [...layout.matchAll(/^\| `([^`]+)` \|/gm)].map((m) => m[1] as string);

  it("lists every folder under src/ and every top-level folder of the repository", () => {
    const src = readdirSync(join(ROOT, "src")).filter((f) => statSync(join(ROOT, "src", f)).isDirectory()).map((f) => `src/${f}`);
    const top = readdirSync(ROOT).filter((f) => !f.startsWith(".") && !["node_modules", "dist", "src"].includes(f) && statSync(join(ROOT, f)).isDirectory());
    expect([...listed].sort()).toEqual([...src, ...top].sort());
  });

  it("lists nothing that does not exist", () => {
    for (const p of listed) expect(existsSync(join(ROOT, p)), p).toBe(true);
  });
});
