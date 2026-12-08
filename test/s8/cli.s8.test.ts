/**
 * Slice 8, item 6: every command and flag of the command line (src/cli/index.ts) against a temporary database.
 *
 * `main(argv)` runs in this process with a captured stdout and stderr (test/s8/cli.s8.ts); `serve` and the crashes
 * run the real entry point in a child process. Ids are sequential (mocked below) and the world is written at fixed
 * times, so every output that does not depend on the wall clock is pinned character for character; the commands that
 * read the wall clock (`aging`, `revenue` without dates, `run`) are pinned with `Date` faked.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { revenueReport } from "../../src/billing/reports.js";
import { Store } from "../../src/storage/store.js";
import { API_KEY, makeBilling, useTempDir, webhookFixture } from "../helpers/index.js";
import { tmpdir } from "node:os";
import { type CliWorld, buildCliWorld, runCli, spawnCli } from "./cli.s8.js";

vi.mock("../../src/util/ids.js", async (importOriginal) => (await import("../helpers/sequentialIds.js")).sequentialIds(await importOriginal()));

const HELP = `billkeeper <command> [options]

Commands
  serve                       run the HTTP API and the background billing loop
  run                         bill everything that is due now, then deliver webhooks
  overview                    subscriptions by status, MRR, open invoices
  mrr                         monthly recurring revenue by plan
  aging                       open invoices by how overdue they are
  revenue [--from D --to D]   invoiced, collected, refunded and tax for a date range
  invoices [--status S]       list invoices
  invoice <id|number>         print one invoice as text
  customers                   list customers
  events [--after N]          print the event log
  verify                      re-check balances, invoice arithmetic and numbering
  backup <file>               write a consistent copy of the database
  migrate                     open the database and apply pending migrations

Environment: BILLKEEPER_DB, BILLKEEPER_API_KEY, BILLKEEPER_PORT, BILLKEEPER_HOST (see docs/configuration.md)
The command line ships with a fake payment gateway; plug in a real PaymentGateway when embedding the library.
`;

let dir: string;
let db: string;
let world: CliWorld;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "billkeeper-cli-"));
  db = join(dir, "world.db");
  world = await buildCliWorld(db);
  return () => rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

/** A copy of the world for a command that writes. */
function copyOfWorld(): string {
  const copy = join(useTempDir(), "copy.db");
  copyFileSync(db, copy);
  return copy;
}

const at = (iso: string) => vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(iso) });
const cli = (argv: string[], env: Record<string, string> = {}) => runCli(argv, { BILLKEEPER_DB: db, ...env });

describe("help and unknown commands", () => {
  it("help, --help and -h print the help on stdout and exit 0", async () => {
    for (const h of ["help", "--help", "-h"]) expect(await cli([h])).toEqual({ code: 0, out: HELP, err: "" });
  });

  it("no command prints the same help on stdout but exits 1 (D51)", async () => {
    expect(await cli([])).toEqual({ code: 1, out: HELP, err: "" });
  });

  it("an unknown command says so on stderr, followed by the help, and exits 1", async () => {
    expect(await cli(["bogus"])).toEqual({ code: 1, out: "", err: `unknown command: bogus\n\n${HELP}` });
    expect(await cli(["OVERVIEW"])).toMatchObject({ code: 1, err: expect.stringMatching(/^unknown command: OVERVIEW\n/) });
  });
});

