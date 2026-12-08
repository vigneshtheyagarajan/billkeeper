import { StateError } from "../util/errors.js";
import { silentLogger } from "../util/log.js";
import type { Invoice } from "../core/invoice.js";
import { MAX_PENDING_CHANGES } from "../core/schedule.js";
import { type Subscription, markPaid } from "../core/subscription.js";
import type { Ctx } from "./context.js";
import { recordManualPayment } from "./collect.js";
import { advanceOne, resumeInTx } from "./run.js";

/**
 * The upcoming-invoice preview. Instead of re-deriving what the run would do (and drifting from it), it runs the real
 * billing steps for this subscription, inside a transaction that is always rolled back: the clock is set to each time
 * the subscription is due (its `due_at`), one step at a time, exactly as a scheduler running on time would, until a
 * step issues the next period invoice. Scheduled changes, their prorations and the credit they create, coupons, tax,
 * the customer's balance, trials, resumes and the end of a term are therefore what the run will produce, provided
 * nothing else happens first (no new usage, payments, balance adjustments or changes).
 *
 * Being real steps, it takes the database write lock for the few milliseconds it runs; nothing it does is kept.
 */
export function previewNextInvoice(ctx: Ctx, subscriptionId: string): Invoice {
  const sub = ctx.store.requireSubscription(subscriptionId);
  if (sub.status === "canceled") throw new StateError("a canceled subscription has no next invoice", { id: sub.id });
  const now = ctx.clock.now();
  // A simulation: its clock is the future, and it logs nothing (nothing it does is real).
  const at = (t: number): Ctx => ({ ...ctx, clock: { now: () => t }, options: { ...ctx.options, logger: silentLogger } });
  let outcome: Outcome | undefined;
  try {
    ctx.store.tx(() => {
      const { store } = ctx;
      const known = new Set(store.listInvoicesForSubscription(sub.id).map((i) => i.id));
      // The next period invoice: the renewal (trial end, resume), or the one a re-anchoring change issues before it.
      // A subscription that ends gets only its final usage invoice, if anything. Numbers follow issue order.
      const next = (): Invoice | null => {
        const issued = store
          .listInvoicesForSubscription(sub.id)
          .filter((i) => !known.has(i.id))
          .sort((a, b) => String(a.number).localeCompare(String(b.number)));
        const period = issued.find((i) => i.periodStart !== null);
        if (period) return period;
        // It ended first (at the end of its term, or by a scheduled cancellation): its final usage invoice, if any.
        if (store.requireSubscription(sub.id).status !== "canceled") return null;
        return issued.filter((i) => i.lines.every((l) => l.kind === "usage")).at(-1) ?? null;
      };
      // A past-due or unpaid subscription is not renewed until it is paid: preview what it gets once it is, by paying
      // its outstanding invoices the way "mark paid" does (a credit for the unused part of a period depends on it).
      if (sub.status === "past_due" || sub.status === "unpaid") {
        for (const i of store.listInvoicesForSubscription(sub.id)) {
          if (i.status === "open" || i.status === "uncollectible") recordManualPayment(at(now), i.id, "preview");
        }
        const paid = store.requireSubscription(sub.id);
        if (paid.status === "past_due" || paid.status === "unpaid") store.updateSubscription(paid, markPaid(paid));
      }
      if (sub.status === "paused" && sub.resumesAt === null) {
        // Nothing is scheduled to resume it: preview a resume now.
        resumeInTx(at(now), sub.id);
        throw new Outcome(next(), store.requireSubscription(sub.id));
      }
      for (let step = 0; step < MAX_STEPS; step++) {
        const due = store.storedDueAt(sub.id);
        if (due === null || due === undefined) break;
        const done = advanceOne(at(Math.max(now, due)), sub.id);
        const found = next();
        const current = store.requireSubscription(sub.id);
        if (found !== null || current.status === "canceled" || !done.advanced) throw new Outcome(found, current);
      }
      throw new Outcome(null, store.requireSubscription(sub.id));
    });
  } catch (e) {
    if (!(e instanceof Outcome)) throw e;
    outcome = e;
  }
  if (!outcome) throw new Error("the preview did not run");
  if (outcome.invoice === null) {
    const ended = outcome.subscription.status === "canceled";
    throw new StateError(ended ? "the subscription ends before its next invoice and has nothing left to bill" : "there is no next invoice to preview", {
      id: sub.id,
      ...(ended ? { endsAt: outcome.subscription.endedAt } : {}),
    });
  }
  return { ...outcome.invoice, id: "preview", number: null, finalizedAt: null };
}

/** Enough steps for every pending change (at most MAX_PENDING_CHANGES) and the renewal after them. */
const MAX_STEPS = MAX_PENDING_CHANGES + 2;

/** Carries the result out of the transaction, which throwing it rolls back. */
class Outcome extends Error {
  constructor(
    readonly invoice: Invoice | null,
    readonly subscription: Subscription,
  ) {
    super("preview finished; rolling back");
  }
}
