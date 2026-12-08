/**
 * One refund in its own process: opens the database file, refunds through the shared HTTP gateway and prints one JSON
 * line: {"refunded": amount} or {"error": code, "message": text}. Arguments: <db path> <gateway url> <clock ISO time>
 * <payment id> <amount>.
 */
import { Billing } from "../../../src/billing/engine.js";
import type { ChargeRequest, ChargeResult, PaymentGateway, RefundRequest, RefundResult } from "../../../src/gateway/gateway.js";
import { Store } from "../../../src/storage/store.js";
import { ManualClock } from "../../../src/util/clock.js";
import { isBillingError } from "../../../src/util/errors.js";

class HttpGateway implements PaymentGateway {
  constructor(private readonly url: string) {}
  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(this.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return (await res.json()) as T;
  }
  charge(req: ChargeRequest): Promise<ChargeResult> {
    return this.post("/charge", req);
  }
  refund(req: RefundRequest): Promise<RefundResult> {
    return this.post("/refund", req);
  }
}

const [path, url, time, paymentId, amount] = process.argv.slice(2) as [string, string, string, string, string];
const store = Store.open(path);
const billing = new Billing(store, new HttpGateway(url), new ManualClock(time));
process.stdout.write("refunding\n");
try {
  const out = await billing.refundPayment({ paymentId, amount: Number(amount) });
  process.stdout.write(`${JSON.stringify({ refunded: out.refund.amount })}\n`);
} catch (e) {
  process.stdout.write(`${JSON.stringify({ error: isBillingError(e) ? e.code : "crash", message: e instanceof Error ? e.message : String(e) })}\n`);
} finally {
  store.close();
}
