import { NotFoundError, ValidationError } from "../util/errors.js";
import { parseStrictTimestamp } from "../util/validate.js";
import { SCHEDULED_CHANGE_STATUSES, type ScheduledChange, type ScheduledChangeStatus } from "../core/schedule.js";
import type { Subscription } from "../core/subscription.js";
import type { ChangeFilter } from "../storage/store.js";
import type { Ctx } from "./context.js";

/**
 * What the HTTP API and the command line share for scheduled changes: the public view of a change, the list query
 * (filters, limit, cursor) and its page. Both call these, so the same request gives the same answer either way.
 */

export const CHANGE_KINDS = ["plan", "quantity", "coupon", "cancel"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

/** A scheduled change as the API and the CLI show it: the stored change plus what it does and where it lands. */
export interface ChangeView extends Omit<ScheduledChange, "alignedToRenewal"> {
  readonly alignedToRenewal: boolean;
  readonly kinds: readonly ChangeKind[];
  /** Pending changes only: true when effectiveAt is exactly the current period end, so nothing is prorated. */
  readonly landsOnRenewal: boolean | null;
}

export function kindsOf(c: ScheduledChange): ChangeKind[] {
  if (c.action.type === "cancel") return ["cancel"];
  const out: ChangeKind[] = [];
  if (c.action.planId !== null) out.push("plan");
  if (c.action.quantity !== null) out.push("quantity");
  if (c.action.coupon !== null) out.push("coupon");
  return out;
}

export function viewOf(c: ScheduledChange, sub: Subscription): ChangeView {
  return {
    id: c.id,
    subscriptionId: c.subscriptionId,
    effectiveAt: c.effectiveAt,
    action: c.action,
    alignedToRenewal: c.alignedToRenewal === true,
    status: c.status,
    note: c.note,
    createdAt: c.createdAt,
    settledAt: c.settledAt,
    kinds: kindsOf(c),
    landsOnRenewal: c.status === "pending" ? c.effectiveAt === sub.currentPeriodEnd && sub.status !== "paused" && sub.status !== "canceled" : null,
  };
}

export interface ChangeQuery {
  readonly filter: ChangeFilter;
  readonly limit: number;
  readonly after: { readonly effectiveAt: number; readonly id: string } | null;
}

export const CHANGE_QUERY_PARAMS = ["status", "kind", "from", "to", "limit", "after"] as const;

/** Read and check the list query. `get` returns a parameter's raw value or null; `names` are all the names given. */
export function parseChangeQuery(get: (name: string) => string | null, names: readonly string[]): ChangeQuery {
  const unknown = names.filter((n) => !(CHANGE_QUERY_PARAMS as readonly string[]).includes(n));
  if (unknown.length > 0) throw new ValidationError(`unknown query parameter${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`, { unknown, allowed: [...CHANGE_QUERY_PARAMS] });
  const list = <T extends string>(name: string, values: readonly T[]): T[] | null => {
    const raw = get(name);
    if (raw === null) return null;
    const parts = raw.split(",").map((x) => x.trim()).filter((x) => x !== "");
    const bad = parts.filter((x) => !(values as readonly string[]).includes(x));
    if (parts.length === 0 || bad.length > 0) throw new ValidationError(`${name} must be one or more of ${values.join(", ")}, separated by commas`, { given: raw.slice(0, 100) });
    return [...new Set(parts)] as T[];
  };
  const time = (name: string): number | null => {
    const raw = get(name);
    if (raw === null) return null;
    return parseStrictTimestamp(/^\d+$/.test(raw) ? Number(raw) : raw, name);
  };
  const from = time("from");
  const to = time("to");
  if (from !== null && to !== null && from >= to) throw new ValidationError("from must be before to");
  const rawLimit = get("limit");
  const limit = rawLimit === null ? 50 : Number(rawLimit);
  if (!/^\d+$/.test(rawLimit ?? "50") || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new ValidationError("limit must be a whole number from 1 to 200");
  const rawAfter = get("after");
  return {
    filter: { statuses: list<ScheduledChangeStatus>("status", SCHEDULED_CHANGE_STATUSES), from, to, kinds: list<ChangeKind>("kind", CHANGE_KINDS) },
    limit,
    after: rawAfter === null ? null : decodeCursor(rawAfter),
  };
}

/** An opaque cursor for the position (effectiveAt, id) of the last row of a page. */
export function encodeCursor(c: ScheduledChange): string {
  return Buffer.from(`${c.effectiveAt}.${c.id}`, "utf8").toString("base64url");
}

function decodeCursor(raw: string): { effectiveAt: number; id: string } {
  const text = raw.length <= 200 && /^[A-Za-z0-9_-]+$/.test(raw) ? Buffer.from(raw, "base64url").toString("utf8") : "";
  const m = /^(\d{1,16})\.(sch_[0-9a-z]{16})$/.exec(text);
  if (!m) throw new ValidationError("after is not a cursor this API gave out; use the next value of a previous page");
  return { effectiveAt: Number(m[1]), id: m[2] as string };
}

export interface ChangePage {
  readonly items: ChangeView[];
  readonly next: string | null;
}

export function listChanges(ctx: Ctx, subscriptionId: string, q: ChangeQuery): ChangePage {
  const sub = ctx.store.requireSubscription(subscriptionId);
  const page = ctx.store.pageScheduledChanges(sub.id, q.filter, q.limit, q.after);
  const last = page.items[page.items.length - 1];
  return { items: page.items.map((c) => viewOf(c, sub)), next: page.more && last ? encodeCursor(last) : null };
}

/** One change of this subscription; a change of another subscription is "not found", never shown. */
export function getChange(ctx: Ctx, subscriptionId: string, changeId: string): ChangeView {
  const sub = ctx.store.requireSubscription(subscriptionId);
  const c = ctx.store.getScheduledChange(changeId);
  if (!c || c.subscriptionId !== sub.id) throw new NotFoundError("scheduled change", changeId);
  return viewOf(c, sub);
}

export function viewById(ctx: Ctx, change: ScheduledChange): ChangeView {
  return viewOf(change, ctx.store.requireSubscription(change.subscriptionId));
}
