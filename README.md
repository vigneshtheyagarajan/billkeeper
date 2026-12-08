# Billkeeper

Subscription billing for TypeScript and Node.js: plans, subscriptions, invoices, payments, dunning, usage metering,
coupons, tax and webhooks. It runs as a library, as an HTTP API, or from the command line, and stores everything in one
SQLite file. MIT licensed.

## What it does

- **Plans and pricing**: flat, per unit, graduated tiers, volume tiers and packages, in 37 currencies, with optional
  metered usage (sum, max or last value) above an included allowance.
- **Subscriptions**: trials, monthly/yearly/weekly/daily intervals with correct month-end handling, quantity (seats),
  plan changes with proration, pause and resume, cancel at period end or immediately (with optional credit).
- **Invoices**: numbered without gaps, discount then tax then credit balance, a total that is checked against its own
  arithmetic every time it is built, plain-text and HTML rendering, CSV export.
- **Payments**: charged through a gateway interface with idempotency keys, recorded atomically, retried on a dunning
  schedule, refunded to the card or to the customer's balance, with credit notes.
- **Tax**: inclusive and exclusive rates by country and region, per-line or per-invoice rounding, EU reverse charge.
- **Coupons**: percent or fixed, once, repeating or forever, limits, expiry, plan restrictions.
- **Events and webhooks**: every change writes an event in the same transaction; signed webhook deliveries with retries.
- **Operations**: MRR, revenue and aging reports, Prometheus metrics, an integrity checker, backups, OpenAPI.

Money is always an integer number of minor units (cents). Nothing in the code base uses floating point for money.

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

Replace `FakeGateway` with your own implementation of `PaymentGateway` (two methods: `charge` and `refund`).

## Layout

| Path | What lives there |
| --- | --- |
| `src/core` | Pure domain logic: money, time, pricing, proration, discounts, tax, subscriptions, invoices. No I/O. |
| `src/storage` | SQLite access through `node:sqlite`, migrations, the `Store` class, backups. |
| `src/billing` | The engine that ties core and storage together: runs, collection, refunds, reports, webhooks. |
| `src/api` | HTTP server, route table, OpenAPI generation. |
| `src/gateway` | The payment gateway interface and a scriptable fake. |
| `src/cli` | The `billkeeper` command. |
| `docs` | Architecture, API reference, configuration, money and time rules. |

Requires Node.js 22.13 or newer.

## Documentation

- [Architecture](docs/architecture.md)
- [HTTP API](docs/api.md)
- [Configuration](docs/configuration.md)
- [Money, rounding and time](docs/money-and-time.md)
- [Testing](docs/testing.md): the regression suite, how to run it, known bugs
- [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md)

## License

MIT. See [LICENSE](LICENSE).
