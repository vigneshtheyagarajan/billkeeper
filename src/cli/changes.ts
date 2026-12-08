import { type ChangeView, getChange, listChanges, parseChangeQuery, viewById } from "../billing/change-api.js";
import type { Billing } from "../billing/engine.js";
import type { Invoice } from "../core/invoice.js";
import { formatAmount } from "../core/money.js";
import { renderInvoiceText } from "../core/render.js";
import { isBillingError } from "../util/errors.js";

/**
 * Command-line access to scheduled changes: schedule, changes (list), change (read), unschedule (cancel) and upcoming
 * (the next-invoice preview). They call the same functions as the HTTP API, so a request gives the same answer either
 * way. With --json they print the same JSON the API returns; errors then go to stderr as {"error": {...}}.
 *
 * Exit codes: 0 done, 1 bad usage or invalid input, 3 not found, 4 refused (conflict or state), 5 anything else.
 */

export const CHANGE_COMMANDS = ["schedule", "changes", "change", "unschedule", "upcoming"] as const;

export const CHANGE_HELP = `
Scheduled changes (exit codes: 0 done, 1 bad usage or input, 3 not found, 4 refused, 5 other; --json for JSON)
  schedule <subscription> (--at <time> | --at-period-end) [--plan <id>] [--quantity <n>] [--coupon <code> | --remove-coupon]
           [--proration create_prorations|none|always_invoice] [--cancel [--reason <text>] [--credit-unused]]
                              schedule a change; <time> is ISO-8601, epoch ms, or +30s, +10m, +2h, +3d from now
  changes <subscription> [--status s,..] [--kind plan,quantity,coupon,cancel] [--from <time>] [--to <time>]
          [--limit <n>] [--after <cursor>]
                              list a subscription's scheduled changes by effective date
  change <subscription> <change id>      show one scheduled change
  unschedule <subscription> <change id>  withdraw a pending scheduled change
  upcoming <subscription>                the next invoice the billing run will issue, scheduled changes included
`;

const VALUE_FLAGS = ["at", "plan", "quantity", "coupon", "proration", "reason", "status", "kind", "from", "to", "limit", "after"];
const BOOL_FLAGS = ["at-period-end", "remove-coupon", "cancel", "credit-unused", "json"];

class Usage extends Error {}

/** Split argv into positional arguments and --flags, refusing flags this command does not know. */
function parseArgs(args: readonly string[], allowed: readonly string[]): { positional: string[]; flags: Map<string, string | true> } {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const name = a.slice(2);
    if (!allowed.includes(name) || (!VALUE_FLAGS.includes(name) && !BOOL_FLAGS.includes(name))) throw new Usage(`unknown option --${name}`);
    if (flags.has(name)) throw new Usage(`--${name} is given more than once`);
    if (BOOL_FLAGS.includes(name)) flags.set(name, true);
    else {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Usage(`--${name} needs a value`);
      flags.set(name, v);
      i++;
    }
  }
  return { positional, flags };
}

