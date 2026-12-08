#!/usr/bin/env node
import { dispatchDue } from "../billing/dispatcher.js";
import { Billing } from "../billing/engine.js";
import { agingReport, mrrReport, overview, revenueReport } from "../billing/reports.js";
import { listen } from "../api/server.js";
import { verifyIntegrity } from "../billing/integrity.js";
import { ADVICE } from "../billing/integrity-advice.js";
import { findReplayCredits, repairPendingOnEnded, reverseReplayCredit } from "../billing/remediation.js";
import { jsonLogger, silentLogger } from "../util/log.js";
import { CHANGE_COMMANDS, CHANGE_HELP, runChangeCommand } from "./changes.js";
import { FORECAST_HELP, runForecastCommand } from "./forecast.js";
import { terminalSafe } from "./safe.js";
import { backupTo } from "../storage/backup.js";
import { loadConfig } from "../config.js";
import { FakeGateway } from "../gateway/fake.js";
import { Store } from "../storage/store.js";
import { SystemClock } from "../util/clock.js";
import { existsSync } from "node:fs";
import { SchemaTooNewError, ValidationError, isBillingError } from "../util/errors.js";
import { parseTimestamp } from "../util/validate.js";
import type { Page } from "../storage/store.js";
import { formatAmount } from "../core/money.js";
import { renderInvoiceText } from "../core/render.js";

export const HELP = `billkeeper <command> [options]

Commands
  serve                       run the HTTP API and the background billing loop
  run                         bill everything that is due now, then deliver webhooks (exit 2 if something could
                              not be processed; the errors go to stderr)
  overview                    subscriptions by status, MRR, open invoices
  mrr                         monthly recurring revenue by plan
${FORECAST_HELP}  aging                       open invoices by how overdue they are
  revenue [--from D --to D]   invoiced, collected, refunded and tax for a date range
  invoices [--status S]       list invoices
  invoice <id|number>         print one invoice as text
  customers                   list customers
  events [--after N]          print the event log
  verify [--json] [--strict]  re-check balances, invoices, numbering and schedules (exit 2 if errors; --strict: warnings too)
  repair pending-change-on-ended-subscription [--apply] [--json]
                              cancel scheduled changes left on ended subscriptions (dry run without --apply)
  backup <file>               write a consistent copy of the database, as it is (it never upgrades it first)
  migrate [--status] [--json] apply pending migrations (all in one transaction); --status only lists them
                              (exit 2 when some are pending). Every other command also upgrades the database when it
                              opens it, except backup
  replay-credits [--reverse <payment id>|all --note <text>]
                              list (or reverse) balance credit left by the 0.1.0 replay bug

${CHANGE_HELP}
Environment: BILLKEEPER_DB, BILLKEEPER_API_KEY, BILLKEEPER_PORT, BILLKEEPER_HOST and the other settings in
docs/configuration.md. Running it in production: docs/operations.md.
The command line ships with a fake payment gateway; plug in a real PaymentGateway when embedding the library.
`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, c) => Math.max(...rows.map((r) => (r[c] ?? "").length))) ?? [];
  return rows.map((r) => r.map((cell, c) => cell.padEnd(widths[c] ?? 0)).join("  ").trimEnd()).join("\n");
}

function money(map: Record<string, number>): string {
  const parts = Object.entries(map).map(([c, v]) => formatAmount(v, c) + " " + c);
  return parts.length ? parts.join(", ") : "0";
}

/** Reads a date flag the way the API reads one: ISO-8601 with a zone, a real calendar date (BUG-52). */
function date(arg: string | undefined, name: string, fallback: number): number {
  if (arg === undefined) return fallback;
  try {
    return parseTimestamp(arg, `--${name}`);
  } catch {
    throw new Error(`not a date: ${arg}`);
  }
}

/** Every item of a paged list, page by page (BUG-54). */
function all<T>(page: (after: string | null) => Page<T>): T[] {
  const items: T[] = [];
  let after: string | null = null;
  do {
    const p = page(after);
    items.push(...p.items);
    after = p.next;
  } while (after !== null);
  return items;
}

const COMMANDS = [
  "serve", "run", "overview", "mrr", "aging", "revenue", "invoices", "invoice", "customers", "events", "verify", "repair",
  "backup", "migrate", "replay-credits", "forecast", ...CHANGE_COMMANDS,
] as const;

