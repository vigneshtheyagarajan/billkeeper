# HTTP API

All endpoints except `/healthz` need `Authorization: Bearer <BILLKEEPER_API_KEY>`. Bodies are JSON. Amounts are integers in
minor units. `GET /openapi.json` returns a machine-readable description generated from the live route table.

Writes accept an `Idempotency-Key` header (8-100 characters). Repeating a request with the same key and body returns the
first response with `Idempotent-Replay: true`; the same key with a different body is a `409`. While the first request
with a key is still running, a repeat gets a `409` with `details.retryable: true`: retry it a little later.

Bodies may contain only the fields a route takes; an unknown (for example misspelt) field is a `400` that names it.
Date ranges (`from`, `to`) are half-open; `from` after `to` is a `400`. Times are ISO-8601 with a zone
(`2026-03-01T00:00:00Z`) on a real calendar day: `2026-02-30` or hour `24` is a `400`.

A request that does not fit the current state is a `409 invalid_state`: paying a paid invoice, voiding or writing off
one that is not open, or a second refund of a payment while one is in progress (retry when it has finished). A
webhook's secret is shown once, in the answer that creates it; a replay of that request shows it masked.
`/openapi.json` lists each route's query parameters, success status, content type and error statuses; it does not
describe JSON response bodies yet.

Errors look like `{"error": {"code": "validation_failed", "message": "...", "details": {}}}`; `details` is present only
when there are some.

| Area | Endpoints |
| --- | --- |
| Customers | `POST/GET /v1/customers`, `GET/PATCH/DELETE /v1/customers/:id`, `/subscriptions`, `/invoices`, `/balance` (GET, POST), `/credit-notes`, `/statement` |
| Plans | `POST/GET /v1/plans`, `GET/PATCH /v1/plans/:id` |
| Coupons | `POST/GET /v1/coupons`, `GET/PATCH /v1/coupons/:id` |
| Tax and policy | `POST/GET /v1/tax-rates`, `PUT /v1/tax-config`, `GET/PUT /v1/dunning-policy` |
| Subscriptions | `POST/GET /v1/subscriptions`, `GET/PATCH /v1/subscriptions/:id`, `/cancel`, `/undo-cancel`, `/pause`, `/resume`, `/upcoming-invoice`, `/invoices`, `/usage` |
| Invoices | `GET /v1/invoices`, `GET /v1/invoices/:id`, `/render?format=text|html`, `/payments`, `/pay`, `/mark-paid`, `/void`, `/uncollectible` |
| Refunds | `POST /v1/refunds` |
| Reports | `/v1/reports/overview`, `/mrr`, `/aging`, `/revenue`, `/integrity`; `GET /metrics` |
| Search and export | `/v1/search/customers?q=`, `/v1/search/invoices`, `/v1/exports/invoices.csv`, `GET/POST /v1/catalog` |
| Events and webhooks | `GET /v1/events`, `POST/GET /v1/webhooks`, `PATCH/DELETE /v1/webhooks/:id`, `/deliveries`, `POST /v1/webhooks/dispatch` |
| Operations | `POST /v1/run` bills everything due, `GET /v1/currencies`, `GET /healthz` |

## Verifying a webhook

```ts
import { verifySignature } from "billkeeper/dist/core/webhooks.js";
const ok = verifySignature(secret, rawBody, request.headers["billkeeper-signature"], Date.now());
```

Reject the request when `ok` is false. The default tolerance for the timestamp is five minutes.
