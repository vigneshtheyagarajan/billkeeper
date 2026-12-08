import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Billing } from "../../src/billing/engine.js";
import { main } from "../../src/cli/index.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { DAY, ManualClock } from "../../src/util/clock.js";

/** `billkeeper verify` (severities, exit codes, --json, --strict) and `billkeeper repair`, against a database file. */

let dir = "";
let db = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "billkeeper-verify-"));
  db = join(dir, "verify.db");
  process.env["BILLKEEPER_DB"] = db;
  process.env["BILLKEEPER_LOG"] = "off";
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env["BILLKEEPER_DB"];
  delete process.env["BILLKEEPER_LOG"];
  rmSync(dir, { recursive: true, force: true });
});

async function cli(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const o = vi.spyOn(process.stdout, "write").mockImplementation((s) => void out.push(String(s)) as unknown as boolean);
  const e = vi.spyOn(process.stderr, "write").mockImplementation((s) => void err.push(String(s)) as unknown as boolean);
  try {
    return { code: await main(args), out: out.join(""), err: err.join("") };
  } finally {
    o.mockRestore();
    e.mockRestore();
  }
}

/** A database written ten days ago (the CLI runs on the real clock) with a change due five days ago, never run. */
async function seed(damage: "none" | "overdue" | "ended") {
  const clock = new ManualClock(Date.now() - 10 * DAY);
  const b = new Billing(Store.open(db), new FakeGateway(), clock);
  const plan = b.createPlan({ name: "Seats", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
  const c = b.createCustomer({ email: "v@example.com", name: "V" });
  const { subscription } = await b.createSubscription({ customerId: c.id, planId: plan.id });
  const change = b.scheduleChange(subscription.id, { effectiveAt: damage === "none" ? Date.now() + 5 * DAY : Date.now() - 5 * DAY, quantity: 3 });
  if (damage === "ended") {
    const s = b.store.requireSubscription(subscription.id);
    b.store.putSubscription({ ...s, status: "canceled", endedAt: clock.now(), canceledAt: clock.now(), version: s.version + 1 });
  }
  b.store.close();
  return { subscription: subscription.id, change: change.id };
}

describe("billkeeper verify", () => {
  it("a healthy database: OK, exit 0; --json says the same", async () => {
    await seed("none");
    expect(await cli("verify")).toMatchObject({ code: 0, out: expect.stringMatching(/\nOK\n$/) });
    const json = await cli("verify", "--json");
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, strict: false, findings: [] });
  });

  it("warnings only: listed with what to do, exit 0; --strict makes them fail (exit 2)", async () => {
    const { change } = await seed("overdue");
    const text = await cli("verify");
    expect(text.code).toBe(0);
    expect(text.out).toContain(`WARNING [scheduled-change-overdue] ${change}: pending since`);
    expect(text.out).toContain("  what to do: Check that the billing run is running");
    expect(text.out).toMatch(/\nOK\n$/);
    expect((await cli("verify", "--strict")).code).toBe(2);
    const json = JSON.parse((await cli("verify", "--json")).out);
    expect(json.findings).toEqual([
      { severity: "warning", check: "scheduled-change-overdue", subject: change, message: expect.stringContaining("pending since"), action: expect.stringContaining("billing run"), repair: null },
    ]);
  });

  it("errors: PROBLEMS FOUND, exit 2; --json names the repair command where there is one", async () => {
    const { subscription } = await seed("ended");
    const text = await cli("verify");
    expect(text.code).toBe(2);
    expect(text.out).toContain(`ERROR [pending-change-on-ended-subscription] ${subscription}`);
    expect(text.out).toMatch(/PROBLEMS FOUND\n$/);
    const json = await cli("verify", "--json");
    expect(json.code).toBe(2);
    expect(JSON.parse(json.out).findings).toContainEqual(expect.objectContaining({ check: "pending-change-on-ended-subscription", repair: "billkeeper repair pending-change-on-ended-subscription" }));
    expect((await cli("verify", "--everything")).code).toBe(1);
  });
});

describe("billkeeper repair pending-change-on-ended-subscription", () => {
  it("dry run by default, --apply cancels with the usual event, then verify is clean", async () => {
    const { subscription, change } = await seed("ended");
    const dry = await cli("repair", "pending-change-on-ended-subscription");
    expect(dry).toMatchObject({ code: 0, out: expect.stringContaining(`would cancel ${change} of ${subscription}`) });
    expect((await cli("verify")).code).toBe(2); // nothing was written
    const applied = await cli("repair", "pending-change-on-ended-subscription", "--apply", "--json");
    expect(applied.code).toBe(0);
    expect(JSON.parse(applied.out)).toMatchObject({ applied: true, changes: [{ changeId: change, subscriptionId: subscription }] });
    expect((await cli("verify")).code).toBe(0);
    const store = Store.open(db);
    expect(store.requireScheduledChange(change)).toMatchObject({ status: "canceled", note: "the subscription had already ended (canceled by billkeeper repair)" });
    const ev = store.listEvents(0, 1000).filter((e) => e.type === "subscription.scheduled_change_canceled");
    expect(ev.map((e) => e.data["cause"])).toEqual(["subscription_ended"]);
    store.close();
    expect((await cli("repair", "pending-change-on-ended-subscription")).out).toContain("nothing to repair");
  });

  it("refuses checks it cannot repair safely", async () => {
    await seed("none");
    const r = await cli("repair", "scheduled-change-not-applied");
    expect(r.code).toBe(1);
    expect(r.err).toContain("no automatic repair for scheduled-change-not-applied");
  });
});
