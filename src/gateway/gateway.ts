/**
 * The payment gateway is the only thing Billkeeper cannot control. It is called outside any database transaction,
 * always with an idempotency key, so a retry after a crash never charges a customer twice.
 */
export interface ChargeRequest {
  readonly customerId: string;
  readonly amount: number;
  readonly currency: string;
  readonly description: string;
  /** Same key = same charge: a gateway must return the first result again instead of charging twice. */
  readonly idempotencyKey: string;
}

export type ChargeResult =
  | { readonly ok: true; readonly ref: string }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly ref: string };

export interface RefundRequest {
  readonly chargeRef: string;
  readonly amount: number;
  readonly currency: string;
  readonly idempotencyKey: string;
}

export type RefundResult =
  | { readonly ok: true; readonly ref: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface PaymentGateway {
  charge(req: ChargeRequest): Promise<ChargeResult>;
  refund(req: RefundRequest): Promise<RefundResult>;
}
