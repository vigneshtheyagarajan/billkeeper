import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli/index.js";
import { Billing } from "../../src/billing/engine.js";
import { FakeGateway } from "../../src/gateway/fake.js";
import { Store } from "../../src/storage/store.js";
import { SystemClock } from "../../src/util/clock.js";
import { tempDir } from "./kit.js";

/**
 * Item 5: the command line with hostile arguments. Arguments never go through a shell, so shell characters are just
 * text. Every mistake exits non-zero with one message on stderr (JSON with --json) and nothing on stdout.
 * Exit codes of the scheduled-change commands: 1 bad usage or input, 3 not found, 4 refused, 5 other.
 */

const tmp = tempDir("bk-cli8-");
const db = tmp.path("cli.db");
let sub = "";
let canceled = "";
let pro = "";

beforeAll(async () => {
  const b = new Billing(Store.open(db), new FakeGateway(), new SystemClock());
  const seats = b.createPlan({ name: "Seats", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1000 } });
  pro = b.createPlan({ name: "Pro", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "per_unit", unitAmount: 1500 } }).id;
  const c = b.createCustomer({ email: "cli8@example.com", name: "Cli" });
  sub = (await b.createSubscription({ customerId: c.id, planId: seats.id, quantity: 2 })).subscription.id;
  const d = b.createCustomer({ email: "gone@example.com", name: "Gone" });
  canceled = (await b.createSubscription({ customerId: d.id, planId: seats.id })).subscription.id;
  b.cancelSubscription(canceled, { atPeriodEnd: false });
  b.store.close();
});
afterAll(() => tmp.remove());
afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ["BILLKEEPER_DB", "BILLKEEPER_PORT", "BILLKEEPER_LOG"]) delete process.env[k];
});

async function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  for (const k of ["BILLKEEPER_DB", "BILLKEEPER_PORT"]) delete process.env[k];
  process.env["BILLKEEPER_DB"] = db;
  process.env["BILLKEEPER_LOG"] = "off";
  Object.assign(process.env, env);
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

/** Exit code, one JSON error on stderr with --json (and the same problem as text without it), nothing on stdout. */
async function refused(args: string[], code: number, message: RegExp, errorCode?: string) {
  const text = await cli(args);
  expect(text.code, args.join(" ")).toBe(code);
  expect(text.out).toBe("");
  expect(text.err).toMatch(message);
  const json = await cli([...args, "--json"]);
  expect(json.code).toBe(code);
  expect(json.out).toBe("");
  const parsed = JSON.parse(json.err.trim());
  expect(Object.keys(parsed)).toEqual(["error"]);
  expect(parsed.error.message).toMatch(message);
  if (errorCode) expect(parsed.error.code).toBe(errorCode);
}

describe("repeated flags", () => {
  it("are refused by every command that takes flags", async () => {
    await refused(["schedule", sub, "--at", "+1d", "--at", "+2d", "--quantity", "3"], 1, /--at is given more than once/, "usage");
    await refused(["changes", sub, "--status", "pending", "--status", "applied"], 1, /--status is given more than once/, "usage");
    await refused(["forecast", "--months", "3", "--months", "4"], 1, /months is given more than once/);
  });
});

describe("empty values", () => {
  it("are refused with a message naming the field", async () => {
    await refused(["schedule", sub, "--at-period-end", "--plan", ""], 1, /planId must not be empty/, "validation_failed");
    await refused(["schedule", sub, "--at-period-end", "--quantity", ""], 1, /--quantity must be a whole number/, "usage");
    await refused(["schedule", sub, "--at", "", "--quantity", "3"], 1, /effectiveAt must be an ISO-8601 time with a zone/, "validation_failed");
    await refused(["changes", sub, "--status", ""], 1, /status must be one or more of/, "validation_failed");
    await refused(["forecast", "--currency", ""], 1, /currency must be the three-letter code/, "validation_failed");
    await refused(["change", sub, ""], 3, /scheduled change {2}does not exist|scheduled change .* does not exist/, "not_found");
  });
});

describe("huge numbers", () => {
  it("are refused, never wrapped or rounded into something valid", async () => {
    await refused(["schedule", sub, "--at-period-end", "--quantity", "99999999999999999999999"], 1, /quantity must be between 1 and 1000000/, "validation_failed");
    await refused(["schedule", sub, "--at-period-end", "--quantity", "1e3"], 1, /--quantity must be a whole number/, "usage");
    await refused(["schedule", sub, "--at-period-end", "--quantity", "-5"], 1, /quantity must be between 1 and 1000000/, "validation_failed");
    await refused(["schedule", sub, "--at", "99999999999999999999", "--quantity", "3"], 1, /effectiveAt must be a non-negative integer of milliseconds/, "validation_failed");
    await refused(["schedule", sub, "--at", "+999999999d", "--quantity", "3"], 1, /effectiveAt must be a non-negative integer of milliseconds|at most five years ahead/, "validation_failed");
    await refused(["schedule", sub, "--at", "+9999999999d", "--quantity", "3"], 1, /effectiveAt must be an ISO-8601 time with a zone/, "validation_failed");
    await refused(["changes", sub, "--limit", "1e309"], 1, /limit must be a whole number from 1 to 200/, "validation_failed");
    await refused(["forecast", "--months", "99999999999"], 1, /months must be a whole number from 1 to 24/, "validation_failed");
  });
});

