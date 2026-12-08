import type { Ctx } from "./context.js";
import { StateError } from "../util/errors.js";
import { mrrContribution } from "../core/forecast.js";
import { mrrOnly } from "./reports.js";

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

/**
 * The MRR gauge. Prometheus values are floating point anyway, so when a total is too large for the exact report the
 * gauge still shows it (rounded as a float) rather than failing the whole scrape.
 */
function mrrForMetrics(ctx: Ctx): Record<string, number> {
  try {
    return mrrOnly(ctx).mrr;
  } catch (e) {
    if (!(e instanceof StateError)) throw e;
    const plans = new Map(ctx.store.listPlans().map((p) => [p.id, p]));
    const out: Record<string, number> = {};
    for (let after: string | null = null; ; ) {
      const page = ctx.store.listSubscriptions(null, 500, after);
      for (const s of page.items) {
        const c = mrrContribution(s, plans.get(s.planId));
        if (c) out[c.currency] = (out[c.currency] ?? 0) + c.amount;
      }
      if (page.next === null) break;
      after = page.next;
    }
    return out;
  }
}

/** Operational numbers in the Prometheus text format: backlog sizes, subscription counts, delivery health and MRR. */
export function collectMetrics(ctx: Ctx): string {
  const now = ctx.clock.now();
  const byStatus = ctx.store.countSubscriptionsByStatus();
  const mrr = mrrForMetrics(ctx);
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
    ...deliveryHealthSamples(ctx),
    ...scheduledChangeSamples(ctx),
  ];
  const out: string[] = [];
  for (const s of samples) {
    out.push(`# HELP ${s.name} ${s.help}`, `# TYPE ${s.name} ${s.type}`);
    if (s.values.length === 0) out.push(`${s.name} 0`);
    for (const v of s.values) out.push(`${s.name}${label(v.labels)} ${v.value}`);
  }
  return out.join("\n") + "\n";
}

/**
 * A webhook endpoint that fails: deliveries waiting for a retry, and deliveries given up on. The "due" gauge above
 * only counts deliveries whose time has come, so a failing endpoint barely shows there (each delivery waits minutes
 * to hours between attempts). Present once the database has a delivery at all, like the scheduled-change families.
 */
function deliveryHealthSamples(ctx: Ctx): Sample[] {
  const r = ctx.store.db.get(
    "SELECT COUNT(*) AS total, COALESCE(SUM(status = 'pending' AND json_extract(data, '$.attempts') > 0), 0) AS retrying, COALESCE(SUM(status = 'dead'), 0) AS dead FROM deliveries",
  );
  if (!r || Number(r["total"]) === 0) return [];
  return [
    { name: "billkeeper_webhook_deliveries_retrying", help: "Webhook deliveries that failed at least once and wait for their next attempt", type: "gauge", values: [{ value: Number(r["retrying"]) }] },
    { name: "billkeeper_webhook_deliveries_dead", help: "Webhook deliveries given up after their last attempt", type: "gauge", values: [{ value: Number(r["dead"]) }] },
  ];
}

const CANCEL_CAUSES = ["requested", "superseded", "subscription_ended", "renewal_moved"];

const SCHEDULE_EVENT_LABEL: Record<string, string> = {
  "subscription.change_scheduled": "scheduled",
  "subscription.scheduled_change_applied": "applied",
  "subscription.scheduled_change_skipped": "skipped",
  "subscription.scheduled_change_canceled": "canceled",
};

/**
 * Scheduled changes: counters taken from the event log (append-only, so they only go up, across restarts too) and the
 * number pending. Like a labeled counter in the Prometheus client libraries, the families appear once there is
 * something to count: a database that never had a scheduled change shows none of them.
 */
function scheduledChangeSamples(ctx: Ctx): Sample[] {
  const byEvent = new Map<string, number>();
  for (const r of ctx.store.db.all(`SELECT type, COUNT(*) AS n FROM events WHERE type IN (${Object.keys(SCHEDULE_EVENT_LABEL).map(() => "?").join(", ")}) GROUP BY type`, ...Object.keys(SCHEDULE_EVENT_LABEL))) {
    byEvent.set(SCHEDULE_EVENT_LABEL[String(r["type"])] as string, Number(r["n"]));
  }
  if (byEvent.size === 0) return [];
  const causes = ctx.store.db.all(
    "SELECT COALESCE(json_extract(data, '$.cause'), 'unknown') AS cause, COUNT(*) AS n FROM events WHERE type = 'subscription.scheduled_change_canceled' GROUP BY cause ORDER BY cause",
  );
  const pending = Number(ctx.store.db.get("SELECT COUNT(*) AS n FROM scheduled_changes WHERE status = 'pending'")?.["n"] ?? 0);
  return [
    {
      name: "billkeeper_scheduled_changes_total",
      help: "Scheduled changes by what happened to them: scheduled, applied, skipped, canceled",
      type: "counter",
      values: ["scheduled", "applied", "skipped", "canceled"].map((event) => ({ labels: { event }, value: byEvent.get(event) ?? 0 })),
    },
    {
      name: "billkeeper_scheduled_changes_canceled_total",
      help: "Canceled scheduled changes by cause: requested, superseded, subscription_ended, renewal_moved",
      type: "counter",
      // Every known cause, at 0 until it happens, so no series appears or vanishes between two scrapes.
      values: [...new Set([...CANCEL_CAUSES, ...causes.map((r) => String(r["cause"]))])].map((cause) => ({
        labels: { cause },
        value: Number(causes.find((r) => String(r["cause"]) === cause)?.["n"] ?? 0),
      })),
    },
    { name: "billkeeper_scheduled_changes_pending", help: "Scheduled changes waiting for their date", type: "gauge", values: [{ value: pending }] },
  ];
}

