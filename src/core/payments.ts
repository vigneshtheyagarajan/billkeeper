import { ValidationError } from "../util/errors.js";
import { fieldsOf, optBool, optString, reqInt, reqString } from "../util/validate.js";

/**
 * "duplicate": a second record of a gateway charge that was already recorded (left by the 0.1.0 replay bug and marked
 * by `billkeeper replay-credits --reverse`). It counts nowhere: not as money received, not as refundable.
 */
export type PaymentStatus = "succeeded" | "failed" | "duplicate";

export interface Payment {
  readonly id: string;
  readonly invoiceId: string;
  readonly customerId: string;
  readonly amount: number;
  readonly currency: string;
  readonly status: PaymentStatus;
  /** The gateway's own reference for the charge (empty when the gateway never saw it). */
  readonly gatewayRef: string;
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
  /** Total refunded so far, in minor units. */
  readonly refunded: number;
  readonly attempt: number;
  readonly createdAt: number;
}

export interface Refund {
  readonly id: string;
  readonly paymentId: string;
  readonly invoiceId: string;
  readonly customerId: string;
  readonly amount: number;
  readonly currency: string;
  readonly reason: string | null;
  readonly gatewayRef: string;
  readonly createdAt: number;
}

export type CreditNoteKind = "refund" | "balance";

/** A credit note records money given back to a customer, either to the card or as account credit. */
export interface CreditNote {
  readonly id: string;
  readonly number: string;
  readonly invoiceId: string;
  readonly customerId: string;
  readonly amount: number;
  readonly currency: string;
  readonly kind: CreditNoteKind;
  readonly reason: string | null;
  readonly createdAt: number;
}

export function refundable(p: Payment): number {
  return p.status === "succeeded" ? p.amount - p.refunded : 0;
}

export function applyRefund(p: Payment, amount: number): Payment {
  if (!Number.isInteger(amount) || amount <= 0) throw new ValidationError("a refund must be a positive whole number of minor units");
  if (amount > refundable(p)) throw new ValidationError("refund is more than what is left to refund", { refundable: refundable(p), amount });
  return { ...p, refunded: p.refunded + amount };
}

export interface RefundInput {
  readonly paymentId: string;
  /** Minor units. When omitted the whole remaining amount is refunded. */
  readonly amount: number | null;
  readonly reason: string | null;
  /** Put the money on the customer's balance instead of back on the card. */
  readonly toBalance: boolean;
}

export function parseRefundInput(body: unknown): RefundInput {
  const o = fieldsOf(body, ["paymentId", "amount", "reason", "toBalance"]);
  const amount = o["amount"] === undefined || o["amount"] === null ? null : reqInt(o, "amount", 1, 1_000_000_000_000);
  // A checked boolean: "true" or 1 must not silently mean "refund to the card" (BUG-9).
  const toBalance = optBool(o, "toBalance") ?? false;
  return { paymentId: reqString(o, "paymentId", 60), amount, reason: optString(o, "reason", 200) ?? null, toBalance };
}

export function formatCreditNoteNumber(year: number, sequence: number): string {
  return `CN-${year}-${String(sequence).padStart(6, "0")}`;
}