describe("shell characters", () => {
  it("are plain text: an id full of them is simply not found, a reason keeps them as written", async () => {
    await refused(["upcoming", "$(rm -rf /); `touch pwned` && echo | cat /etc/passwd > x"], 3, /subscription .* does not exist/, "not_found");
    const reason = "`touch pwned`; $(id) && rm -rf ~ | tee /etc/passwd > out; 'quoted' \"double\" \\ *?[a]";
    const r = await cli(["schedule", sub, "--at", "+3d", "--cancel", "--reason", reason, "--json"]);
    expect(r.code).toBe(0);
    const change = JSON.parse(r.out);
    expect(change.action.reason).toBe(reason);
    expect(existsSync(join(process.cwd(), "pwned"))).toBe(false);
    expect((await cli(["unschedule", sub, change.id])).code).toBe(0);
  });

  it("terminal escape sequences stored in a reason are printed as \\u001b, never sent raw to the terminal", async () => {
    const reason = "\u001b[2J\u001b[31mRED\u0007 \u009b31m \u202egnirts";
    const r = await cli(["schedule", sub, "--at", "+4d", "--cancel", "--reason", reason, "--json"]);
    expect(r.code).toBe(0);
    const id = JSON.parse(r.out).id;
    for (const args of [["changes", sub], ["change", sub, id], ["changes", sub, "--json"], ["change", sub, id, "--json"]]) {
      const shown = await cli(args);
      expect(shown.code).toBe(0);
      expect(shown.out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
      expect(shown.out).toContain("\\u001b[2J\\u001b[31mRED\\u0007");
    }
    // The JSON is still valid and says exactly what was stored.
    expect(JSON.parse((await cli(["change", sub, id, "--json"])).out).action.reason).toBe(reason);
    expect((await cli(["unschedule", sub, id])).code).toBe(0);
  });
});

describe("unknown commands and sub-commands", () => {
  it("an unknown command exits 1 without creating or opening a database", async () => {
    const fresh = tmp.path("never-created.db");
    const r = await cli(["frobnicate", "--now"], { BILLKEEPER_DB: fresh });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/^unknown command: frobnicate\n/);
    const j = await cli(["frobnicate", "--json"], { BILLKEEPER_DB: fresh });
    expect(j.code).toBe(1);
    expect(JSON.parse(j.err)).toEqual({ error: { code: "usage", message: "unknown command: frobnicate" } });
    expect(existsSync(fresh)).toBe(false);
    const long = await cli(["x".repeat(5000)], { BILLKEEPER_DB: fresh });
    expect(long.err.split("\n")[0]!.length).toBeLessThan(200);
  });

  it("unknown sub-commands, missing arguments and unknown options exit 1", async () => {
    await refused(["repair", "everything"], 1, /no automatic repair for everything/, "usage");
    await refused(["schedule"], 1, /usage: billkeeper schedule <subscription>/, "usage");
    await refused(["change", sub], 1, /usage: billkeeper change <subscription> <change id>/, "usage");
    await refused(["schedule", sub, "--at-period-end", "--quantity", "3", "--force"], 1, /unknown option --force/, "usage");
    await refused(["forecast", "--months"], 1, /--months needs a value/, "usage");
    const verify = await cli(["verify", "--bogus"]);
    expect(verify.code).toBe(1);
    expect(verify.err).toMatch(/usage: billkeeper verify/);
  });

  it("not found is 3 and refused is 4, with --json or without", async () => {
    await refused(["schedule", "sub_doesnotexist000", "--at-period-end", "--quantity", "3"], 3, /subscription sub_doesnotexist000 does not exist/, "not_found");
    await refused(["schedule", canceled, "--at", "+1d", "--quantity", "3"], 4, /a canceled subscription cannot have scheduled changes/, "invalid_state");
    await refused(["schedule", sub, "--at", "+1d", "--plan", "plan_missing"], 3, /plan plan_missing does not exist/, "not_found");
    expect((await cli(["schedule", sub, "--at-period-end", "--plan", pro])).code).toBe(0);
  });
});

describe("bad settings", () => {
  it("a bad environment variable or an unusable database path is an error message, not a stack trace", async () => {
    const port = await cli(["mrr"], { BILLKEEPER_PORT: "not-a-port" });
    expect(port.code).toBe(1);
    expect(port.err).toBe("error: validation_failed: BILLKEEPER_PORT must be a whole number from 1 to 65535\n");
    const dir = tmp.path("a-directory");
    mkdirSync(dir);
    const open = await cli(["mrr", "--json"], { BILLKEEPER_DB: dir });
    expect(open.code).toBe(1);
    expect(JSON.parse(open.err).error.message).toMatch(/unable to open database file|database/i);
  });
});