export async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(HELP);
    return command ? 0 : 1;
  }
  const json = args.includes("--json");
  const err = (s: string): void => void process.stderr.write(terminalSafe(s) + "\n");
  const fail = (e: unknown): number => {
    const message = isBillingError(e) ? e.message : e instanceof Error ? e.message : String(e);
    const code = isBillingError(e) ? e.code : "error";
    err(json ? JSON.stringify({ error: { code, message } }) : `error: ${isBillingError(e) ? `${code}: ` : ""}${message}`);
    return 1;
  };
  // An unknown command is refused before anything is opened: a typo must not create an empty database file.
  if (!(COMMANDS as readonly string[]).includes(command)) {
    if (json) err(JSON.stringify({ error: { code: "usage", message: `unknown command: ${command.slice(0, 100)}` } }));
    else process.stderr.write(terminalSafe(`unknown command: ${command.slice(0, 100)}`) + `\n\n${HELP}`);
    return 1;
  }
  let config: ReturnType<typeof loadConfig>;
  let store: Store;
  try {
    config = loadConfig();
    // A backup must be possible before an upgrade, and `migrate` decides itself what to apply: neither upgrades on open.
    const asItIs = command === "backup" || command === "migrate";
    if (asItIs && config.dbPath !== ":memory:" && !existsSync(config.dbPath)) throw new Error(`there is no database at ${config.dbPath}`);
    store = Store.open(config.dbPath, { busyTimeoutMs: config.busyTimeoutMs, migrate: !asItIs });
  } catch (e) {
    // A bad setting or a database that cannot be opened is an error message, not a stack trace.
    return fail(e);
  }
  const billing = new Billing(store, new FakeGateway(), new SystemClock(), {
    invoicePrefix: config.invoicePrefix,
    dueDays: config.dueDays,
    sellerName: config.sellerName,
    logger: config.log ? jsonLogger() : silentLogger,
  });
  const out = (s: string): void => void process.stdout.write(terminalSafe(s) + "\n");
  // Any command that opens an older database upgrades it: say so (on stderr, so its own output is unchanged).
  const upgraded = store.db.migration;
  if (upgraded && upgraded.from > 0 && upgraded.applied.length > 0 && !json) {
    err(`note: upgraded the database from schema version ${upgraded.from} to ${upgraded.to} (${upgraded.applied.map((a) => `${a.version} ${a.name}`).join(", ")})`);
  }
  if (command === "forecast") {
    try {
      return runForecastCommand(billing, args, out, err);
    } finally {
      store.close();
    }
  }
  if ((CHANGE_COMMANDS as readonly string[]).includes(command)) {
    try {
      return await runChangeCommand(billing, command as (typeof CHANGE_COMMANDS)[number], args, out, err);
    } finally {
      store.close();
    }
  }
  try {
    switch (command) {
      case "verify": {
        // Exit 0: no errors (warnings are printed); 2: errors found, or warnings with --strict; 1: bad usage.
        const unknown = args.filter((a) => a !== "--json" && a !== "--strict");
        if (unknown.length > 0) throw new Error(`usage: billkeeper verify [--json] [--strict] (unknown: ${unknown.join(" ")})`);
        const rep = verifyIntegrity(billing.ctx);
        const strict = args.includes("--strict");
        const failed = !rep.ok || (strict && rep.findings.length > 0);
        if (args.includes("--json")) {
          out(JSON.stringify({ ...rep, strict, findings: rep.findings.map((f) => ({ ...f, action: ADVICE[f.check]?.action ?? null, repair: ADVICE[f.check]?.repair === true ? `billkeeper repair ${f.check}` : null })) }, null, 2));
          return failed ? 2 : 0;
        }
        out(`checked ${rep.checked.customers} customers, ${rep.checked.invoices} invoices, ${rep.checked.subscriptions} subscriptions, ${rep.checked.payments} payments`);
        for (const f of rep.findings) {
          out(`${f.severity.toUpperCase()} [${f.check}] ${f.subject}: ${f.message}`);
          const advice = ADVICE[f.check];
          if (advice) out(`  what to do: ${advice.action}`);
        }
        out(rep.ok ? "OK" : "PROBLEMS FOUND");
        if (failed) return 2;
        break;
      }
      case "repair": {
        // The one automatic repair: pending changes on ended subscriptions can never apply. Dry run unless --apply.
        const check = args[0];
        if (check !== "pending-change-on-ended-subscription") {
          const message = `no automatic repair for ${check ?? "(none given)"}; the only one is: billkeeper repair pending-change-on-ended-subscription [--apply] [--json]. See docs/integrity.md for what to do about each finding.`;
          err(json ? JSON.stringify({ error: { code: "usage", message } }) : message);
          return 1;
        }
        const plan = repairPendingOnEnded(billing.ctx, args.includes("--apply"));
        if (args.includes("--json")) out(JSON.stringify(plan, null, 2));
        else {
          for (const c of plan.changes) out(`${plan.applied ? "canceled" : "would cancel"} ${c.changeId} of ${c.subscriptionId} (ended ${new Date(c.endedAt).toISOString()})`);
          out(plan.changes.length === 0 ? "nothing to repair" : plan.applied ? `canceled ${plan.changes.length} change(s)` : `${plan.changes.length} change(s) would be canceled; run again with --apply`);
        }
        break;
      }
      case "backup": {
        const file = args[0];
        // A leading "-" is an option typed by mistake (billkeeper backup --help), not a file to create.
        if (!file || file.startsWith("-") || args.length > 1) throw new Error("usage: billkeeper backup <file>");
        backupTo(store, file);
        out(`wrote ${file}`);
        break;
      }
      case "migrate": {
        // billkeeper migrate [--status] [--json]: --status only says what an upgrade would do.
        const unknown = args.filter((a) => a !== "--json" && a !== "--status");
        if (unknown.length > 0) throw new Error(`usage: billkeeper migrate [--status] [--json] (unknown: ${unknown.join(" ")})`);
        const status = store.db.migrationStatus();
        if (status.newer) throw new SchemaTooNewError(status.current, status.latest);
        if (args.includes("--status")) {
          if (json) out(JSON.stringify(status, null, 2));
          else {
            out(`schema version ${status.current}; this build knows up to ${status.latest}`);
            out(status.pending.length === 0 ? "up to date: nothing to apply" : `pending: ${status.pending.map((p) => `${p.version} (${p.name})`).join(", ")}; run billkeeper migrate to apply (back up first: billkeeper backup <file>)`);
          }
          // 0 when up to date, 2 when migrations are pending (like verify: something for the operator to do).
          return status.pending.length === 0 ? 0 : 2;
        }
        const r = store.db.upgrade();
        if (json) out(JSON.stringify(r, null, 2));
        else if (r.applied.length === 0) out(`schema version ${r.to}: already up to date, nothing to do`);
        else out(`upgraded from schema version ${r.from} to ${r.to}: applied ${r.applied.map((a) => `${a.version} (${a.name})`).join(", ")} in ${r.lockMs.toFixed(0)} ms`);
        break;
      }
      case "replay-credits": {
        const target = flag(args, "reverse");
        const found = findReplayCredits(billing.ctx);
        if (target === undefined) {
          const open = found.filter((f) => !f.reversed);
          out(table([
            ["payment record", "duplicate of", "invoice", "customer", "credited", "still on balance", "already used", "reversed"],
            ...found.map((f) => [f.duplicatePaymentId, f.originalPaymentId, f.invoiceNumber ?? f.invoiceId, f.customerId, formatAmount(f.credited, f.currency), formatAmount(f.recoverable, f.currency), formatAmount(f.alreadyUsed, f.currency), f.reversed ? "yes" : "no"]),
          ]));
          const byCurrency: Record<string, number> = {};
          for (const f of open) byCurrency[f.currency] = (byCurrency[f.currency] ?? 0) + f.recoverable;
          out(`${open.length} duplicate payment record(s); ${money(byCurrency)} can be taken back`);
          break;
        }
        const note = flag(args, "note");
        if (!note) throw new Error("--note <text> is required: it goes on the customer's balance history");
        const ids = target === "all" ? found.filter((f) => !f.reversed).map((f) => f.duplicatePaymentId) : [target];
        for (const id of ids) {
          const r = reverseReplayCredit(billing.ctx, id, note);
          const currency = store.requirePayment(id).currency;
          out(`reversed ${id}: took back ${formatAmount(r.recovered, currency)} ${currency}${r.alreadyUsed > 0 ? `; ${formatAmount(r.alreadyUsed, currency)} ${currency} had already paid later invoices and was left as it is` : ""}`);
        }
        break;
      }
      case "serve": {
        if (config.apiKey === "") throw new Error("set BILLKEEPER_API_KEY (at least 16 characters) before starting the server");
        const running = listen(billing, { ...config, apiKey: config.apiKey, allowPrivateWebhookHosts: config.allowPrivateWebhookHosts });
        try {
          await running.ready; // only claim to listen once the port is bound; a taken port is an error line (BUG-58)
        } catch (e) {
          await running.stop();
          const code = (e as NodeJS.ErrnoException).code;
          throw new Error(`cannot listen on ${config.host}:${config.port}: ${code === "EADDRINUSE" ? "the port is already in use" : code === "EACCES" ? "permission denied" : e instanceof Error ? e.message : String(e)}`);
        }
        out(`listening on http://${config.host}:${config.port}`);
        await new Promise<void>((resolve) => {
          const stop = (): void => void running.stop().then(resolve);
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
        break;
      }
      case "run": {
        const report = await billing.runDue();
        const sent = await dispatchDue(billing.ctx, { allowPrivateHosts: config.allowPrivateWebhookHosts });
        out(`processed ${report.processed} subscriptions, issued ${report.invoices} invoices, ${report.collected.length} collection attempts`);
        out(`webhooks: ${sent.delivered} delivered, ${sent.retrying} to retry, ${sent.dead} dead`);
        // Anything that needs a person goes to stderr, and the exit code says so (2, like verify), so cron and
        // monitoring notice a run that could not process everything.
        const chargeErrors = report.collected.filter((c) => c.outcome === "error");
        for (const e of report.errors) err(`error on ${e.subscriptionId}: ${e.message}`);
        for (const c of chargeErrors) err(`error on ${c.invoice.id}: ${c.message ?? "the charge could not be recorded"}`);
        if (report.errors.length > 0 || chargeErrors.length > 0) return 2;
        break;
      }
      case "overview": {
        const o = overview(billing.ctx);
        out(table([["status", "count"], ...Object.entries(o.subscriptionsByStatus).map(([k, v]) => [k, String(v)])]));
        out(`MRR: ${money(o.mrr)}`);
        out(`open invoices: ${o.openInvoices}`);
        break;
      }
      case "mrr": {
        const m = mrrReport(billing.ctx);
        out(table([["plan", "subscriptions", "MRR"], ...m.byPlan.map((p) => [p.name, String(p.subscriptions), formatAmount(p.mrr, p.currency) + " " + p.currency])]));
        out(`total MRR: ${money(m.mrr)}   ARR: ${money(m.arr)}`);
        break;
      }
      case "aging":
        out(table([["bucket", "invoices", "amount"], ...agingReport(billing.ctx, Date.now()).map((b) => [b.label, String(b.invoices), money(b.amount)])]));
        break;
      case "revenue": {
        const to = date(flag(args, "to"), "to", Date.now() + 1);
        const r = revenueReport(billing.ctx, date(flag(args, "from"), "from", to - 31 * 86_400_000), to);
        out(`invoices: ${r.invoices}\ninvoiced: ${money(r.invoiced)}\ncollected: ${money(r.collected)}\nrefunded: ${money(r.refunded)}\ntax: ${money(r.tax)}\ndiscounts: ${money(r.discounts)}`);
        break;
      }
      case "invoices": {
        const status = flag(args, "status") ?? null;
        const invoices = all((after) => (store as Store).listInvoices(status, 200, after));
        out(table([["number", "status", "customer", "total", "due"], ...invoices.map((i) => [i.number ?? i.id, i.status, i.customerId, formatAmount(i.total, i.currency) + " " + i.currency, formatAmount(i.amountDue - i.amountPaid, i.currency)])]));
        break;
      }
      case "invoice": {
        const key = args[0];
        if (!key) throw new Error("usage: billkeeper invoice <id|number>");
        const inv = store.findInvoiceByNumber(key) ?? store.requireInvoice(key);
        out(renderInvoiceText(inv, store.getCustomer(inv.customerId) ?? null, config.sellerName));
        break;
      }
      case "customers": {
        const customers = all((after) => (store as Store).listCustomers(200, after));
        out(table([["id", "email", "name", "balance"], ...customers.map((c) => [c.id, c.email, c.name, c.currency ? formatAmount(c.balance, c.currency) : "-"])]));
        break;
      }
      case "events": {
        const afterFlag = flag(args, "after") ?? "0";
        if (!/^\d{1,15}$/.test(afterFlag)) throw new ValidationError("--after must be an event number (a whole number, 0 or more)");
        let after = Number(afterFlag);
        for (let page = store.listEvents(after, 200); page.length > 0; page = store.listEvents(after, 200)) {
          for (const e of page) out(`${String(e.seq).padStart(6)}  ${new Date(e.createdAt).toISOString()}  ${e.type}  ${e.subject}`);
          after = (page.at(-1) as { seq: number }).seq;
        }
        break;
      }
    }
    return 0;
  } catch (e) {
    return fail(e);
  } finally {
    store.close();
  }
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
