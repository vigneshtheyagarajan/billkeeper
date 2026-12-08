import { Ajv } from "ajv";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpenApi } from "../../src/api/openapi.js";
import { buildRoutes } from "../../src/api/routes.js";
import { Billing } from "../../src/billing/engine.js";
import { main } from "../../src/cli/index.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { SystemClock } from "../../src/util/clock.js";

/** The scheduled-change commands, run in-process against a real database file, as `billkeeper <command>` would. */

let dir = "";
let db = "";
let ids: { subscription: string; pro: string; other: string };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "billkeeper-cli-"));
  db = join(dir, "cli.db");
  const b = new Billing(Store.open(db), new FakeGateway(), new SystemClock());
  const seats = b.createPlan({ name: "Seats", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
  const pro = b.createPlan({ name: "Pro", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } });
  const c = b.createCustomer({ email: "cli@example.com", name: "Cli" });
  const d = b.createCustomer({ email: "other@example.com", name: "Other" });
  const { subscription } = await b.createSubscription({ customerId: c.id, planId: seats.id, quantity: 2 });
  const other = await b.createSubscription({ customerId: d.id, planId: seats.id });
  ids = { subscription: subscription.id, pro: pro.id, other: other.subscription.id };
  b.store.close();
  process.env["BILLKEEPER_DB"] = db;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env["BILLKEEPER_DB"];
  rmSync(dir, { recursive: true, force: true });
});

/** Run `billkeeper ...args`; returns the exit code and what went to stdout and stderr. */
async function cli(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const o = vi.spyOn(process.stdout, "write").mockImplementation((s) => void out.push(String(s)) as unknown as boolean);
  const e = vi.spyOn(process.stderr, "write").mockImplementation((s) => void err.push(String(s)) as unknown as boolean);
  try {
    const code = await main(args);
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    o.mockRestore();
    e.mockRestore();
  }
}

/** The same schema the API publishes, so --json output is checked against the API contract. */
function schema(name: string) {
  const doc = buildOpenApi(buildRoutes(new Billing(Store.open(), new FakeGateway()), { apiKey: "x".repeat(16) }));
  return new Ajv({ strict: false }).compile({ $ref: `#/components/schemas/${name}`, components: doc.components });
}

