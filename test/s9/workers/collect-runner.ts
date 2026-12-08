/**
 * One billing runner in its own process: opens the database file, charges through the shared HTTP gateway, and
 * collects the given invoices one after the other (as `runDue` would). Prints one JSON line with its outcomes.
 * Arguments: <db path> <gateway url> <clock ISO time> <invoice id>...
 */
import { Billing } from "../../../src/billing/engine.js";
import type { ChargeRequest, ChargeResult, PaymentGateway, RefundRequest, RefundResult } from "../../../src/gateway/gateway.js";
import { Store } from "../../../src/storage/store.js";
import { ManualClock } from "../../../src/util/clock.js";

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

const [path, url, time, ...invoices] = process.argv.slice(2) as [string, string, string, ...string[]];
const store = Store.open(path);
const billing = new Billing(store, new HttpGateway(url), new ManualClock(time));
const outcomes: string[] = [];
for (const id of invoices) outcomes.push((await billing.collectInvoice(id)).outcome);
store.close();
process.stdout.write(JSON.stringify({ outcomes }));
