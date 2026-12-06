import type { Ctx } from "./context.js";
import { mrrReport } from "./reports.js";

interface Sample {
  readonly name: string;
  readonly help: string;
  readonly type: "gauge" | "counter";
  readonly values: Array<{ labels?: Record<string, string>; value: number }>;
}

function label(l: Record<string, string> | undefined): string {
  if (!l || Object.keys(l).length === 0) return "";
  return "{" + Object.entries(l).map(([k, v]) => `${k}="${v.replace(/[\\"\n]/g, (c) => (c === "\n" ? "\\n" : "\\" + c))}"`).join(",") + "}";
}

/** Operational numbers in the Prometheus text format: backlog sizes, subscription counts, delivery health and MRR. */
export function collectMetrics(ctx: Ctx): string {
  const now = ctx.clock.now();
  const byStatus = ctx.store.countSubscriptionsByStatus();
  const mrr = mrrReport(ctx).mrr;
  const dueSubs = ctx.store.dueSubscriptions(now, 100_000).length;
  const retry = ctx.store.invoicesDueForRetry(now, 100_000).length;
  const unattempted = ctx.store.unattemptedInvoices(100_000).length;
  const deliveries = ctx.store.dueDeliveries(now, 100_000).length;
  const samples: Sample[] = [
    { name: "billkeeper_subscriptions", help: "Subscriptions by status", type: "gauge", values: Object.entries(byStatus).map(([status, value]) => ({ labels: { status }, value })) },
    { name: "billkeeper_mrr_minor_units", help: "Monthly recurring revenue by currency, in minor units", type: "gauge", values: Object.entries(mrr).map(([currency, value]) => ({ labels: { currency }, value })) },
    { name: "billkeeper_due_subscriptions", help: "Subscriptions waiting for a billing run", type: "gauge", values: [{ value: dueSubs }] },
    { name: "billkeeper_invoices_awaiting_charge", help: "Open invoices never charged", type: "gauge", values: [{ value: unattempted }] },
    { name: "billkeeper_invoices_due_for_retry", help: "Open invoices whose retry time has come", type: "gauge", values: [{ value: retry }] },
    { name: "billkeeper_webhook_deliveries_due", help: "Webhook deliveries ready to send", type: "gauge", values: [{ value: deliveries }] },
    { name: "billkeeper_events_total", help: "Events recorded since the database was created", type: "counter", values: [{ value: ctx.store.lastEventSeq() }] },
    { name: "billkeeper_schema_version", help: "Applied migration version", type: "gauge", values: [{ value: ctx.store.db.schemaVersion() }] },
  ];
  const out: string[] = [];
  for (const s of samples) {
    out.push(`# HELP ${s.name} ${s.help}`, `# TYPE ${s.name} ${s.type}`);
    if (s.values.length === 0) out.push(`${s.name} 0`);
    for (const v of s.values) out.push(`${s.name}${label(v.labels)} ${v.value}`);
  }
  return out.join("\n") + "\n";
}
