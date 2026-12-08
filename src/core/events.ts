/** Everything that happens to billing objects is recorded as an event, in the same transaction as the change. */
export const EVENT_TYPES = [
  "customer.created",
  "customer.updated",
  "customer.deleted",
  "customer.balance_adjusted",
  "plan.created",
  "plan.updated",
  "coupon.created",
  "coupon.deactivated",
  "tax_rate.created",
  "subscription.created",
  "subscription.trial_ended",
  "subscription.renewed",
  "subscription.plan_changed",
  "subscription.quantity_changed",
  "subscription.paused",
  "subscription.resumed",
  "subscription.cancel_scheduled",
  "subscription.cancel_unscheduled",
  "subscription.canceled",
  "subscription.past_due",
  "subscription.unpaid",
  "subscription.reactivated",
  "subscription.coupon_applied",
  "subscription.coupon_removed",
  "subscription.change_scheduled",
  "subscription.scheduled_change_applied",
  "subscription.scheduled_change_skipped",
  "subscription.scheduled_change_canceled",
  "invoice.created",
  "invoice.finalized",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.voided",
  "invoice.uncollectible",
  "payment.succeeded",
  "payment.failed",
  "payment.duplicate_reversed",
  "refund.created",
  "credit_note.created",
  "usage.recorded",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export interface DomainEvent {
  readonly id: string;
  /** Position in the event log. Assigned by the store; strictly increasing. 0 before it is stored. */
  readonly seq: number;
  readonly type: EventType;
  /** The id of the object the event is about (a customer, subscription or invoice id). */
  readonly subject: string;
  readonly customerId: string | null;
  readonly data: Record<string, unknown>;
  readonly createdAt: number;
}

export type NewEvent = Omit<DomainEvent, "id" | "seq">;

export function isEventType(v: unknown): v is EventType {
  return typeof v === "string" && (EVENT_TYPES as readonly string[]).includes(v);
}

export function event(type: EventType, subject: string, customerId: string | null, data: Record<string, unknown>, createdAt: number): NewEvent {
  return { type, subject, customerId, data, createdAt };
}

/** True when `type` matches `pattern`: an exact type, "invoice.*" for a family, or "*" for everything. */
export function matchesPattern(type: string, pattern: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith(".*")) return type.startsWith(pattern.slice(0, -1));
  return type === pattern;
}
