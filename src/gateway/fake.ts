import { newId } from "../util/ids.js";
import type { ChargeRequest, ChargeResult, PaymentGateway, RefundRequest, RefundResult } from "./gateway.js";

const INVALID_AMOUNT = "the amount must be a whole number of minor units above zero";

function validAmount(amount: number): boolean {
  return Number.isSafeInteger(amount) && amount > 0;
}

/**
 * An in-memory gateway for development, the demo and tests. Customers pay by default; use `decline`, `failNext` and
 * `throwNext` to script failures. Charges and refunds are idempotent by key, like a real gateway.
 */
export class FakeGateway implements PaymentGateway {
  readonly charges: Array<ChargeRequest & { readonly result: ChargeResult }> = [];
  readonly refunds: Array<RefundRequest & { readonly result: RefundResult }> = [];
  private readonly declines = new Map<string, string>();
  private readonly scripted = new Map<string, string[]>();
  private readonly throwing = new Map<string, number>();
  private readonly byKey = new Map<string, ChargeResult>();
  private readonly refundByKey = new Map<string, RefundResult>();
  private readonly chargeAmounts = new Map<string, number>();
  private counter = 0;

  /** Every charge for this customer fails with `code` until `accept` is called. */
  decline(customerId: string, code = "card_declined"): void {
    this.declines.set(customerId, code);
  }

  accept(customerId: string): void {
    this.declines.delete(customerId);
    this.scripted.delete(customerId);
  }

  /** The next charges for this customer fail with these codes, in order; after that they succeed again. */
  failNext(customerId: string, ...codes: string[]): void {
    this.scripted.set(customerId, [...(this.scripted.get(customerId) ?? []), ...codes]);
  }

  /** The next `times` charge calls for this customer throw (a network error), without a result. */
  throwNext(customerId: string, times = 1): void {
    this.throwing.set(customerId, (this.throwing.get(customerId) ?? 0) + times);
  }

  async charge(req: ChargeRequest): Promise<ChargeResult> {
    const seen = this.byKey.get(req.idempotencyKey);
    if (seen) return seen;
    const toThrow = this.throwing.get(req.customerId) ?? 0;
    if (toThrow > 0) {
      this.throwing.set(req.customerId, toThrow - 1);
      throw new Error("gateway timeout");
    }
    const scripted = this.scripted.get(req.customerId);
    const code = scripted && scripted.length > 0 ? (scripted.shift() as string) : this.declines.get(req.customerId);
    this.counter += 1;
    const ref = `ch_fake_${String(this.counter).padStart(6, "0")}`;
    // Like a real gateway, only whole minor units above zero can be charged (BUG-17).
    const result: ChargeResult = !validAmount(req.amount)
      ? { ok: false, code: "invalid_amount", message: INVALID_AMOUNT, ref }
      : code
        ? { ok: false, code, message: `the payment was declined (${code})`, ref }
        : { ok: true, ref };
    if (result.ok) this.chargeAmounts.set(ref, req.amount);
    this.byKey.set(req.idempotencyKey, result);
    this.charges.push({ ...req, result });
    return result;
  }

  async refund(req: RefundRequest): Promise<RefundResult> {
    const seen = this.refundByKey.get(req.idempotencyKey);
    if (seen) return seen;
    const charged = this.chargeAmounts.get(req.chargeRef);
    let result: RefundResult;
    if (!validAmount(req.amount)) result = { ok: false, code: "invalid_amount", message: INVALID_AMOUNT }; // BUG-17
    else if (charged === undefined) result = { ok: false, code: "unknown_charge", message: "no such charge" };
    else {
      const already = this.refunds.filter((r) => r.chargeRef === req.chargeRef && r.result.ok).reduce((s, r) => s + r.amount, 0);
      result = already + req.amount > charged
        ? { ok: false, code: "amount_too_large", message: "refund is more than the charge" }
        : { ok: true, ref: newId("refund") };
    }
    this.refundByKey.set(req.idempotencyKey, result);
    this.refunds.push({ ...req, result });
    return result;
  }

  totalCharged(customerId?: string): number {
    return this.charges
      .filter((c) => c.result.ok && (customerId === undefined || c.customerId === customerId))
      .reduce((s, c) => s + c.amount, 0);
  }
}