/** ISO-8601, epoch milliseconds, or +<n>s|m|h|d from now. */
function parseWhen(raw: string, now: number): number | string {
  const rel = /^\+(\d{1,9})([smhd])$/.exec(raw);
  if (rel) return now + Number(rel[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[rel[2] as "s" | "m" | "h" | "d"];
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
}

export async function runChangeCommand(billing: Billing, command: (typeof CHANGE_COMMANDS)[number], args: readonly string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const json = args.includes("--json");
  try {
    switch (command) {
      case "schedule": {
        const { positional, flags } = parseArgs(args, ["at", "at-period-end", "plan", "quantity", "coupon", "remove-coupon", "proration", "cancel", "reason", "credit-unused", "json"]);
        const [sub] = need(positional, 1, "schedule <subscription> (--at <time> | --at-period-end) ...");
        const body: Record<string, unknown> = {};
        const at = flags.get("at");
        if (typeof at === "string") body["effectiveAt"] = parseWhen(at, billing.clock.now());
        if (flags.has("at-period-end")) body["atPeriodEnd"] = true;
        if (typeof flags.get("plan") === "string") body["planId"] = flags.get("plan");
        const q = flags.get("quantity");
        if (typeof q === "string") {
          if (!/^-?\d+$/.test(q)) throw new Usage("--quantity must be a whole number");
          body["quantity"] = Number(q);
        }
        if (typeof flags.get("coupon") === "string") body["couponCode"] = flags.get("coupon");
        if (flags.has("remove-coupon")) body["removeCoupon"] = true;
        if (typeof flags.get("proration") === "string") body["prorationBehavior"] = flags.get("proration");
        if (flags.has("cancel")) body["cancel"] = true;
        if (typeof flags.get("reason") === "string") body["reason"] = flags.get("reason");
        if (flags.has("credit-unused")) body["creditUnused"] = true;
        const view = viewById(billing.ctx, billing.scheduleChange(sub, body));
        out(json ? JSON.stringify(view, null, 2) : `scheduled ${view.id} for ${iso(view.effectiveAt)}${view.landsOnRenewal ? " (on the renewal: nothing is prorated)" : ""}: ${describe(view)}`);
        return 0;
      }
      case "changes": {
        const { positional, flags } = parseArgs(args, ["status", "kind", "from", "to", "limit", "after", "json"]);
        const [sub] = need(positional, 1, "changes <subscription> [--status ..] [--kind ..] [--from ..] [--to ..] [--limit n] [--after cursor]");
        const values = new Map<string, string>();
        for (const [k, v] of flags) if (typeof v === "string") values.set(k, k === "from" || k === "to" ? String(parseWhen(v, billing.clock.now())) : v);
        const page = listChanges(billing.ctx, sub, parseChangeQuery((n) => values.get(n) ?? null, [...values.keys()]));
        if (json) out(JSON.stringify(page, null, 2));
        else {
          if (page.items.length === 0) out("no scheduled changes");
          else out(table([["change", "effective", "status", "what", "note"], ...page.items.map((c) => [c.id, iso(c.effectiveAt), c.status, describe(c), c.note ?? ""])]));
          if (page.next) out(`more: --after ${page.next}`);
        }
        return 0;
      }
      case "change": {
        const { positional } = parseArgs(args, ["json"]);
        const [sub, id] = need(positional, 2, "change <subscription> <change id>");
        const view = getChange(billing.ctx, sub, id);
        out(json ? JSON.stringify(view, null, 2) : show(view));
        return 0;
      }
      case "unschedule": {
        const { positional } = parseArgs(args, ["json"]);
        const [sub, id] = need(positional, 2, "unschedule <subscription> <change id>");
        const view = viewById(billing.ctx, billing.cancelScheduledChange(sub, id));
        out(json ? JSON.stringify(view, null, 2) : `canceled ${view.id} (it was for ${iso(view.effectiveAt)}: ${describe(view)})`);
        return 0;
      }
      case "upcoming": {
        const { positional } = parseArgs(args, ["json"]);
        const [sub] = need(positional, 1, "upcoming <subscription>");
        const inv = billing.previewNextInvoice(sub);
        out(json ? JSON.stringify(inv, null, 2) : preview(billing, inv));
        return 0;
      }
    }
  } catch (e) {
    if (e instanceof Usage) {
      err(json ? JSON.stringify({ error: { code: "usage", message: e.message } }) : `error: ${e.message}\n${CHANGE_HELP}`);
      return 1;
    }
    if (isBillingError(e)) {
      const body = e.toJSON().error;
      err(json ? JSON.stringify({ error: body }) : `error: ${body.code}: ${body.message}`);
      return e.code === "validation_failed" ? 1 : e.code === "not_found" ? 3 : e.code === "conflict" || e.code === "invalid_state" ? 4 : 5;
    }
    err(json ? JSON.stringify({ error: { code: "internal_error", message: e instanceof Error ? e.message : String(e) } }) : `error: ${e instanceof Error ? e.message : String(e)}`);
    return 5;
  }
  return 1;
}

/** Exactly `n` positional arguments (checked), typed as a tuple so they can be destructured. */
function need(positional: string[], n: 1 | 2, usage: string): [string, string] {
  if (positional.length !== n) throw new Usage(`usage: billkeeper ${usage}`);
  return [positional[0] as string, (positional[1] ?? "") as string];
}

function iso(t: number): string {
  return new Date(t).toISOString();
}

/** "plan -> plan_x, quantity -> 3", "remove the coupon", "cancel (reason)". */
export function describe(c: ChangeView): string {
  const a = c.action;
  if (a.type === "cancel") return `cancel${a.reason ? ` (${a.reason})` : ""}${a.creditUnused ? ", crediting unused time" : ""}`;
  const parts: string[] = [];
  if (a.planId !== null) parts.push(`plan -> ${a.planId}`);
  if (a.quantity !== null) parts.push(`quantity -> ${a.quantity}`);
  if (a.coupon !== null) parts.push(a.coupon.type === "set" ? `coupon -> ${a.coupon.couponId}` : "remove the coupon");
  if (a.prorationBehavior !== "create_prorations") parts.push(`proration: ${a.prorationBehavior}`);
  return parts.join(", ");
}

function show(c: ChangeView): string {
  const rows: Array<[string, string]> = [
    ["change", c.id], ["subscription", c.subscriptionId], ["effective", iso(c.effectiveAt)], ["what", describe(c)], ["status", c.status],
    ["scheduled at period end", c.alignedToRenewal ? "yes" : "no"],
  ];
  if (c.landsOnRenewal !== null) rows.push(["lands on the renewal", c.landsOnRenewal ? "yes (nothing is prorated)" : "no (prorated if it changes the price)"]);
  if (c.note) rows.push(["note", c.note]);
  rows.push(["created", iso(c.createdAt)]);
  if (c.settledAt !== null) rows.push(["settled", iso(c.settledAt)]);
  return rows.map(([k, v]) => `${k.padEnd(26)}${v}`).join("\n");
}

function preview(billing: Billing, inv: Invoice): string {
  const customer = billing.store.getCustomer(inv.customerId) ?? null;
  const head = `upcoming invoice (a preview; nothing is stored), issued ${iso(inv.createdAt)}, total ${formatAmount(inv.total, inv.currency)} ${inv.currency}, due now ${formatAmount(inv.amountDue, inv.currency)} ${inv.currency}`;
  const shaped = [...new Set(inv.lines.map((l) => l.scheduledChangeId).filter((x): x is string => x !== undefined))];
  const foot = shaped.length > 0 ? `\nshaped by scheduled change${shaped.length > 1 ? "s" : ""}: ${shaped.join(", ")}` : "";
  return `${head}\n\n${renderInvoiceText(inv, customer, billing.ctx.options.sellerName)}${foot}`;
}

function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, c) => Math.max(...rows.map((r) => (r[c] ?? "").length))) ?? [];
  return rows.map((r) => r.map((cell, c) => cell.padEnd(widths[c] ?? 0)).join("  ").trimEnd()).join("\n");
}
