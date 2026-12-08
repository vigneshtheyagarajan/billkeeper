/**
 * The payment gateway is the only thing Billkeeper cannot control. It is called outside any database transaction,
 * always with an idempotency key, so a retry after a crash never charges a customer twice.
 */

/** One charge: what an invoice still owes, in minor units, with the key that makes a retry safe. */
export interface ChargeRequest {
  readonly customerId: string;
  readonly amount: number;
  readonly currency: string;
  readonly description: string;
  /** Same key = same charge: a gateway must return the first result again instead of charging twice. */
  readonly idempotencyKey: string;
}

/** A gateway's answer to a charge. A decline is `ok: false` with the provider's code (see docs/troubleshooting.md); a network failure is a thrown error. */
export type ChargeResult =
  | { readonly ok: true; readonly ref: string }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly ref: string };

/** A refund of part or all of an earlier charge, identified by the charge's `ref`. */
export interface RefundRequest {
  readonly chargeRef: string;
  readonly amount: number;
  readonly currency: string;
  readonly idempotencyKey: string;
}

/** A gateway's answer to a refund: `ok: false` with a code when it was refused. */
export type RefundResult =
  | { readonly ok: true; readonly ref: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** What Billkeeper needs from a payment provider: charge and refund, each idempotent by its key. Implement it to use a real provider; FakeGateway is the one for tests. */
export interface PaymentGateway {
  charge(req: ChargeRequest): Promise<ChargeResult>;
  refund(req: RefundRequest): Promise<RefundResult>;
}
