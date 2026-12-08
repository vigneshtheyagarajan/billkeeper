import type { Clock } from "../util/clock.js";
import { DAY } from "../util/clock.js";
import { idFor } from "../util/ids.js";
import { type Logger, silentLogger } from "../util/log.js";
import { type DomainEvent, type EventType, event, matchesPattern } from "../core/events.js";
import type { PaymentGateway } from "../gateway/gateway.js";
import type { Delivery } from "../core/webhooks.js";
import type { Store } from "../storage/store.js";

/** The fourth argument of `new Billing(...)`: every field is optional there (DEFAULT_OPTIONS fills the rest). */
export interface BillingOptions {
  /** Prefix of invoice numbers, e.g. "INV" gives INV-2026-000001. */
  readonly invoicePrefix: string;
  /** Days between an invoice being issued and it being due. */
  readonly dueDays: number;
  readonly sellerName: string;
  /** Where operational log lines go (one per applied scheduled change). Silent unless given; the CLI logs to stderr. */
  readonly logger: Logger;
}

export const DEFAULT_OPTIONS: BillingOptions = { invoicePrefix: "INV", dueDays: 14, sellerName: "Billkeeper", logger: silentLogger };

export interface Ctx {
  readonly store: Store;
  readonly gateway: PaymentGateway;
  readonly clock: Clock;
  readonly options: BillingOptions;
}

export function dueInMs(ctx: Ctx): number {
  return ctx.options.dueDays * DAY;
}

/**
 * Record an event and queue a delivery for every active webhook that wants it. Must run inside the same transaction as
 * the change it describes, so an event exists if and only if the change was committed.
 */
export function emit(ctx: Ctx, type: EventType, subject: string, customerId: string | null, data: Record<string, unknown> = {}): DomainEvent {
  const now = ctx.clock.now();
  const stored = ctx.store.appendEvent(event(type, subject, customerId, data, now));
  for (const hook of ctx.store.listWebhooks(true)) {
    if (!hook.events.some((p) => matchesPattern(type, p))) continue;
    const delivery: Delivery = {
      id: idFor("delivery"),
      webhookId: hook.id,
      eventSeq: stored.seq,
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
      lastStatusCode: null,
      lastError: null,
      createdAt: now,
      deliveredAt: null,
    };
    ctx.store.insertDelivery(delivery);
  }
  return stored;
}