describe("read-only commands, pinned", () => {
  it("overview", async () => {
    expect(await cli(["overview"])).toEqual({
      code: 0,
      err: "",
      out: ["status    count", "active    3", "past_due  1", "trialing  1", "MRR: 44.99 EUR, 10.00 USD", "open invoices: 1", ""].join("\n"),
    });
  });

  it("mrr: by plan, largest first, with the totals and ARR (19.99 + 3 x 5.00 past due + 2 x 5.00 = 44.99 EUR)", async () => {
    expect((await cli(["mrr"])).out).toBe(
      ["plan     subscriptions  MRR", "Seats    2              25.00 EUR", "Starter  1              19.99 EUR", "Annual   1              10.00 USD", "total MRR: 44.99 EUR, 10.00 USD   ARR: 539.88 EUR, 120.00 USD", ""].join("\n"),
    );
  });

  it("aging, on 31 March: Cy's 15.00 is 16 days past its 15 March due date", async () => {
    at("2026-03-31T12:00:00Z");
    expect((await cli(["aging"])).out).toBe(
      ["bucket        invoices  amount", "current       0         0", "1-30 days     1         15.00 EUR", "31-60 days    0         0", "61-90 days    0         0", "over 90 days  0         0", ""].join("\n"),
    );
  });

  it("revenue without dates covers the 31 days up to now; with --from and --to, the range given ([from, to))", async () => {
    at("2026-03-31T12:00:00Z");
    expect((await cli(["revenue"])).out).toBe(
      ["invoices: 4", "invoiced: 44.99 EUR, 120.00 USD", "collected: 29.99 EUR, 120.00 USD", "refunded: 5.00 EUR", "tax: 0.00 EUR, 0.00 USD", "discounts: 0.00 EUR, 0.00 USD", ""].join("\n"),
    );
    // To 20 March 12:00 exclusive: Ada's second invoice, issued at exactly that instant, is left out.
    expect((await cli(["revenue", "--from", "2026-03-01T00:00:00Z", "--to", "2026-03-20T12:00:00Z"])).out).toBe(
      ["invoices: 3", "invoiced: 34.99 EUR, 120.00 USD", "collected: 19.99 EUR, 120.00 USD", "refunded: 5.00 EUR", "tax: 0.00 EUR, 0.00 USD", "discounts: 0.00 EUR, 0.00 USD", ""].join("\n"),
    );
    expect((await cli(["revenue", "--from", "2027-01-01T00:00:00Z", "--to", "2027-02-01T00:00:00Z"])).out).toBe(
      ["invoices: 0", "invoiced: 0", "collected: 0", "refunded: 0", "tax: 0", "discounts: 0", ""].join("\n"),
    );
  });

  it("invoices, and invoices --status", async () => {
    expect((await cli(["invoices"])).out).toBe(
      [
        "number           status  customer              total       due",
        "INV-2026-000001  paid    cus_0000000000000007  19.99 EUR   0.00",
        "INV-2026-000002  paid    cus_0000000000000023  120.00 USD  0.00",
        "INV-2026-000003  open    cus_0000000000000034  15.00 EUR   15.00",
        "INV-2026-000004  paid    cus_0000000000000007  10.00 EUR   0.00",
        "",
      ].join("\n"),
    );
    expect((await cli(["invoices", "--status", "open"])).out).toBe(
      ["number           status  customer              total      due", "INV-2026-000003  open    cus_0000000000000034  15.00 EUR  15.00", ""].join("\n"),
    );
    expect((await cli(["invoices", "--status", "void"])).out).toBe("number  status  customer  total  due\n");
  });

  it("invoice by number and by id print the same text", async () => {
    const byNumber = await cli(["invoice", "INV-2026-000003"]);
    expect(byNumber.out).toBe(
      [
        "Billkeeper",
        "Invoice INV-2026-000003    status: open",
        "Date: 1 Mar 2026    Due: 15 Mar 2026",
        "Bill to: Cy Young <cy@example.test>",
        "Period: 1 Mar 2026 to 1 Apr 2026",
        "",
        "Description                              Qty    Amount (EUR)",
        "------------------------------------------------------------",
        "Seats x 3 (1 Mar 2026 to 1 Apr 2026)       3           15.00",
        "------------------------------------------------------------",
        "Subtotal                                               15.00",
        "Total                                                  15.00",
        "Amount due                                             15.00",
        "",
      ].join("\n"),
    );
    expect((await cli(["invoice", world.openInvoice])).out).toBe(byNumber.out);
    expect((await cli(["invoice", "INV-2026-000001"], { BILLKEEPER_SELLER_NAME: "Acme GmbH" })).out.split("\n")[0]).toBe("Acme GmbH");
  });

  it("customers", async () => {
    expect((await cli(["customers"])).out).toBe(
      [
        "id                    email             name          balance",
        "cus_0000000000000007  ada@example.test  Ada Lovelace  0.00",
        "cus_0000000000000023  ben@example.test  Ben Franklin  0.00",
        "cus_0000000000000034  cy@example.test   Cy Young      0.00",
        "cus_0000000000000046  dee@example.test  Dee Dee       0.00",
        "",
      ].join("\n"),
    );
  });

  it("events, and events --after N", async () => {
    const all = (await cli(["events"])).out.split("\n").filter(Boolean);
    expect(all).toHaveLength(31);
    expect(all[0]).toBe("     1  2026-03-01T10:00:00.000Z  plan.created  plan_0000000000000001");
    expect(all[9]).toBe("    10  2026-03-01T10:00:00.000Z  refund.created  re_0000000000000019");
    expect(all[30]).toBe("    31  2026-03-20T12:00:00.000Z  invoice.paid  inv_0000000000000052");
    const after = (await cli(["events", "--after", "28"])).out;
    expect(after).toBe(
      [
        "    29  2026-03-20T12:00:00.000Z  invoice.finalized  inv_0000000000000052",
        "    30  2026-03-20T12:00:00.000Z  payment.succeeded  pay_0000000000000056",
        "    31  2026-03-20T12:00:00.000Z  invoice.paid  inv_0000000000000052",
        "",
      ].join("\n"),
    );
    expect((await cli(["events", "--after", "31"])).out).toBe("");
  });

  it("verify: OK with exit 0 on a clean database", async () => {
    expect(await cli(["verify"])).toEqual({ code: 0, err: "", out: "checked 4 customers, 4 invoices, 5 subscriptions, 4 payments\nOK\n" });
  });

  it("migrate prints the schema version", async () => {
    expect(await cli(["migrate"])).toEqual({ code: 0, err: "", out: "schema version 3\n" });
  });
});

