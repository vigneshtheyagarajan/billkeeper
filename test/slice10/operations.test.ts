import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { listen } from "../../src/api/server.js";
import { dispatchDue } from "../../src/billing/dispatcher.js";
import { Billing } from "../../src/billing/engine.js";
import { collectMetrics } from "../../src/billing/metrics.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import type { ChargeRequest, ChargeResult } from "../../src/gateway/gateway.js";
import { Store } from "../../src/storage/store.js";
import { ManualClock } from "../../src/util/clock.js";
import { jsonLogger } from "../../src/util/log.js";
import { cli } from "../slice9/kit.js";
import { ROOT, read, tempDir } from "./kit.js";

/**
 * Item 1: docs/operations.md. The metrics, log messages and settings it lists are exactly the ones in the code, every
 * section says what checks it, and the three behaviours it documents that were wrong before this release:
 * - `billkeeper run` exited 0 when it could not process a subscription, so cron never noticed;
 * - a failing webhook endpoint did not show in /metrics (only deliveries already due were counted);
 * - stopping the server during a billing run closed the database under the run, so a charge the gateway had made
 *   was left unrecorded;
 * - `billkeeper backup --help` (or any option typed by mistake) created a database file named after the option.
 */

const DOC = read("docs/operations.md");
const DAY = 86_400_000;
const KEY = "operations-test-key-0123456789";
const tmp = tempDir();
afterAll(() => tmp.remove());

function section(title: string): string {
  const start = DOC.indexOf(`\n## ${title}\n`);
  if (start < 0) throw new Error(`docs/operations.md has no section ${title}`);
  const end = DOC.indexOf("\n## ", start + 1);
  return DOC.slice(start, end < 0 ? undefined : end);
}

/** The rows of the first table in a piece of Markdown, as arrays of cells (header and separator dropped). */
function tableRows(md: string): string[][] {
  const lines = md.split("\n").filter((l) => l.startsWith("|"));
  return lines.slice(2).map((l) => l.slice(1, -1).split("|").map((c) => c.trim()));
}

const unquote = (cell: string): string => cell.replace(/^`|`$/g, "");

function sourceFiles(dir = join(ROOT, "src")): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? sourceFiles(p) : p.endsWith(".ts") ? [p] : [];
  });
}

/** A database in which every metric family is present: a delivery and a scheduled change exist. */
async function busyBook(path: string): Promise<Billing> {
  const b = new Billing(Store.open(path), new FakeGateway(), new ManualClock(Date.UTC(2025, 0, 31, 9)));
  b.store.putWebhook({ id: "whk_operations000001", url: "https://example.com/hook", secret: "whsec_operations_0123456789", events: ["*"], active: true, createdAt: b.clock.now() });
  const plan = b.createPlan({ name: "Team", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });
  const c = b.createCustomer({ email: "ops@example.com", name: "Ops" });
  const sub = (await b.createSubscription({ customerId: c.id, planId: plan.id, quantity: 2 })).subscription;
  b.scheduleChange(sub.id, { atPeriodEnd: true, quantity: 3 });
  return b;
}