describe("billkeeper schedule / changes / change / unschedule / upcoming", () => {
  it("schedules a change and says where it lands; --json prints the API's object", async () => {
    const text = await cli("schedule", ids.subscription, "--at-period-end", "--plan", ids.pro, "--quantity", "3");
    expect(text.code).toBe(0);
    expect(text.out).toMatch(new RegExp(`^scheduled sch_[0-9a-z]{16} for \\S+Z \\(on the renewal: nothing is prorated\\): plan -> ${ids.pro}, quantity -> 3\\n$`));
    const json = await cli("schedule", ids.subscription, "--at", "+2h", "--quantity", "5", "--json");
    expect(json.code).toBe(0);
    const view = JSON.parse(json.out);
    expect(schema("ScheduledChange")(view)).toBe(true);
    expect(view).toMatchObject({ action: { type: "update", quantity: 5 }, landsOnRenewal: false, kinds: ["quantity"] });
    expect(Math.abs(view.effectiveAt - (Date.now() + 2 * 3_600_000))).toBeLessThan(60_000);
  });

  it("lists with filters and a cursor, reads one and cancels it", async () => {
    for (const at of ["+1d", "+2d", "+3d"]) await cli("schedule", ids.subscription, "--at", at, "--quantity", "3");
    const list = await cli("changes", ids.subscription);
    expect(list.code).toBe(0);
    expect(list.out.split("\n")[0]).toMatch(/^change\s+effective\s+status\s+what\s+note$/);
    expect(list.out.match(/sch_[0-9a-z]{16}/g)).toHaveLength(3);
    const page = await cli("changes", ids.subscription, "--limit", "2");
    const cursor = /more: --after (\S+)/.exec(page.out)![1]!;
    const rest = JSON.parse((await cli("changes", ids.subscription, "--after", cursor, "--json")).out);
    expect(rest.items).toHaveLength(1);
    expect(rest.next).toBeNull();
    const first = JSON.parse((await cli("changes", ids.subscription, "--json")).out).items[0];
    const shown = await cli("change", ids.subscription, first.id);
    expect(shown.code).toBe(0);
    expect(shown.out).toMatch(/status\s+pending/);
    expect(shown.out).toMatch(/lands on the renewal\s+no/);
    const canceled = await cli("unschedule", ids.subscription, first.id);
    expect(canceled).toMatchObject({ code: 0, out: expect.stringMatching(new RegExp(`^canceled ${first.id} \\(it was for `)) });
    expect(JSON.parse((await cli("changes", ids.subscription, "--status", "canceled", "--json")).out).items.map((c: any) => c.id)).toEqual([first.id]);
    expect((await cli("changes", ids.subscription, "--status", "applied")).out).toBe("no scheduled changes\n");
  });

  it("shows a pending change in the upcoming invoice", async () => {
    const before = await cli("upcoming", ids.subscription);
    expect(before.code).toBe(0);
    expect(before.out).toContain("Seats x 2");
    await cli("schedule", ids.subscription, "--at-period-end", "--plan", ids.pro, "--quantity", "3");
    const after = await cli("upcoming", ids.subscription);
    expect(after.out).toMatch(/^upcoming invoice \(a preview; nothing is stored\)/);
    expect(after.out).toContain("Pro x 3");
    const json = JSON.parse((await cli("upcoming", ids.subscription, "--json")).out);
    expect(schema("Invoice")(json)).toBe(true);
    expect(json).toMatchObject({ id: "preview", number: null, total: 4500 });
  });

  it("exit codes: 1 bad usage or input, 3 not found, 4 refused; errors go to stderr, as JSON with --json", async () => {
    expect(await cli("schedule")).toMatchObject({ code: 1, out: "", err: expect.stringContaining("usage: billkeeper schedule <subscription>") });
    expect(await cli("schedule", ids.subscription, "--at-period-end", "--seats", "3")).toMatchObject({ code: 1, err: expect.stringContaining("unknown option --seats") });
    expect(await cli("schedule", ids.subscription, "--at-period-end", "--quantity")).toMatchObject({ code: 1, err: expect.stringContaining("--quantity needs a value") });
    expect(await cli("schedule", ids.subscription, "--at-period-end", "--quantity", "0")).toMatchObject({ code: 1, err: "error: validation_failed: quantity must be between 1 and 1000000\n" });
    expect(await cli("schedule", ids.subscription, "--at", "2025-02-30T09:00:00Z", "--quantity", "3")).toMatchObject({ code: 1, err: expect.stringContaining("not a real date") });
    expect(await cli("schedule", "sub_missing", "--at-period-end", "--quantity", "3")).toMatchObject({ code: 3, err: "error: not_found: subscription sub_missing does not exist\n" });
    const made = JSON.parse((await cli("schedule", ids.subscription, "--at-period-end", "--quantity", "3", "--json")).out);
    expect(await cli("schedule", ids.subscription, "--at-period-end", "--quantity", "4")).toMatchObject({ code: 4, err: expect.stringContaining("error: conflict: another change is already scheduled") });
    expect(await cli("change", ids.other, made.id)).toMatchObject({ code: 3, err: `error: not_found: scheduled change ${made.id} does not exist\n` });
    await cli("unschedule", ids.subscription, made.id);
    const again = await cli("unschedule", ids.subscription, made.id, "--json");
    expect(again.code).toBe(4);
    expect(again.out).toBe("");
    expect(JSON.parse(again.err)).toEqual({ error: { code: "invalid_state", message: "the scheduled change is already canceled", details: { id: made.id } } });
    expect(JSON.parse((await cli("changes", ids.subscription, "--kind", "price", "--json")).err).error.code).toBe("validation_failed");
  });

  it("leaves the exit codes of the existing commands as they were", async () => {
    expect((await cli("verify")).code).toBe(0);
    expect((await cli("no-such-command")).code).toBe(1);
    expect((await cli("invoice", "INV-1999-000001")).code).toBe(1);
  });
});