describe("commands that write", () => {
  it("verify: the findings and exit 2 on a damaged database", async () => {
    const copy = copyOfWorld();
    const store = Store.open(copy);
    store.db.run("UPDATE customers SET data = json_set(data, '$.balance', 700) WHERE id = ?", world.ada);
    store.close();
    expect(await runCli(["verify"], { BILLKEEPER_DB: copy })).toEqual({
      code: 2,
      err: "",
      out: `checked 4 customers, 4 invoices, 5 subscriptions, 4 payments\nERROR [balance-ledger] ${world.ada}: balance is 700 but the ledger adds up to 0\nPROBLEMS FOUND\n`,
    });
  });

  it("backup writes a copy that opens with the same data; a second backup to the same file is refused", async () => {
    const target = join(useTempDir(), "backup.db");
    expect(await cli(["backup", target])).toEqual({ code: 0, err: "", out: `wrote ${target}\n` });
    expect(await runCli(["customers"], { BILLKEEPER_DB: target })).toEqual(await cli(["customers"]));
    expect(await cli(["backup", target])).toEqual({ code: 1, out: "", err: "error: output file already exists\n" }); // SQLite's own words
  });

  it("run on 1 April: renews Ada and ends Dee's trial, collects, then Cy's recovered subscription renews on the next run", async () => {
    const copy = copyOfWorld();
    at("2026-04-01T10:00:00Z");
    expect(await runCli(["run"], { BILLKEEPER_DB: copy })).toEqual({
      code: 0,
      err: "",
      out: "processed 2 subscriptions, issued 2 invoices, 3 collection attempts\nwebhooks: 0 delivered, 0 to retry, 0 dead\n",
    });
    // The CLI's fake gateway approves Cy's retry; the reactivated subscription is due at once, so the next run renews it.
    expect((await runCli(["run"], { BILLKEEPER_DB: copy })).out).toBe("processed 1 subscriptions, issued 1 invoices, 1 collection attempts\nwebhooks: 0 delivered, 0 to retry, 0 dead\n");
    expect((await runCli(["run"], { BILLKEEPER_DB: copy })).out).toBe("processed 0 subscriptions, issued 0 invoices, 0 collection attempts\nwebhooks: 0 delivered, 0 to retry, 0 dead\n");
  });

  it("run delivers webhooks to a local endpoint only with BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS=1", async () => {
    const received: string[] = [];
    const server = createServer((req, res) => {
      received.push(String(req.headers["billkeeper-event"]));
      res.writeHead(200).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const copy = copyOfWorld();
      const store = Store.open(copy);
      store.putWebhook(webhookFixture({ id: "whk_cli00000000000", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, events: ["invoice.created"] }));
      store.close();
      at("2026-04-01T10:00:00Z");
      // Without the flag the endpoint is private: every delivery is retried later, nothing is sent.
      const refused = await runCli(["run"], { BILLKEEPER_DB: copy });
      expect(refused.out.split("\n")[1]).toBe("webhooks: 0 delivered, 2 to retry, 0 dead");
      vi.setSystemTime(Date.parse("2026-04-01T11:00:00Z"));
      const allowed = await runCli(["run"], { BILLKEEPER_DB: copy, BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS: "1" });
      expect(allowed.out.split("\n")[1]).toBe("webhooks: 3 delivered, 0 to retry, 0 dead");
      expect(received).toEqual(["invoice.created", "invoice.created", "invoice.created"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("D51: any command creates the database file when it does not exist yet", async () => {
    const fresh = join(useTempDir(), "fresh.db");
    expect(await runCli(["customers"], { BILLKEEPER_DB: fresh })).toEqual({ code: 0, err: "", out: "id  email  name  balance\n" });
    expect(existsSync(fresh)).toBe(true);
  });

  it("uses BILLKEEPER_INVOICE_PREFIX and BILLKEEPER_DUE_DAYS for the invoices a run issues", async () => {
    const copy = copyOfWorld();
    at("2026-04-01T10:00:00Z");
    await runCli(["run"], { BILLKEEPER_DB: copy, BILLKEEPER_INVOICE_PREFIX: "ACME", BILLKEEPER_DUE_DAYS: "30" });
    const out = (await runCli(["invoices"], { BILLKEEPER_DB: copy })).out;
    expect(out).toContain("ACME-2026-000005");
    expect((await runCli(["invoice", "ACME-2026-000005"], { BILLKEEPER_DB: copy })).out).toContain("Date: 1 Apr 2026    Due: 1 May 2026");
  });
});

describe("bad input", () => {
  it("a missing argument prints the usage and exits 1", async () => {
    expect(await cli(["invoice"])).toEqual({ code: 1, out: "", err: "error: usage: billkeeper invoice <id|number>\n" });
    expect(await cli(["backup"])).toEqual({ code: 1, out: "", err: "error: usage: billkeeper backup <file>\n" });
  });

  it("an unknown invoice is not_found, exit 1", async () => {
    expect(await cli(["invoice", "INV-2026-999999"])).toEqual({ code: 1, out: "", err: "error: not_found: invoice INV-2026-999999 does not exist\n" });
  });

  it("a date that cannot be read is refused with the value, exit 1", async () => {
    expect(await cli(["revenue", "--from", "garbage"])).toEqual({ code: 1, out: "", err: "error: not a date: garbage\n" });
    expect(await cli(["revenue", "--to", "soon"])).toEqual({ code: 1, out: "", err: "error: not a date: soon\n" });
  });

  it("serve refuses to start without an API key, or with one shorter than 16 characters", async () => {
    expect(await cli(["serve"])).toEqual({ code: 1, out: "", err: "error: set BILLKEEPER_API_KEY (at least 16 characters) before starting the server\n" });
    expect(await cli(["serve"], { BILLKEEPER_API_KEY: "short" })).toEqual({ code: 1, out: "", err: "error: the API key must be at least 16 characters long\n" });
  });

  it("D51: unknown flags, extra arguments and a flag without its value are ignored", async () => {
    const all = (await cli(["invoices"])).out;
    expect((await cli(["invoices", "--stat", "open"])).out).toBe(all);
    expect((await cli(["invoices", "--status"])).out).toBe(all);
    expect((await cli(["overview", "extra", "--zzz"])).out).toBe((await cli(["overview"])).out);
  });

  it("BUG-52 fixed: dates are read like the API reads them: ISO-8601 with a zone, on a real calendar day", async () => {
    at("2026-03-31T12:00:00Z");
    for (const bad of ["Jan 5", "2026-02-30", "2026-02-30T00:00:00Z", "2026-03-20T12:00:00", "2026-03-20T24:00:00Z"]) {
      expect(await cli(["revenue", "--from", bad]), bad).toEqual({ code: 1, out: "", err: `error: not a date: ${bad}\n` });
    }
    // The same instant written with an offset gives the same answer as in UTC.
    const zoned = await cli(["revenue", "--from", "2026-03-01T00:00:00Z", "--to", "2026-03-21T01:00:00+13:00"]);
    expect(zoned.code).toBe(0);
    expect(zoned.out).toBe((await cli(["revenue", "--from", "2026-03-01T00:00:00Z", "--to", "2026-03-20T12:00:00Z"])).out);
  });

  it("BUG-52: a date without a zone, or an impossible one, is refused like the API refuses it", async () => {
    for (const bad of ["Jan 5", "2026-02-30", "2026-03-20T12:00:00"]) expect((await cli(["revenue", "--from", bad])).code, bad).toBe(1);
  });

  it("BUG-52 fixed: events --after must be a whole number: text, negatives and fractions are one error line", async () => {
    for (const bad of ["abc", "-1", "1.5", "1e3"]) {
      expect(await cli(["events", "--after", bad]), bad).toEqual({ code: 1, out: "", err: "error: validation_failed: --after must be an event number (a whole number, 0 or more)\n" });
    }
  });

  it("BUG-52: events --after with text is refused", async () => {
    expect((await cli(["events", "--after", "abc"])).code).toBe(1);
  });

  it("BUG-53 fixed: bad configuration or an unopenable file is one error line and exit 1, also from the real entry point", async () => {
    const child = spawnCli(["overview"], { BILLKEEPER_DB: db, BILLKEEPER_PORT: "abc" });
    expect(await child.code).toBe(1);
    expect(child.output()).toMatchObject({ out: "", err: "error: validation_failed: BILLKEEPER_PORT must be a whole number from 1 to 65535\n" });
    const unopenable = spawnCli(["overview"], { BILLKEEPER_DB: dir }); // a directory
    expect(await unopenable.code).toBe(1);
    expect(unopenable.output()).toMatchObject({ out: "", err: expect.stringMatching(/^error: [^\n]*unable to open database file\n$/) });
  }, 30_000);

  it("BUG-53: bad configuration is one error line on stderr and exit 1", async () => {
    expect(await cli(["overview"], { BILLKEEPER_PORT: "abc" })).toEqual({ code: 1, out: "", err: "error: validation_failed: BILLKEEPER_PORT must be a whole number from 1 to 65535\n" });
  });

  it("BUG-54 fixed: customers and events list every row, page after page, in order", async () => {
    const big = join(useTempDir(), "big.db");
    const t = makeBilling({ dbPath: big });
    for (let i = 0; i < 401; i++) t.customer();
    t.close();
    const lines = (await runCli(["customers"], { BILLKEEPER_DB: big })).out.split("\n").filter(Boolean);
    expect(lines).toHaveLength(1 + 401);
    const ids = lines.slice(1).map((l) => l.split(/\s+/)[0] as string);
    expect(new Set(ids).size).toBe(401);
    expect(ids).toEqual([...ids].sort());
    const events = (await runCli(["events"], { BILLKEEPER_DB: big })).out.split("\n").filter(Boolean);
    expect(events.map((l) => Number(l.trim().split(/\s+/)[0]))).toEqual(Array.from({ length: 401 }, (_, i) => i + 1));
    expect((await runCli(["events", "--after", "399"], { BILLKEEPER_DB: big })).out.split("\n").filter(Boolean)).toHaveLength(2);
  });

  it("BUG-54: customers lists all 201 customers, or says that more exist", async () => {
    const big = join(useTempDir(), "big.db");
    const t = makeBilling({ dbPath: big });
    for (let i = 0; i < 201; i++) t.customer();
    t.close();
    const out = (await runCli(["customers"], { BILLKEEPER_DB: big })).out;
    expect(out.split("\n").filter(Boolean).length === 202 || /more/.test(out)).toBe(true);
  });
});

describe("serve (a child process)", () => {
  async function freePort(): Promise<number> {
    const s = createServer();
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    const port = (s.address() as AddressInfo).port;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    return port;
  }

  // Since the BUG-58 fix "listening" is printed after the port is bound, so the first request needs no retry loop.
  async function untilUp(url: string): Promise<Response> {
    return fetch(url);
  }

  it("BUG-58 fixed: \"listening\" is printed only once the port is bound, so the first request right after it is answered", async () => {
    const port = await freePort();
    const child = spawnCli(["serve"], { BILLKEEPER_DB: db, BILLKEEPER_API_KEY: API_KEY, BILLKEEPER_PORT: String(port), BILLKEEPER_TICK_MS: "3600000" });
    try {
      await child.waitFor(`listening on http://127.0.0.1:${port}`);
      expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200); // no retry needed
    } finally {
      child.kill("SIGTERM");
    }
    expect(await child.code).toBe(0);
  }, 30_000);

  it("BUG-58: on a port already in use it says so in one error line, without claiming to listen", async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const port = (taken.address() as AddressInfo).port;
    try {
      const child = spawnCli(["serve"], { BILLKEEPER_DB: db, BILLKEEPER_API_KEY: API_KEY, BILLKEEPER_PORT: String(port) });
      expect(await child.code).toBe(1);
      expect(child.output().out).toBe("");
      expect(child.output().err).toMatch(/^error: .*EADDRINUSE.*\n$/);
    } finally {
      await new Promise<void>((resolve) => taken.close(() => resolve()));
    }
  }, 30_000);

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    it(`listens on BILLKEEPER_HOST:BILLKEEPER_PORT, answers with the key, and stops cleanly on ${signal} (exit 0)`, async () => {
      const port = await freePort();
      const child = spawnCli(["serve"], { BILLKEEPER_DB: db, BILLKEEPER_API_KEY: API_KEY, BILLKEEPER_PORT: String(port), BILLKEEPER_HOST: "127.0.0.1", BILLKEEPER_TICK_MS: "3600000" });
      try {
        await child.waitFor(`listening on http://127.0.0.1:${port}`);
        // BUG-58 fixed: the line comes after the port is bound, so the first request is answered.
        expect((await untilUp(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
        const customers = await fetch(`http://127.0.0.1:${port}/v1/customers`, { headers: { authorization: `Bearer ${API_KEY}` } });
        expect(((await customers.json()) as { items: unknown[] }).items).toHaveLength(4);
        expect((await fetch(`http://127.0.0.1:${port}/v1/customers`)).status).toBe(401);
      } finally {
        child.kill(signal);
      }
      expect(await child.code).toBe(0);
      expect(child.output().out).toBe(`listening on http://127.0.0.1:${port}\n`);
    }, 30_000);
  }
});