describe("docs/operations.md lists what the code has", () => {
  it("the metrics table is exactly the metric families /metrics serves, with their types and labels", async () => {
    const b = await busyBook(tmp.path("metrics.db"));
    const text = collectMetrics(b.ctx);
    b.store.close();
    const served = [...text.matchAll(/^# TYPE (\S+) (\S+)$/gm)].map((m) => {
      const name = m[1] as string;
      const labels = new Set([...text.matchAll(new RegExp(`^${name}\\{([^}]*)\\}`, "gm"))].flatMap((l) => [...(l[1] as string).matchAll(/(\w+)="/g)].map((x) => x[1] as string)));
      return { name, type: m[2] as string, labels: [...labels].sort().join(",") };
    });
    const documented = tableRows(section("Metrics")).map((r) => ({ name: unquote(r[0] as string), type: r[1] as string, labels: (r[2] as string).split(",").map((x) => unquote(x.trim())).filter(Boolean).sort().join(",") }));
    expect(documented.map((d) => d.name).sort()).toEqual(served.map((s) => s.name).sort());
    expect([...documented].sort((x, y) => x.name.localeCompare(y.name))).toEqual([...served].sort((x, y) => x.name.localeCompare(y.name)));
  });

  it("the log table is exactly the messages the code logs, with their levels and fields", () => {
    const calls: Array<{ level: string; msg: string; fields: string }> = [];
    for (const file of sourceFiles()) {
      const src = readFileSync(file, "utf8");
      for (const m of src.matchAll(/\b(?:log|logger)\.(debug|info|warn|error)\(\s*"([^"]+)"\s*,?/g)) {
        // The fields object: from the "{" after the message to its matching "}".
        let i = src.indexOf("{", (m.index as number) + m[0].length - 1);
        const close = src.indexOf(")", (m.index as number) + m[0].length - 1);
        let fields: string[] = [];
        if (i >= 0 && i < close) {
          let depth = 0;
          const start = i;
          for (; i < src.length; i++) {
            if (src[i] === "{") depth++;
            if (src[i] === "}" && --depth === 0) break;
          }
          const body = src.slice(start + 1, i);
          fields = [...body.matchAll(/(?:^|[{,])\s*(\w+)\s*:/g)].map((f) => f[1] as string);
        }
        calls.push({ level: m[1] as string, msg: m[2] as string, fields: fields.join(",") });
      }
    }
    const documented = tableRows(section("Logs")).map((r) => ({
      level: r[0] as string,
      msg: unquote(r[1] as string),
      fields: [...(r[2] as string).matchAll(/`(\w+)`\s*(?:\([^)]*\))?/g)].map((f) => f[1] as string).filter((f) => !["renewal", "mid_period"].includes(f)).join(","),
    }));
    const byMsg = (x: { msg: string }, y: { msg: string }) => x.msg.localeCompare(y.msg);
    expect(calls.length).toBeGreaterThanOrEqual(5);
    expect([...documented].sort(byMsg)).toEqual([...calls].sort(byMsg));
  });

  it("the settings table lists every setting of configuration.md", () => {
    const vars = (md: string) => tableRows(md).map((r) => unquote(r[0] as string)).sort();
    const all = vars(read("docs/configuration.md"));
    expect(all).toHaveLength(11);
    expect(vars(section("Settings"))).toEqual(all);
  });

  it("every section says what checks it, and every test it names exists", () => {
    const sections = DOC.split("\n## ").slice(1);
    expect(sections.length).toBeGreaterThanOrEqual(9);
    for (const s of sections) {
      const title = s.split("\n")[0];
      const checked = /\*\*Checked by:\*\*([\s\S]*)$/.exec(s);
      expect(checked, `section "${title}" has no Checked by`).not.toBeNull();
      const cited = [...(checked![1] as string).matchAll(/\]\(\.\.\/(test\/[^)]+)\)/g)].map((m) => m[1] as string);
      for (const f of cited) {
        expect(statSync(join(ROOT, f)).isFile(), f).toBe(true);
        expect(f).toMatch(/\.test\.ts$/);
      }
    }
  });
});

describe("billkeeper run tells cron when something could not be processed", () => {
  async function stuckBook(path: string, damage: boolean) {
    // A subscription that started 40 days ago: its renewal is due now.
    const b = new Billing(Store.open(path), new FakeGateway(), new ManualClock(Date.now() - 40 * DAY));
    const plan = b.createPlan({ name: "Legacy", currency: "EUR", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 4900 } });
    const c = b.createCustomer({ email: "cai@example.com", name: "Cai" });
    const sub = (await b.createSubscription({ customerId: c.id, planId: plan.id })).subscription;
    b.store.close();
    if (damage) {
      const raw = new DatabaseSync(path);
      raw.prepare("DELETE FROM plans WHERE id = ?").run(plan.id);
      raw.close();
    }
    return { sub, plan };
  }

  it("exits 2 and names the subscription on stderr (it used to exit 0)", async () => {
    const db = tmp.path("run-stuck.db");
    const { sub, plan } = await stuckBook(db, true);
    const r = await cli(["run"], { BILLKEEPER_DB: db });
    expect(r.out).toMatch(/^processed 0 subscriptions, issued 0 invoices, 0 collection attempts\nwebhooks: /);
    expect(r.err).toBe(`error on ${sub.id}: plan ${plan.id} does not exist\n`);
    expect(r.code).toBe(2);
  });

  it("exits 0 when everything due was processed", async () => {
    const db = tmp.path("run-clean.db");
    await stuckBook(db, false);
    const r = await cli(["run"], { BILLKEEPER_DB: db });
    expect(r.out).toMatch(/^processed 1 subscriptions, issued 1 invoices, 1 collection attempts\n/);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
  });
});

describe("billkeeper backup", () => {
  it("takes an option typed by mistake as a mistake, not as the name of a file to create (it used to create it)", async () => {
    const db = tmp.path("backup-src.db");
    Store.open(db).close();
    const cwd = process.cwd();
    process.chdir(tmp.dir);
    try {
      for (const args of [["backup", "--help"], ["backup", "-o"], ["backup", "a.db", "b.db"]]) {
        const r = await cli(args, { BILLKEEPER_DB: db });
        expect(r.err, args.join(" ")).toBe("error: usage: billkeeper backup <file>\n");
        expect(r.code).toBe(1);
      }
      expect(readdirSync(tmp.dir).filter((f) => f.startsWith("-") || f === "a.db")).toEqual([]);
      expect((await cli(["backup", "copy.db"], { BILLKEEPER_DB: db })).out).toBe("wrote copy.db\n");
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("a failing webhook endpoint shows in /metrics", () => {
  const gauge = (text: string, name: string): number | undefined => {
    const m = new RegExp(`^${name} (\\d+)$`, "m").exec(text);
    return m ? Number(m[1]) : undefined;
  };

  it("as deliveries retrying, then as deliveries dead (before, only the few already due were counted)", async () => {
    const clock = new ManualClock(Date.UTC(2025, 0, 31, 9));
    const b = new Billing(Store.open(tmp.path("hooks.db")), new FakeGateway(), clock);
    // No delivery yet: the two gauges are not shown (so the recorded /metrics answer of such a database is unchanged).
    expect(gauge(collectMetrics(b.ctx), "billkeeper_webhook_deliveries_retrying")).toBeUndefined();
    b.store.putWebhook({ id: "whk_failing000000001", url: "https://example.com/hook", secret: "whsec_failing_0123456789", events: ["*"], active: true, createdAt: clock.now() });
    for (let i = 0; i < 3; i++) b.createCustomer({ email: `c${i}@example.com`, name: `C${i}` });
    const failing = async () => ({ status: 500 });
    const first = await dispatchDue(b.ctx, { fetcher: failing });
    expect(first.retrying).toBe(3);
    let text = collectMetrics(b.ctx);
    expect(gauge(text, "billkeeper_webhook_deliveries_due")).toBe(0);
    expect(gauge(text, "billkeeper_webhook_deliveries_retrying")).toBe(3);
    expect(gauge(text, "billkeeper_webhook_deliveries_dead")).toBe(0);
    for (let i = 0; i < 50 && b.store.dueDeliveries(Number.MAX_SAFE_INTEGER, 10).length > 0; i++) {
      clock.advance(7 * DAY);
      await dispatchDue(b.ctx, { fetcher: failing });
    }
    text = collectMetrics(b.ctx);
    expect(gauge(text, "billkeeper_webhook_deliveries_retrying")).toBe(0);
    expect(gauge(text, "billkeeper_webhook_deliveries_dead")).toBe(3);
    b.store.close();
  });
});

describe("stopping the server", () => {
  it("waits for the billing run in progress, so a charge the gateway made is recorded (it used to be cut off)", async () => {
    let release!: () => void;
    let started!: () => void;
    const charging = new Promise<void>((r) => (started = r));
    const gate = new Promise<void>((r) => (release = r));
    class SlowGateway extends FakeGateway {
      override async charge(req: ChargeRequest): Promise<ChargeResult> {
        started();
        await gate;
        return super.charge(req);
      }
    }
    const clock = new ManualClock(Date.UTC(2025, 0, 31, 9));
    const lines: string[] = [];
    const b = new Billing(Store.open(tmp.path("stop.db")), new FakeGateway(), clock, { logger: jsonLogger((l) => lines.push(l)) });
    const plan = b.createPlan({ name: "Team", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 1000 } });
    const c = b.createCustomer({ email: "stop@example.com", name: "Stop" });
    const sub = (await b.createSubscription({ customerId: c.id, planId: plan.id })).subscription;
    b.store.close();
    const billing = new Billing(Store.open(tmp.path("stop.db")), new SlowGateway(), clock, { logger: jsonLogger((l) => lines.push(l)) });
    clock.set(sub.currentPeriodEnd);
    const port = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    const running = listen(billing, { apiKey: KEY, port, tickMs: 50 });
    await running.ready;
    await charging; // the renewal invoice is being charged now
    let stopped = false;
    const stopping = running.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 200));
    expect(stopped).toBe(false); // still waiting for the charge
    release();
    await stopping;
    // Everything the run did is in the database before the caller closes it.
    const renewal = billing.store.listInvoicesForSubscription(sub.id).find((i) => i.periodStart === sub.currentPeriodEnd);
    expect(renewal?.status).toBe("paid");
    billing.store.close();
    expect(lines.filter((l) => l.includes('"level":"error"'))).toEqual([]);
  });
});
