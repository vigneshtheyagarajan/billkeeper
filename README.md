# Billkeeper

Subscription billing for TypeScript and Node.js: plans, subscriptions, invoices, payments, dunning, usage metering,
coupons, tax and webhooks. It runs as a library, as an HTTP API, or from the command line, and stores everything in one
SQLite file. MIT licensed.

## What it does

- **Plans and pricing**: flat, per unit, graduated tiers, volume tiers and packages, in 37 currencies, with optional
  metered usage (sum, max or last value) above an included allowance.
- **Subscriptions**: trials, monthly/yearly/weekly/daily intervals with correct month-end handling, quantity (seats),
  plan changes with proration, pause and resume, cancel at period end or immediately (with optional credit), and
  scheduled future-dated changes applied by the billing run (API, command line and library).
- **Invoices**: numbered without gaps, discount then tax then credit balance, a total that is checked against its own
  arithmetic every time it is built, plain-text and HTML rendering, CSV export.
- **Payments**: charged through a gateway interface with idempotency keys, recorded atomically, retried on a dunning
  schedule, refunded to the card or to the customer's balance, with credit notes.
- **Tax**: inclusive and exclusive rates by country and region, per-line or per-invoice rounding, EU reverse charge.
- **Coupons**: percent or fixed, once, repeating or forever, limits, expiry, plan restrictions.
- **Events and webhooks**: every change writes an event in the same transaction; signed webhook deliveries with retries.
- **Operations**: MRR (and a month-by-month MRR forecast), revenue and aging reports, Prometheus metrics, an integrity checker, backups, OpenAPI.

Money is always an integer number of minor units (cents). Nothing in the code base uses floating point for money.

### In numbers

| What | How many |
| --- | --- |
| Currencies | 37 |
| HTTP API routes | 69 |
| Scheduled-change routes | 4 |
| Command-line commands | 21 |
| Scheduled-change commands | 5 |
| Event types | 40 |
| Integrity checks | 28 |
| Integrity checks about scheduled changes | 9 |
| Settings (environment variables) | 11 |
| Metric families | 13 |

`test/slice10/counts.test.ts` counts each of these in the code and fails when this table, the changelog or
`docs/architecture.md` says otherwise.

## Quick start

```bash
npm install
npm run demo          # a guided walk through trials, renewal, usage, failed payments and refunds
```

Run the API:

```bash
export BILLKEEPER_API_KEY="$(openssl rand -hex 24)"
npm run start
curl -H "authorization: Bearer $BILLKEEPER_API_KEY" localhost:8080/v1/plans
```

Use it as a library:

```ts
import { Billing, FakeGateway, Store, SystemClock } from "billkeeper";

const billing = new Billing(Store.open("billing.db"), new FakeGateway(), new SystemClock());
const plan = billing.createPlan({ name: "Pro", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 4900 } });
const customer = billing.createCustomer({ email: "dev@example.com", name: "Dev" });
const { subscription, invoice } = await billing.createSubscription({ customerId: customer.id, planId: plan.id });
```

Replace `FakeGateway` with your own implementation of `PaymentGateway`, two methods that call your payment provider:

```ts
import type { ChargeRequest, ChargeResult, PaymentGateway, RefundRequest, RefundResult } from "billkeeper";

class MyGateway implements PaymentGateway {
  async charge(req: ChargeRequest): Promise<ChargeResult> {
    // Pass req.idempotencyKey to the provider: the same key must return the first result, never charge twice.
    return { ok: true, ref: `my-charge-${req.idempotencyKey}` };
  }
  async refund(req: RefundRequest): Promise<RefundResult> {
    return { ok: true, ref: `my-refund-${req.idempotencyKey}` };
  }
}
```

A decline is `{ ok: false, code, message, ref }` with the provider's code ([troubleshooting.md](docs/troubleshooting.md#payment-failure-codes)
lists the codes that change dunning); a network failure is a thrown error, and the same attempt is repeated later with
the same key. Everything the library exports is in `src/index.ts`; [architecture.md](docs/architecture.md#public-api)
lists it.

Runnable examples, each printing what it does (`test/slice10/examples.test.ts` runs them and compares the output):

```bash
npm run example:scheduled-changes   # an upgrade mid-period, a downgrade and a cancellation at period end
npm run example:forecast            # the MRR forecast of a small book, month by month
npm run example:upgrade             # upgrade a copy of a real 0.1.0 database: look, back up, upgrade, verify
npm run example:webhooks            # a webhook receiver that checks signatures and refuses replays
```

## Layout

| Path | What lives there |
| --- | --- |
| `src/core` | Pure domain logic: money, time, pricing, proration, discounts, tax, subscriptions, invoices. No I/O. |
| `src/storage` | SQLite access through `node:sqlite`, migrations, the `Store` class, backups. |
| `src/billing` | The engine that ties core and storage together: runs, collection, refunds, reports, webhooks. |
| `src/api` | HTTP server, route table, route specs and schemas, OpenAPI and route-reference generation. |
| `src/gateway` | The payment gateway interface and a scriptable fake. |
| `src/cli` | The `billkeeper` command. |
| `src/util` | Shared helpers: errors, ids, clocks, input validation, the JSON logger. |
| `docs` | Guides, reference, operations, runbook and troubleshooting (listed below). |
| `examples` | The demo and the runnable examples above. |
| `scripts` | Generators for `docs/api.md` (`npm run docs:api`) and the test timing report. |
| `test` | Unit, integration and documentation tests (`npm test`). |

Requires Node.js 22.13 or newer.

## Documentation

Guides, task by task:

- [Scheduled changes](docs/guide-scheduled-changes.md): upgrades, downgrades and cancellations dated in the future
- [MRR forecast](docs/guide-forecast.md): reading and using the forecast
- [Webhooks](docs/guide-webhooks.md): receiving events safely

Running it:

- [Operations](docs/operations.md): starting, settings, health, metrics, logs, backups, what to watch
- [Configuration](docs/configuration.md)
- [Upgrading](docs/upgrading.md)
- [Runbook](docs/runbook.md): procedures for five incidents, with real transcripts
- [Troubleshooting](docs/troubleshooting.md): every error code and what to do

Reference:

- [Architecture](docs/architecture.md)
- [HTTP API](docs/api.md), with an example for every route
- [Money, rounding and time](docs/money-and-time.md)
- [Testing](docs/testing.md): the regression suite, how to run it, known bugs
- [Scheduled changes: design and rules](docs/scheduled-changes.md)
- [MRR forecast: definition](docs/mrr-forecast.md)
- [Events and webhooks](docs/events.md)
- [Integrity checks](docs/integrity.md)
- [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md)

## License

MIT. See [LICENSE](LICENSE).
