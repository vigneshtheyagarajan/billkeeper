#!/usr/bin/env node
import { dispatchDue } from "../billing/dispatcher.js";
import { Billing } from "../billing/engine.js";
import { agingReport, mrrReport, overview, revenueReport } from "../billing/reports.js";
import { listen } from "../api/server.js";
import { verifyIntegrity } from "../billing/integrity.js";
import { backupTo } from "../storage/backup.js";
import { loadConfig } from "../config.js";
import { FakeGateway } from "../gateway/fake.js";
import { Store } from "../storage/store.js";
import { SystemClock } from "../util/clock.js";
import { isBillingError } from "../util/errors.js";
import { formatAmount } from "../core/money.js";
import { renderInvoiceText } from "../core/render.js";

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

function date(arg: string | undefined, fallback: number): number {
  if (arg === undefined) return fallback;
  const t = Date.parse(arg);
  if (!Number.isFinite(t)) throw new Error(`not a date: ${arg}`);
  return t;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(HELP);
    return command ? 0 : 1;
  }
  const config = loadConfig();
  const store = Store.open(config.dbPath);
  const billing = new Billing(store, new FakeGateway(), new SystemClock(), {
    invoicePrefix: config.invoicePrefix,
    dueDays: config.dueDays,
    sellerName: config.sellerName,
  });
  const out = (s: string): void => void process.stdout.write(s + "\n");
  try {
    switch (command) {
      case "verify": {
        const rep = verifyIntegrity(billing.ctx);
        out(`checked ${rep.checked.customers} customers, ${rep.checked.invoices} invoices, ${rep.checked.subscriptions} subscriptions, ${rep.checked.payments} payments`);
        for (const f of rep.findings) out(`${f.severity.toUpperCase()} [${f.check}] ${f.subject}: ${f.message}`);
        out(rep.ok ? "OK" : "PROBLEMS FOUND");
        if (!rep.ok) return 2;
        break;
      }
      case "backup": {
        const file = args[0];
        if (!file) throw new Error("usage: billkeeper backup <file>");
        backupTo(store, file);
        out(`wrote ${file}`);
        break;
      }
      case "migrate":
        out(`schema version ${store.db.schemaVersion()}`);
        break;
      case "serve": {
        if (config.apiKey === "") throw new Error("set BILLKEEPER_API_KEY (at least 16 characters) before starting the server");
        const running = listen(billing, { ...config, apiKey: config.apiKey, allowPrivateWebhookHosts: config.allowPrivateWebhookHosts });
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
        for (const e of report.errors) out(`error on ${e.subscriptionId}: ${e.message}`);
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
        const to = date(flag(args, "to"), Date.now() + 1);
        const r = revenueReport(billing.ctx, date(flag(args, "from"), to - 31 * 86_400_000), to);
        out(`invoices: ${r.invoices}\ninvoiced: ${money(r.invoiced)}\ncollected: ${money(r.collected)}\nrefunded: ${money(r.refunded)}\ntax: ${money(r.tax)}\ndiscounts: ${money(r.discounts)}`);
        break;
      }
      case "invoices": {
        const page = store.listInvoices(flag(args, "status") ?? null, 200, null);
        out(table([["number", "status", "customer", "total", "due"], ...page.items.map((i) => [i.number ?? i.id, i.status, i.customerId, formatAmount(i.total, i.currency) + " " + i.currency, formatAmount(i.amountDue - i.amountPaid, i.currency)])]));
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
        const page = store.listCustomers(200, null);
        out(table([["id", "email", "name", "balance"], ...page.items.map((c) => [c.id, c.email, c.name, c.currency ? formatAmount(c.balance, c.currency) : "-"])]));
        break;
      }
      case "events": {
        for (const e of store.listEvents(Number(flag(args, "after") ?? 0), 200)) out(`${String(e.seq).padStart(6)}  ${new Date(e.createdAt).toISOString()}  ${e.type}  ${e.subject}`);
        break;
      }
      default:
        process.stderr.write(`unknown command: ${command}\n\n${HELP}`);
        return 1;
    }
    return 0;
  } catch (e) {
    process.stderr.write(`error: ${isBillingError(e) ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  } finally {
    store.close();
  }
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
