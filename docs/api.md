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
first response with `Idempotent-Replay: true`; the same key with a different body is a `409`. The key is claimed before
the request runs. If the same key arrives again while the first request is still running, the second one gets a `409`
(`conflict`, "still being processed; retry in a moment") instead of running a second time. Before 0.2, concurrent
duplicates could both run: five at once created five subscriptions. A request that fails does not keep its key.
Send the header once: two `Idempotency-Key` headers on one request are refused (`400`), because Node would join them
into a third key that a retry with either one would not match.

## Errors

Every error, on every route, is `{"error": {"code": "...", "message": "...", "details": {...}}}`. `details` is only
present when there is something to add. Branch on `error.code`, which is stable:

| `code` | Status | Meaning |
| --- | --- | --- |
| `validation_failed` | 400 | The request is malformed or breaks a rule (the message says which) |
| `unauthorized` | 401 | Missing or wrong API key |
| `not_found` | 404 | No such object, or no such route |
| `method_not_allowed` | 405 | The path exists, the method does not |
| `conflict` | 409 | A duplicate: email, coupon code, a change at the same instant, an idempotency key |
| `invalid_state` | 409 | The object's state does not allow it (already canceled, a paused subscription, ...) |
| `rate_limited` | 429 | Too many requests; `Retry-After` says when to try again |
| `request_too_large`, `bad_request` | 431, 400 | Refused before routing: the headers are too large, or it is not HTTP |
| `gateway_error` | 502 | The payment gateway failed; retry later |
| `busy` | 503 | Another writer held the database lock longer than `BILLKEEPER_BUSY_TIMEOUT_MS`. Nothing was written; send the same request again (with the same `Idempotency-Key`, if it had one) after `Retry-After` seconds. `details.retryable` is `true` |
| `internal_error` | 500 | A bug on our side; nothing about it is shown |

Versions before 0.2 returned most errors one level deeper, as `{"error": {"error": {"code": ...}}}`, so `error.code` was
missing. Since 0.2 the documented fields are at `error`, and the old object is still sent, unchanged, at `error.error`.
Clients that adapted to the old shape keep working. `error.error` is deprecated and will be removed in 1.0.

| Area | Endpoints |
| --- | --- |
| Customers | `POST/GET /v1/customers`, `GET/PATCH/DELETE /v1/customers/:id`, `/subscriptions`, `/invoices`, `/balance` (GET, POST), `/credit-notes`, `/statement` |
| Plans | `POST/GET /v1/plans`, `GET/PATCH /v1/plans/:id` |
| Coupons | `POST/GET /v1/coupons`, `GET/PATCH /v1/coupons/:id` |
| Tax and policy | `POST/GET /v1/tax-rates`, `PUT /v1/tax-config`, `GET/PUT /v1/dunning-policy` |
| Subscriptions | `POST/GET /v1/subscriptions`, `GET/PATCH /v1/subscriptions/:id`, `/cancel`, `/undo-cancel`, `/pause`, `/resume`, `/upcoming-invoice`, `/invoices`, `/usage` |
| Scheduled changes | `POST/GET /v1/subscriptions/:id/scheduled-changes`, `GET .../:changeId`, `POST .../:changeId/cancel` |
| Invoices | `GET /v1/invoices`, `GET /v1/invoices/:id`, `/render?format=text|html`, `/payments`, `/pay`, `/mark-paid`, `/void`, `/uncollectible` |
| Refunds | `POST /v1/refunds` |
| Reports | `/v1/reports/overview`, `/mrr`, `/mrr-forecast`, `/aging`, `/revenue`, `/integrity`; `GET /metrics` |
| Search and export | `/v1/search/customers?q=`, `/v1/search/invoices`, `/v1/exports/invoices.csv`, `GET/POST /v1/catalog` |
| Events and webhooks | `GET /v1/events`, `POST/GET /v1/webhooks`, `PATCH/DELETE /v1/webhooks/:id`, `/deliveries`, `POST /v1/webhooks/dispatch` |
| Operations | `POST /v1/run` bills everything due, `GET /v1/currencies`, `GET /healthz` |

The full list of routes, with their query and body fields, is the [route reference](#route-reference) at the end. It is
generated from the route table (`npm run docs:api`). The OpenAPI document is generated from the same table.

## Scheduled changes

A plan, quantity or coupon change, or a cancellation, dated in the future and applied once by the billing run. How
each change interacts with everything else is in [scheduled-changes.md](scheduled-changes.md).

```bash
# At the next renewal: 8 seats on the Plus plan. Or give "effectiveAt": "2026-03-01T09:00:00Z" (or epoch ms).
curl -X POST localhost:8080/v1/subscriptions/$SUB/scheduled-changes -H "authorization: Bearer $KEY" \
  -H "content-type: application/json" -H "idempotency-key: plus-8-seats-2026-03" \
  -d '{"atPeriodEnd": true, "planId": "plan_...", "quantity": 8}'
curl "localhost:8080/v1/subscriptions/$SUB/scheduled-changes?status=pending&kind=plan,quantity" -H "authorization: Bearer $KEY"
curl -X POST localhost:8080/v1/subscriptions/$SUB/scheduled-changes/$CHANGE/cancel -H "authorization: Bearer $KEY"
```

A change comes back as:

```json
{"id": "sch_...", "subscriptionId": "sub_...", "effectiveAt": 1740733200000,
 "action": {"type": "update", "planId": "plan_...", "quantity": 8, "coupon": null, "prorationBehavior": "create_prorations"},
 "alignedToRenewal": true, "status": "pending", "note": null, "createdAt": 1738314000000, "settledAt": null,
 "kinds": ["plan", "quantity"], "landsOnRenewal": true}
```

- **Body fields.** `effectiveAt` or `atPeriodEnd`, and either `cancel: true` (with `reason`, `creditUnused`) or any of
  `planId`, `quantity`, `couponCode` / `removeCoupon`, `prorationBehavior`.
- **What's returned.**
  - `kinds` says what the change does.
  - `landsOnRenewal` (pending changes only) is `true` when the date is exactly the current period end, so nothing is
    prorated.
  - A canceled change is kept, with `status: "canceled"`. It is withdrawn with `POST .../cancel` rather than deleted,
    so its history stays.
- **Strict input.** These routes are stricter than the older ones, which keep their behaviour:
  - unknown body fields are refused, so a misspelt field is never silently ignored;
  - a key given twice in the body is refused (`JSON.parse` would silently keep the last);
  - dates that do not exist ("2025-02-30") are refused rather than rolled over;
  - unknown or repeated query parameters are refused;
  - the cancel route takes no body.

  Quantity is 1 to 1,000,000, so zero or negative is refused; to stop, cancel. Dates must be in the future and at
  most five years ahead. One change per instant (`409 conflict`); at most 10 pending.
- **Listing.** `GET .../scheduled-changes` is in effective-date order (then id), so the order is stable.
  - Filters: `status` and `kind` are comma-separated lists; `from` (inclusive) and `to` (exclusive) are dates.
  - They are applied before the page is cut, so pages stay full.
  - `next` is an opaque cursor for `?after=`. It marks a position, so changes added while you page land before it
    (not shown again) or after it (shown); no change is skipped or shown twice.
- **Privacy between subscriptions.** A change is only found through its own subscription. Through another
  subscription's path it is `404`, so a guessed id shows nothing and changes nothing. There is one API key, for the
  operator: customers do not hold keys.

Every schedule action writes an event (`subscription.change_scheduled`, `.scheduled_change_applied`,
`.scheduled_change_skipped`, `.scheduled_change_canceled` with a `cause`). Webhooks can subscribe to them. Their
payloads, their order, and a table of every event kind against the test that covers it are in
[events.md](events.md).
- **Invoices and previews.** Invoice lines that a change caused or shaped carry `scheduledChangeId`, in stored
  invoices and in the upcoming-invoice preview.
- **Statements.** `GET /v1/customers/:id/statement` has zero-amount `scheduled_change` lines for each change's
  states, and its invoice lines name the change that caused them.
- **Only where relevant.** These fields appear only where a scheduled change is involved, so other responses are
  unchanged.

The command line has the same operations: `billkeeper schedule`, `changes`, `change`, `unschedule` and `upcoming`,
with `--json` for the same JSON as the API. See `billkeeper help` and the walk-through in
[scheduled-changes.md](scheduled-changes.md#walk-through).

## The upcoming invoice

`GET /v1/subscriptions/:id/upcoming-invoice` returns the next invoice the billing run will issue for the subscription,
as a draft (`id: "preview"`, `number: null`). It is produced by running the real billing steps in a transaction that
is rolled back, one step at each time the subscription is due, as a scheduler running on time would. So it matches
what the run will produce, provided nothing else happens first (new usage, payments, balance adjustments or other
changes). `createdAt` and `dueAt` are those of that future invoice.

| Subscription | The preview is |
| --- | --- |
| active or trialing | the renewal (or trial-end) invoice at the period end. It includes changes scheduled up to and on that date, and the credit a scheduled mid-period downgrade leaves. If an interval change is scheduled mid-period, it is the invoice that change will issue, which starts the new period. |
| ending before its next period invoice (cancel at period end, or a scheduled cancellation) | its final usage invoice. `409` if there is nothing left to bill. |
| paused | the resume invoice at `resumesAt`, including changes held during the pause, or as if resumed now when no resume date is set |
| past due or unpaid | the invoice it gets once its outstanding invoices are paid (the preview pays them, then rolls back) |
| canceled | `409` |

Because it runs a real billing step, a preview takes the database's write lock for the few milliseconds it runs.

## MRR forecast

`GET /v1/reports/mrr-forecast?months=12&currency=EUR` tells you what `GET /v1/reports/mrr` will say at 00:00 UTC on
the first of each of the next `months` months (1 to 24, 12 by default), per currency. Each row also has the movements
that lead to it (`new`, `expansion`, `contraction`, `churn`), plus `atRisk` and `subscriptions`.

- **What it includes.** Renewals, trial ends, resumes, cancellations and scheduled changes, and the dunning of
  invoices that are already failing.
- **What it assumes.** Other charges succeed, failing invoices keep failing, and nothing new is scheduled.
- **Strict query.** Both parameters are optional. Unknown or repeated parameters and bad values get
  `400 validation_failed`.
- **Read-only.** It writes nothing.

`billkeeper forecast [--months N] [--currency XXX] [--json]` gives the same answer. The definitions, assumptions and
rounding, with a walk-through, are in [mrr-forecast.md](mrr-forecast.md).

## Verifying a webhook

```ts
import { verifySignature } from "billkeeper/dist/core/webhooks.js";
const ok = verifySignature(secret, rawBody, request.headers["billkeeper-signature"], Date.now());
```

Reject the request when `ok` is false. The default tolerance for the timestamp is five minutes.

## Examples: every route

A request and the real response for every route, in the order of the route reference below. They come from one run
against a real server: an in-memory database, a fake gateway that accepts every card except where the example needs a
decline, and a clock starting at 2025-01-31 09:00 UTC. The state builds up from one example to the next, so ids
repeat between them.

- **Ids** are made reproducible for the document (real ids are random).
- **Long bodies** are cut after 40 lines, or 16 for text, and the cut is marked `… (N more lines)`.
- **Keeping it current.** `npm run docs:api` writes this section. `test/slice10/api-examples.test.ts` runs the same
  requests and fails if anything here differs from what the server answers.

<!-- examples:start (generated by npm run docs:api; do not edit by hand) -->

#### `POST /v1/customers`

```http
POST /v1/customers HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "email": "anna@example.com",
  "name": "Anna Example",
  "country": "DE",
  "metadata": {
    "crm": "A-42"
  }
}
```

```http
HTTP/1.1 201 Created
content-type: application/json; charset=utf-8

{
  "id": "cus_qq18wsyb7zp6pzfp",
  "email": "anna@example.com",
  "name": "Anna Example",
  "country": "DE",
  "region": null,
  "taxId": null,
  "business": false,
  "metadata": {
    "crm": "A-42"
  },
  "currency": null,
  "balance": 0,
  "createdAt": 1738314000000,
  "deletedAt": null
}
```

#### `GET /v1/customers`

```http
GET /v1/customers?limit=10 HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "cus_qq18wsyb7zp6pzfp",
      "email": "anna@example.com",
      "name": "Anna Example",
      "country": "DE",
      "region": null,
      "taxId": null,
      "business": false,
      "metadata": {
        "crm": "A-42"
      },
      "currency": null,
      "balance": 0,
      "createdAt": 1738314000000,
      "deletedAt": null
    }
  ],
  "next": null
}
```

#### `GET /v1/customers/:id`

```http
GET /v1/customers/cus_qq18wsyb7zp6pzfp HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "cus_qq18wsyb7zp6pzfp",
  "email": "anna@example.com",
  "name": "Anna Example",
  "country": "DE",
  "region": null,
  "taxId": null,
  "business": false,
  "metadata": {
    "crm": "A-42"
  },
  "currency": null,
  "balance": 0,
  "createdAt": 1738314000000,
  "deletedAt": null
}
```

#### `PATCH /v1/customers/:id`

```http
PATCH /v1/customers/cus_qq18wsyb7zp6pzfp HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "name": "Anna E. Example"
}
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "cus_qq18wsyb7zp6pzfp",
  "email": "anna@example.com",
  "name": "Anna E. Example",
  "country": "DE",
  "region": null,
  "taxId": null,
  "business": false,
  "metadata": {
    "crm": "A-42"
  },
  "currency": null,
  "balance": 0,
  "createdAt": 1738314000000,
  "deletedAt": null
}
```

#### `DELETE /v1/customers/:id`

```http
DELETE /v1/customers/cus_rp3md6dh1wn5ekvy HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "cus_rp3md6dh1wn5ekvy",
  "email": "carl@example.com",
  "name": "Carl Example",
  "country": null,
  "region": null,
  "taxId": null,
  "business": false,
  "metadata": {},
  "currency": null,
  "balance": 0,
  "createdAt": 1740733200000,
  "deletedAt": 1740733200000
}
```

#### `GET /v1/customers/:id/subscriptions`

```http
GET /v1/customers/cus_qq18wsyb7zp6pzfp/subscriptions HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "sub_kncday3rb1ebyawq",
      "customerId": "cus_qq18wsyb7zp6pzfp",
      "planId": "plan_v3wrgfyr37ef4frc",
      "quantity": 1,
      "cancelAtPeriodEnd": false,
      "canceledAt": null,
      "cancelReason": null,
      "endedAt": null,
      "pausedAt": null,
      "resumesAt": null,
      "couponId": null,
      "version": 1,
      "metadata": {},
      "createdAt": 1738314000000,
      "status": "active",
      "anchor": 1738314000000,
      "currentPeriodStart": 1738314000000,
      "currentPeriodEnd": 1740733200000,
      "trialStart": null,
      "trialEnd": null,
      "billingCycles": 1
    },
    {
      "id": "sub_xacj5bmcvxhrh5z1",
      "customerId": "cus_qq18wsyb7zp6pzfp",
      "planId": "plan_k7j1f9bmdz8gv5k8",
      "quantity": 3,
      "cancelAtPeriodEnd": false,
      "canceledAt": null,
      "cancelReason": null,
      "endedAt": null,
      "pausedAt": null,
      "resumesAt": null,
      "couponId": "cpn_pwva3r1yxcpepwng",
      "version": 1,
      "metadata": {},
      "createdAt": 1738314000000,
… (10 more lines)
```

#### `GET /v1/customers/:id/invoices`

```http
GET /v1/customers/cus_qq18wsyb7zp6pzfp/invoices?status=paid HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "inv_djjvbtn0gec7v7e9",
      "number": "INV-2025-000001",
      "customerId": "cus_qq18wsyb7zp6pzfp",
      "subscriptionId": "sub_xacj5bmcvxhrh5z1",
      "currency": "EUR",
      "status": "paid",
      "lines": [
        {
          "id": "li_v1j70bhf2xd2d93p",
          "kind": "subscription",
          "description": "Team x 3 (31 Jan 2025 to 28 Feb 2025)",
          "quantity": 3,
          "unitAmount": 1500,
          "amount": 4500,
          "discountAmount": 900,
          "taxAmount": 684,
          "taxable": true,
          "discountable": true,
          "planId": "plan_k7j1f9bmdz8gv5k8",
          "periodStart": 1738314000000,
          "periodEnd": 1740733200000
        }
      ],
      "subtotal": 4500,
      "discountTotal": 900,
      "couponId": "cpn_pwva3r1yxcpepwng",
      "taxExclusive": 684,
      "taxInclusive": 0,
      "taxBreakdown": [
        {
          "rateId": "tax_b026pmp8n6bs783x",
          "name": "VAT",
          "percentPpm": 190000,
          "inclusive": false,
          "taxableAmount": 3600,
          "taxAmount": 684
        }
… (132 more lines)
```

#### `GET /v1/customers/:id/balance`

```http
GET /v1/customers/cus_qq18wsyb7zp6pzfp/balance HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "balance": 250,
  "currency": "EUR",
  "entries": [
    {
      "id": 1,
      "customerId": "cus_qq18wsyb7zp6pzfp",
      "amount": 250,
      "balanceAfter": 250,
      "reason": "goodwill credit",
      "ref": null,
      "createdAt": 1739178000000
    }
  ]
}
```

#### `POST /v1/customers/:id/balance`

```http
POST /v1/customers/cus_qq18wsyb7zp6pzfp/balance HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "amount": 250,
  "reason": "goodwill credit"
}
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "cus_qq18wsyb7zp6pzfp",
  "email": "anna@example.com",
  "name": "Anna E. Example",
  "country": "DE",
  "region": null,
  "taxId": null,
  "business": false,
  "metadata": {
    "crm": "A-42"
  },
  "currency": "EUR",
  "balance": 250,
  "createdAt": 1738314000000,
  "deletedAt": null
}
```

#### `GET /v1/customers/:id/credit-notes`

```http
GET /v1/customers/cus_qq18wsyb7zp6pzfp/credit-notes HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "cn_8c5kya09c6kak4h0",
      "number": "CN-2025-000001",
      "invoiceId": "inv_djjvbtn0gec7v7e9",
      "customerId": "cus_qq18wsyb7zp6pzfp",
      "amount": 500,
      "currency": "EUR",
      "kind": "refund",
      "reason": "goodwill",
      "createdAt": 1739178000000
    }
  ]
}
```

#### `POST /v1/plans`

```http
POST /v1/plans HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "name": "Team",
  "currency": "EUR",
  "interval": {
    "unit": "month",
    "count": 1
  },
  "pricing": {
    "model": "per_unit",
    "unitAmount": 1500
  }
}
```

```http
HTTP/1.1 201 Created
content-type: application/json; charset=utf-8

{
  "id": "plan_k7j1f9bmdz8gv5k8",
  "name": "Team",
  "currency": "EUR",
  "interval": {
    "unit": "month",
    "count": 1
  },
  "pricing": {
    "model": "per_unit",
    "unitAmount": 1500
  },
  "usage": null,
  "trialDays": 0,
  "metadata": {},
  "active": true,
  "createdAt": 1738314000000
}
```

#### `GET /v1/plans`

```http
GET /v1/plans HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "plan_k7j1f9bmdz8gv5k8",
      "name": "Team",
      "currency": "EUR",
      "interval": {
        "unit": "month",
        "count": 1
      },
      "pricing": {
        "model": "per_unit",
        "unitAmount": 1500
      },
      "usage": null,
      "trialDays": 0,
      "metadata": {},
      "active": true,
      "createdAt": 1738314000000
    },
    {
      "id": "plan_ra22ptp0m4d6v7vs",
      "name": "Team Plus",
      "currency": "EUR",
      "interval": {
        "unit": "month",
        "count": 1
      },
      "pricing": {
        "model": "per_unit",
        "unitAmount": 2500
      },
      "usage": null,
      "trialDays": 0,
      "metadata": {},
      "active": true,
      "createdAt": 1738314000000
    },
    {
      "id": "plan_v3wrgfyr37ef4frc",
… (26 more lines)
```

#### `GET /v1/plans/:id`

```http
GET /v1/plans/plan_k7j1f9bmdz8gv5k8 HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "plan_k7j1f9bmdz8gv5k8",
  "name": "Team",
  "currency": "EUR",
  "interval": {
    "unit": "month",
    "count": 1
  },
  "pricing": {
    "model": "per_unit",
    "unitAmount": 1500
  },
  "usage": null,
  "trialDays": 0,
  "metadata": {},
  "active": true,
  "createdAt": 1738314000000
}
```

#### `PATCH /v1/plans/:id`

```http
PATCH /v1/plans/plan_ra22ptp0m4d6v7vs HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "name": "Team Plus (2025)"
}
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "plan_ra22ptp0m4d6v7vs",
  "name": "Team Plus (2025)",
  "currency": "EUR",
  "interval": {
    "unit": "month",
    "count": 1
  },
  "pricing": {
    "model": "per_unit",
    "unitAmount": 2500
  },
  "usage": null,
  "trialDays": 0,
  "metadata": {},
  "active": true,
  "createdAt": 1738314000000
}
```

#### `POST /v1/coupons`

```http
POST /v1/coupons HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "code": "SAVE20",
  "kind": "percent",
  "percentOff": "20",
  "duration": "repeating",
  "durationInvoices": 3
}
```

```http
HTTP/1.1 201 Created
content-type: application/json; charset=utf-8

{
  "id": "cpn_pwva3r1yxcpepwng",
  "code": "SAVE20",
  "name": "SAVE20",
  "kind": "percent",
  "percentPpm": 200000,
  "amountOff": null,
  "currency": null,
  "duration": "repeating",
  "durationInvoices": 3,
  "maxRedemptions": null,
  "expiresAt": null,
  "appliesToPlans": null,
  "minSubtotal": 0,
  "redeemedCount": 0,
  "active": true,
  "createdAt": 1738314000000
}
```

#### `GET /v1/coupons`

```http
GET /v1/coupons HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "cpn_pwva3r1yxcpepwng",
      "code": "SAVE20",
      "name": "SAVE20",
      "kind": "percent",
      "percentPpm": 200000,
      "amountOff": null,
      "currency": null,
      "duration": "repeating",
      "durationInvoices": 3,
      "maxRedemptions": null,
      "expiresAt": null,
      "appliesToPlans": null,
      "minSubtotal": 0,
      "redeemedCount": 0,
      "active": true,
      "createdAt": 1738314000000
    }
  ]
}
```

#### `GET /v1/coupons/:id`

```http
GET /v1/coupons/cpn_pwva3r1yxcpepwng HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "cpn_pwva3r1yxcpepwng",
  "code": "SAVE20",
  "name": "SAVE20",
  "kind": "percent",
  "percentPpm": 200000,
  "amountOff": null,
  "currency": null,
  "duration": "repeating",
  "durationInvoices": 3,
  "maxRedemptions": null,
  "expiresAt": null,
  "appliesToPlans": null,
  "minSubtotal": 0,
  "redeemedCount": 0,
  "active": true,
  "createdAt": 1738314000000
}
```

#### `PATCH /v1/coupons/:id`

```http
PATCH /v1/coupons/cpn_e1cxk3t491473fzr HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "active": false
}
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "cpn_e1cxk3t491473fzr",
  "code": "OLDPROMO",
  "name": "OLDPROMO",
  "kind": "fixed",
  "percentPpm": null,
  "amountOff": 500,
  "currency": "EUR",
  "duration": "once",
  "durationInvoices": null,
  "maxRedemptions": null,
  "expiresAt": null,
  "appliesToPlans": null,
  "minSubtotal": 0,
  "redeemedCount": 0,
  "active": false,
  "createdAt": 1738314000000
}
```

#### `POST /v1/tax-rates`

```http
POST /v1/tax-rates HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "name": "VAT",
  "country": "DE",
  "percent": "19"
}
```

```http
HTTP/1.1 201 Created
content-type: application/json; charset=utf-8

{
  "id": "tax_b026pmp8n6bs783x",
  "name": "VAT",
  "country": "DE",
  "region": null,
  "percentPpm": 190000,
  "inclusive": false,
  "active": true,
  "createdAt": 1738314000000
}
```

#### `GET /v1/tax-rates`

```http
GET /v1/tax-rates HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "tax_b026pmp8n6bs783x",
      "name": "VAT",
      "country": "DE",
      "region": null,
      "percentPpm": 190000,
      "inclusive": false,
      "active": true,
      "createdAt": 1738314000000
    }
  ],
  "config": {
    "sellerCountry": null,
    "reverseChargeCountries": [
      "AT",
      "BE",
      "BG",
      "HR",
      "CY",
      "CZ",
      "DK",
      "EE",
      "FI",
      "FR",
      "DE",
      "GR",
      "HU",
      "IE",
      "IT",
      "LV",
      "LT",
      "LU",
      "MT",
      "NL",
      "PL",
      "PT",
      "RO",
      "SK",
… (7 more lines)
```

#### `PUT /v1/tax-config`

```http
PUT /v1/tax-config HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "sellerCountry": "DE",
  "reverseChargeCountries": [],
  "rounding": "per_invoice"
}
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "sellerCountry": "DE",
  "reverseChargeCountries": [],
  "rounding": "per_invoice"
}
```

#### `GET /v1/dunning-policy`

```http
GET /v1/dunning-policy HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "retryDelaysMs": [
    86400000,
    259200000,
    432000000,
    604800000
  ],
  "finalAction": "mark_unpaid"
}
```

#### `PUT /v1/dunning-policy`

```http
PUT /v1/dunning-policy HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "retryDays": [
    1,
    3,
    5
  ],
  "finalAction": "mark_unpaid"
}
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "retryDelaysMs": [
    86400000,
    259200000,
    432000000
  ],
  "finalAction": "mark_unpaid"
}
```

#### `POST /v1/subscriptions`

```http
POST /v1/subscriptions HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
idempotency-key: create-anna-team-0001
content-type: application/json

{
  "customerId": "cus_qq18wsyb7zp6pzfp",
  "planId": "plan_k7j1f9bmdz8gv5k8",
  "quantity": 3,
  "couponCode": "SAVE20"
}
```

```http
HTTP/1.1 201 Created
content-type: application/json; charset=utf-8

{
  "subscription": {
    "id": "sub_xacj5bmcvxhrh5z1",
    "customerId": "cus_qq18wsyb7zp6pzfp",
    "planId": "plan_k7j1f9bmdz8gv5k8",
    "quantity": 3,
    "cancelAtPeriodEnd": false,
    "canceledAt": null,
    "cancelReason": null,
    "endedAt": null,
    "pausedAt": null,
    "resumesAt": null,
    "couponId": "cpn_pwva3r1yxcpepwng",
    "version": 1,
    "metadata": {},
    "createdAt": 1738314000000,
    "status": "active",
    "anchor": 1738314000000,
    "currentPeriodStart": 1738314000000,
    "currentPeriodEnd": 1740733200000,
    "trialStart": null,
    "trialEnd": null,
    "billingCycles": 1
  },
  "invoice": {
    "id": "inv_djjvbtn0gec7v7e9",
    "number": "INV-2025-000001",
    "customerId": "cus_qq18wsyb7zp6pzfp",
    "subscriptionId": "sub_xacj5bmcvxhrh5z1",
    "currency": "EUR",
    "status": "paid",
    "lines": [
      {
        "id": "li_v1j70bhf2xd2d93p",
        "kind": "subscription",
        "description": "Team x 3 (31 Jan 2025 to 28 Feb 2025)",
        "quantity": 3,
        "unitAmount": 1500,
        "amount": 4500,
        "discountAmount": 900,
… (100 more lines)
```

#### `GET /v1/subscriptions`

```http
GET /v1/subscriptions?status=active&limit=10 HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "sub_kncday3rb1ebyawq",
      "customerId": "cus_qq18wsyb7zp6pzfp",
      "planId": "plan_v3wrgfyr37ef4frc",
      "quantity": 1,
      "cancelAtPeriodEnd": false,
      "canceledAt": null,
      "cancelReason": null,
      "endedAt": null,
      "pausedAt": null,
      "resumesAt": null,
      "couponId": null,
      "version": 1,
      "metadata": {},
      "createdAt": 1738314000000,
      "status": "active",
      "anchor": 1738314000000,
      "currentPeriodStart": 1738314000000,
      "currentPeriodEnd": 1740733200000,
      "trialStart": null,
      "trialEnd": null,
      "billingCycles": 1
    },
    {
      "id": "sub_xacj5bmcvxhrh5z1",
      "customerId": "cus_qq18wsyb7zp6pzfp",
      "planId": "plan_k7j1f9bmdz8gv5k8",
      "quantity": 3,
      "cancelAtPeriodEnd": false,
      "canceledAt": null,
      "cancelReason": null,
      "endedAt": null,
      "pausedAt": null,
      "resumesAt": null,
      "couponId": "cpn_pwva3r1yxcpepwng",
      "version": 1,
      "metadata": {},
      "createdAt": 1738314000000,
… (11 more lines)
```

#### `GET /v1/subscriptions/:id`

```http
GET /v1/subscriptions/sub_xacj5bmcvxhrh5z1 HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "sub_xacj5bmcvxhrh5z1",
  "customerId": "cus_qq18wsyb7zp6pzfp",
  "planId": "plan_k7j1f9bmdz8gv5k8",
  "quantity": 3,
  "cancelAtPeriodEnd": false,
  "canceledAt": null,
  "cancelReason": null,
  "endedAt": null,
  "pausedAt": null,
  "resumesAt": null,
  "couponId": "cpn_pwva3r1yxcpepwng",
  "version": 1,
  "metadata": {},
  "createdAt": 1738314000000,
  "status": "active",
  "anchor": 1738314000000,
  "currentPeriodStart": 1738314000000,
  "currentPeriodEnd": 1740733200000,
  "trialStart": null,
  "trialEnd": null,
  "billingCycles": 1
}
```

#### `PATCH /v1/subscriptions/:id`

```http
PATCH /v1/subscriptions/sub_kncday3rb1ebyawq HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "planId": "plan_k7j1f9bmdz8gv5k8",
  "quantity": 1,
  "prorationBehavior": "create_prorations"
}
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "subscription": {
    "id": "sub_kncday3rb1ebyawq",
    "customerId": "cus_qq18wsyb7zp6pzfp",
    "planId": "plan_k7j1f9bmdz8gv5k8",
    "quantity": 1,
    "cancelAtPeriodEnd": false,
    "canceledAt": null,
    "cancelReason": null,
    "endedAt": null,
    "pausedAt": null,
    "resumesAt": null,
    "couponId": null,
    "version": 2,
    "metadata": {},
    "createdAt": 1738314000000,
    "status": "active",
    "anchor": 1738314000000,
    "currentPeriodStart": 1738314000000,
    "currentPeriodEnd": 1740733200000,
    "trialStart": null,
    "trialEnd": null,
    "billingCycles": 1
  },
  "invoice": {
    "id": "inv_0cs9dd76az92f8py",
    "number": "INV-2025-000003",
    "customerId": "cus_qq18wsyb7zp6pzfp",
    "subscriptionId": "sub_kncday3rb1ebyawq",
    "currency": "EUR",
    "status": "open",
    "lines": [
      {
        "id": "li_gjbe70zn05na9dzp",
        "kind": "proration_credit",
        "description": "Unused time on Metered after 10 Feb 2025",
        "quantity": 1,
        "unitAmount": -321,
        "amount": -321,
        "discountAmount": 0,
… (56 more lines)
```

#### `POST /v1/subscriptions/:id/cancel`

```http
POST /v1/subscriptions/sub_kncday3rb1ebyawq/cancel HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "atPeriodEnd": true,
  "reason": "too expensive"
}
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "subscription": {
    "id": "sub_kncday3rb1ebyawq",
    "customerId": "cus_qq18wsyb7zp6pzfp",
    "planId": "plan_k7j1f9bmdz8gv5k8",
    "quantity": 1,
    "cancelAtPeriodEnd": true,
    "canceledAt": 1739178000000,
    "cancelReason": "too expensive",
    "endedAt": null,
    "pausedAt": null,
    "resumesAt": null,
    "couponId": null,
    "version": 5,
    "metadata": {},
    "createdAt": 1738314000000,
    "status": "active",
    "anchor": 1739178000000,
    "currentPeriodStart": 1739178000000,
    "currentPeriodEnd": 1741597200000,
    "trialStart": null,
    "trialEnd": null,
    "billingCycles": 2
  },
  "invoice": null,
  "credited": 0
}
```

#### `POST /v1/subscriptions/:id/undo-cancel`

```http
POST /v1/subscriptions/sub_kncday3rb1ebyawq/undo-cancel HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "sub_kncday3rb1ebyawq",
  "customerId": "cus_qq18wsyb7zp6pzfp",
  "planId": "plan_k7j1f9bmdz8gv5k8",
  "quantity": 1,
  "cancelAtPeriodEnd": false,
  "canceledAt": null,
  "cancelReason": null,
  "endedAt": null,
  "pausedAt": null,
  "resumesAt": null,
  "couponId": null,
  "version": 6,
  "metadata": {},
  "createdAt": 1738314000000,
  "status": "active",
  "anchor": 1739178000000,
  "currentPeriodStart": 1739178000000,
  "currentPeriodEnd": 1741597200000,
  "trialStart": null,
  "trialEnd": null,
  "billingCycles": 2
}
```

#### `POST /v1/subscriptions/:id/pause`

```http
POST /v1/subscriptions/sub_kncday3rb1ebyawq/pause HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "resumesAt": "2025-03-01T09:00:00Z"
}
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "sub_kncday3rb1ebyawq",
  "customerId": "cus_qq18wsyb7zp6pzfp",
  "planId": "plan_k7j1f9bmdz8gv5k8",
  "quantity": 1,
  "cancelAtPeriodEnd": false,
  "canceledAt": null,
  "cancelReason": null,
  "endedAt": null,
  "pausedAt": 1739178000000,
  "resumesAt": 1740819600000,
  "couponId": null,
  "version": 3,
  "metadata": {},
  "createdAt": 1738314000000,
  "status": "paused",
  "anchor": 1738314000000,
  "currentPeriodStart": 1738314000000,
  "currentPeriodEnd": 1740733200000,
  "trialStart": null,
  "trialEnd": null,
  "billingCycles": 1
}
```

#### `POST /v1/subscriptions/:id/resume`

```http
POST /v1/subscriptions/sub_kncday3rb1ebyawq/resume HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "subscription": {
    "id": "sub_kncday3rb1ebyawq",
    "customerId": "cus_qq18wsyb7zp6pzfp",
    "planId": "plan_k7j1f9bmdz8gv5k8",
    "quantity": 1,
    "cancelAtPeriodEnd": false,
    "canceledAt": null,
    "cancelReason": null,
    "endedAt": null,
    "pausedAt": null,
    "resumesAt": null,
    "couponId": null,
    "version": 4,
    "metadata": {},
    "createdAt": 1738314000000,
    "status": "active",
    "anchor": 1739178000000,
    "currentPeriodStart": 1739178000000,
    "currentPeriodEnd": 1741597200000,
    "trialStart": null,
    "trialEnd": null,
    "billingCycles": 2
  },
  "invoice": {
    "id": "inv_1zp7dv7sr51bz69w",
    "number": "INV-2025-000004",
    "customerId": "cus_qq18wsyb7zp6pzfp",
    "subscriptionId": "sub_kncday3rb1ebyawq",
    "currency": "EUR",
    "status": "paid",
    "lines": [
      {
        "id": "li_01gt1g1r55bqxkc6",
        "kind": "subscription",
        "description": "Team x 1 (10 Feb 2025 to 10 Mar 2025)",
        "quantity": 1,
        "unitAmount": 1500,
        "amount": 1500,
        "discountAmount": 0,
… (41 more lines)
```

#### `GET /v1/subscriptions/:id/upcoming-invoice`

```http
GET /v1/subscriptions/sub_xacj5bmcvxhrh5z1/upcoming-invoice HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "preview",
  "number": null,
  "customerId": "cus_qq18wsyb7zp6pzfp",
  "subscriptionId": "sub_xacj5bmcvxhrh5z1",
  "currency": "EUR",
  "status": "open",
  "lines": [
    {
      "id": "li_neeygy5c3m9wgc4h",
      "kind": "subscription",
      "description": "Team Plus (2025) x 5 (28 Feb 2025 to 31 Mar 2025)",
      "quantity": 5,
      "unitAmount": 2500,
      "amount": 12500,
      "discountAmount": 2500,
      "taxAmount": 1900,
      "taxable": true,
      "discountable": true,
      "planId": "plan_ra22ptp0m4d6v7vs",
      "periodStart": 1740733200000,
      "periodEnd": 1743411600000,
      "scheduledChangeId": "sch_e5w2vywy2k7dx5dd"
    }
  ],
  "subtotal": 12500,
  "discountTotal": 2500,
  "couponId": "cpn_pwva3r1yxcpepwng",
  "taxExclusive": 1900,
  "taxInclusive": 0,
  "taxBreakdown": [
    {
      "rateId": "tax_b026pmp8n6bs783x",
      "name": "VAT",
      "percentPpm": 190000,
      "inclusive": false,
      "taxableAmount": 10000,
      "taxAmount": 1900
    }
  ],
… (17 more lines)
```

#### `GET /v1/subscriptions/:id/invoices`

```http
GET /v1/subscriptions/sub_xacj5bmcvxhrh5z1/invoices HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "inv_djjvbtn0gec7v7e9",
      "number": "INV-2025-000001",
      "customerId": "cus_qq18wsyb7zp6pzfp",
      "subscriptionId": "sub_xacj5bmcvxhrh5z1",
      "currency": "EUR",
      "status": "paid",
      "lines": [
        {
          "id": "li_v1j70bhf2xd2d93p",
          "kind": "subscription",
          "description": "Team x 3 (31 Jan 2025 to 28 Feb 2025)",
          "quantity": 3,
          "unitAmount": 1500,
          "amount": 4500,
          "discountAmount": 900,
          "taxAmount": 684,
          "taxable": true,
          "discountable": true,
          "planId": "plan_k7j1f9bmdz8gv5k8",
          "periodStart": 1738314000000,
          "periodEnd": 1740733200000
        }
      ],
      "subtotal": 4500,
      "discountTotal": 900,
      "couponId": "cpn_pwva3r1yxcpepwng",
      "taxExclusive": 684,
      "taxInclusive": 0,
      "taxBreakdown": [
        {
          "rateId": "tax_b026pmp8n6bs783x",
          "name": "VAT",
          "percentPpm": 190000,
          "inclusive": false,
          "taxableAmount": 3600,
          "taxAmount": 684
        }
… (20 more lines)
```

#### `POST /v1/subscriptions/:id/usage`

```http
POST /v1/subscriptions/sub_kncday3rb1ebyawq/usage HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "meter": "calls",
  "quantity": 250,
  "idempotencyKey": "batch-2025-02-01"
}
```

```http
HTTP/1.1 201 Created
content-type: application/json; charset=utf-8

{
  "record": {
    "id": "use_vx7s21ds26j44rwz",
    "subscriptionId": "sub_kncday3rb1ebyawq",
    "meter": "calls",
    "quantity": 250,
    "timestamp": 1738314000000,
    "idempotencyKey": "batch-2025-02-01",
    "createdAt": 1738314000000
  },
  "duplicate": false
}
```

#### `POST /v1/subscriptions/:id/scheduled-changes`

```http
POST /v1/subscriptions/sub_xacj5bmcvxhrh5z1/scheduled-changes HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "atPeriodEnd": true,
  "planId": "plan_ra22ptp0m4d6v7vs",
  "quantity": 5
}
```

```http
HTTP/1.1 201 Created
content-type: application/json; charset=utf-8

{
  "id": "sch_e5w2vywy2k7dx5dd",
  "subscriptionId": "sub_xacj5bmcvxhrh5z1",
  "effectiveAt": 1740733200000,
  "action": {
    "type": "update",
    "planId": "plan_ra22ptp0m4d6v7vs",
    "quantity": 5,
    "coupon": null,
    "prorationBehavior": "create_prorations"
  },
  "alignedToRenewal": true,
  "status": "pending",
  "note": null,
  "createdAt": 1738314000000,
  "settledAt": null,
  "kinds": [
    "plan",
    "quantity"
  ],
  "landsOnRenewal": true
}
```

#### `GET /v1/subscriptions/:id/scheduled-changes`

```http
GET /v1/subscriptions/sub_xacj5bmcvxhrh5z1/scheduled-changes?status=pending HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "sch_gmvg921ejanb17q5",
      "subscriptionId": "sub_xacj5bmcvxhrh5z1",
      "effectiveAt": 1739523600000,
      "action": {
        "type": "update",
        "planId": null,
        "quantity": 4,
        "coupon": null,
        "prorationBehavior": "create_prorations"
      },
      "alignedToRenewal": false,
      "status": "pending",
      "note": null,
      "createdAt": 1738314000000,
      "settledAt": null,
      "kinds": [
        "quantity"
      ],
      "landsOnRenewal": false
    },
    {
      "id": "sch_e5w2vywy2k7dx5dd",
      "subscriptionId": "sub_xacj5bmcvxhrh5z1",
      "effectiveAt": 1740733200000,
      "action": {
        "type": "update",
        "planId": "plan_ra22ptp0m4d6v7vs",
        "quantity": 5,
        "coupon": null,
        "prorationBehavior": "create_prorations"
      },
      "alignedToRenewal": true,
      "status": "pending",
      "note": null,
      "createdAt": 1738314000000,
      "settledAt": null,
      "kinds": [
… (8 more lines)
```

#### `GET /v1/subscriptions/:id/scheduled-changes/:changeId`

```http
GET /v1/subscriptions/sub_xacj5bmcvxhrh5z1/scheduled-changes/sch_e5w2vywy2k7dx5dd HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "sch_e5w2vywy2k7dx5dd",
  "subscriptionId": "sub_xacj5bmcvxhrh5z1",
  "effectiveAt": 1740733200000,
  "action": {
    "type": "update",
    "planId": "plan_ra22ptp0m4d6v7vs",
    "quantity": 5,
    "coupon": null,
    "prorationBehavior": "create_prorations"
  },
  "alignedToRenewal": true,
  "status": "pending",
  "note": null,
  "createdAt": 1738314000000,
  "settledAt": null,
  "kinds": [
    "plan",
    "quantity"
  ],
  "landsOnRenewal": true
}
```

#### `POST /v1/subscriptions/:id/scheduled-changes/:changeId/cancel`

```http
POST /v1/subscriptions/sub_xacj5bmcvxhrh5z1/scheduled-changes/sch_gmvg921ejanb17q5/cancel HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "sch_gmvg921ejanb17q5",
  "subscriptionId": "sub_xacj5bmcvxhrh5z1",
  "effectiveAt": 1739523600000,
  "action": {
    "type": "update",
    "planId": null,
    "quantity": 4,
    "coupon": null,
    "prorationBehavior": "create_prorations"
  },
  "alignedToRenewal": false,
  "status": "canceled",
  "note": "canceled by request",
  "createdAt": 1738314000000,
  "settledAt": 1738314000000,
  "kinds": [
    "quantity"
  ],
  "landsOnRenewal": null
}
```

#### `GET /v1/invoices`

```http
GET /v1/invoices?limit=5 HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "inv_0cs9dd76az92f8py",
      "number": "INV-2025-000003",
      "customerId": "cus_qq18wsyb7zp6pzfp",
      "subscriptionId": "sub_kncday3rb1ebyawq",
      "currency": "EUR",
      "status": "open",
      "lines": [
        {
          "id": "li_gjbe70zn05na9dzp",
          "kind": "proration_credit",
          "description": "Unused time on Metered after 10 Feb 2025",
          "quantity": 1,
          "unitAmount": -321,
          "amount": -321,
          "discountAmount": 0,
          "taxAmount": -61,
          "taxable": true,
          "discountable": false,
          "planId": "plan_v3wrgfyr37ef4frc",
          "periodStart": null,
          "periodEnd": null
        },
        {
          "id": "li_vzw7g7p3zd3vcecz",
          "kind": "proration_charge",
          "description": "Remaining time on Team (10 Feb 2025 to 28 Feb 2025)",
          "quantity": 1,
          "unitAmount": 964,
          "amount": 964,
          "discountAmount": 0,
          "taxAmount": 183,
          "taxable": true,
          "discountable": false,
          "planId": "plan_k7j1f9bmdz8gv5k8",
          "periodStart": null,
          "periodEnd": null
        }
… (204 more lines)
```

#### `GET /v1/invoices/:id`

```http
GET /v1/invoices/inv_djjvbtn0gec7v7e9 HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "inv_djjvbtn0gec7v7e9",
  "number": "INV-2025-000001",
  "customerId": "cus_qq18wsyb7zp6pzfp",
  "subscriptionId": "sub_xacj5bmcvxhrh5z1",
  "currency": "EUR",
  "status": "paid",
  "lines": [
    {
      "id": "li_v1j70bhf2xd2d93p",
      "kind": "subscription",
      "description": "Team x 3 (31 Jan 2025 to 28 Feb 2025)",
      "quantity": 3,
      "unitAmount": 1500,
      "amount": 4500,
      "discountAmount": 900,
      "taxAmount": 684,
      "taxable": true,
      "discountable": true,
      "planId": "plan_k7j1f9bmdz8gv5k8",
      "periodStart": 1738314000000,
      "periodEnd": 1740733200000
    }
  ],
  "subtotal": 4500,
  "discountTotal": 900,
  "couponId": "cpn_pwva3r1yxcpepwng",
  "taxExclusive": 684,
  "taxInclusive": 0,
  "taxBreakdown": [
    {
      "rateId": "tax_b026pmp8n6bs783x",
      "name": "VAT",
      "percentPpm": 190000,
      "inclusive": false,
      "taxableAmount": 3600,
      "taxAmount": 684
    }
  ],
  "reverseCharge": false,
… (16 more lines)
```

#### `GET /v1/invoices/:id/render`

```http
GET /v1/invoices/inv_djjvbtn0gec7v7e9/render HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: text/plain; charset=utf-8

Billkeeper
Invoice INV-2025-000001    status: paid
Date: 31 Jan 2025    Due: 14 Feb 2025
Bill to: Anna E. Example <anna@example.com>
Period: 31 Jan 2025 to 28 Feb 2025

Description                               Qty    Amount (EUR)
-------------------------------------------------------------
Team x 3 (31 Jan 2025 to 28 Feb 2025)       3           45.00
  discount                                              -9.00
-------------------------------------------------------------
Subtotal                                                45.00
Discount                                                -9.00
VAT 19%                                                  6.84
Total                                                   42.84
Amount due                                               0.00
```

#### `GET /v1/invoices/:id/payments`

```http
GET /v1/invoices/inv_djjvbtn0gec7v7e9/payments HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "pay_n6k8b615vywh6w1m",
      "invoiceId": "inv_djjvbtn0gec7v7e9",
      "customerId": "cus_qq18wsyb7zp6pzfp",
      "amount": 4284,
      "currency": "EUR",
      "status": "succeeded",
      "gatewayRef": "ch_fake_000001",
      "failureCode": null,
      "failureMessage": null,
      "refunded": 0,
      "attempt": 1,
      "createdAt": 1738314000000
    }
  ]
}
```

#### `POST /v1/invoices/:id/pay`

```http
POST /v1/invoices/inv_z0qkymvey3wsbs6f/pay HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "outcome": "paid",
  "invoice": {
    "id": "inv_z0qkymvey3wsbs6f",
    "number": "INV-2025-000005",
    "customerId": "cus_xc2sh7s6yhdm03fk",
    "subscriptionId": "sub_xz56e7zjv6y46p0e",
    "currency": "EUR",
    "status": "paid",
    "lines": [
      {
        "id": "li_1dnnbxw4x9wk33vg",
        "kind": "subscription",
        "description": "Team x 1 (10 Feb 2025 to 10 Mar 2025)",
        "quantity": 1,
        "unitAmount": 1500,
        "amount": 1500,
        "discountAmount": 0,
        "taxAmount": 0,
        "taxable": true,
        "discountable": true,
        "planId": "plan_k7j1f9bmdz8gv5k8",
        "periodStart": 1739178000000,
        "periodEnd": 1741597200000
      }
    ],
    "subtotal": 1500,
    "discountTotal": 0,
    "couponId": null,
    "taxExclusive": 0,
    "taxInclusive": 0,
    "taxBreakdown": [],
    "reverseCharge": false,
    "total": 1500,
    "balanceCredited": 0,
    "creditApplied": 0,
    "amountDue": 1500,
    "amountPaid": 1500,
    "periodStart": 1739178000000,
    "periodEnd": 1741597200000,
… (10 more lines)
```

#### `POST /v1/invoices/:id/mark-paid`

```http
POST /v1/invoices/inv_63ytf1vhhttw34z8/mark-paid HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "reference": "wire-2025-0042"
}
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "inv_63ytf1vhhttw34z8",
  "number": "INV-2025-000006",
  "customerId": "cus_xc2sh7s6yhdm03fk",
  "subscriptionId": "sub_ex2jhtrnh16579xn",
  "currency": "EUR",
  "status": "paid",
  "lines": [
    {
      "id": "li_pjs0fhpaexh66g1c",
      "kind": "subscription",
      "description": "Team x 1 (10 Feb 2025 to 10 Mar 2025)",
      "quantity": 1,
      "unitAmount": 1500,
      "amount": 1500,
      "discountAmount": 0,
      "taxAmount": 0,
      "taxable": true,
      "discountable": true,
      "planId": "plan_k7j1f9bmdz8gv5k8",
      "periodStart": 1739178000000,
      "periodEnd": 1741597200000
    }
  ],
  "subtotal": 1500,
  "discountTotal": 0,
  "couponId": null,
  "taxExclusive": 0,
  "taxInclusive": 0,
  "taxBreakdown": [],
  "reverseCharge": false,
  "total": 1500,
  "balanceCredited": 0,
  "creditApplied": 0,
  "amountDue": 1500,
  "amountPaid": 1500,
  "periodStart": 1739178000000,
  "periodEnd": 1741597200000,
  "createdAt": 1739178000000,
  "finalizedAt": 1739178000000,
… (7 more lines)
```

#### `POST /v1/invoices/:id/void`

```http
POST /v1/invoices/inv_3r4x1fwhcde6ptma/void HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "inv_3r4x1fwhcde6ptma",
  "number": "INV-2025-000007",
  "customerId": "cus_xc2sh7s6yhdm03fk",
  "subscriptionId": "sub_ydyt56br02zg71ms",
  "currency": "EUR",
  "status": "void",
  "lines": [
    {
      "id": "li_5xdtncfyfjt44062",
      "kind": "subscription",
      "description": "Team x 1 (10 Feb 2025 to 10 Mar 2025)",
      "quantity": 1,
      "unitAmount": 1500,
      "amount": 1500,
      "discountAmount": 0,
      "taxAmount": 0,
      "taxable": true,
      "discountable": true,
      "planId": "plan_k7j1f9bmdz8gv5k8",
      "periodStart": 1739178000000,
      "periodEnd": 1741597200000
    }
  ],
  "subtotal": 1500,
  "discountTotal": 0,
  "couponId": null,
  "taxExclusive": 0,
  "taxInclusive": 0,
  "taxBreakdown": [],
  "reverseCharge": false,
  "total": 1500,
  "balanceCredited": 0,
  "creditApplied": 0,
  "amountDue": 1500,
  "amountPaid": 0,
  "periodStart": 1739178000000,
  "periodEnd": 1741597200000,
  "createdAt": 1739178000000,
  "finalizedAt": 1739178000000,
… (7 more lines)
```

#### `POST /v1/invoices/:id/uncollectible`

```http
POST /v1/invoices/inv_cvfw2c6hpered0xj/uncollectible HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "inv_cvfw2c6hpered0xj",
  "number": "INV-2025-000008",
  "customerId": "cus_xc2sh7s6yhdm03fk",
  "subscriptionId": "sub_3pf0kmr5scv2qz6v",
  "currency": "EUR",
  "status": "uncollectible",
  "lines": [
    {
      "id": "li_1ng5pgj8rj1bk493",
      "kind": "subscription",
      "description": "Team x 1 (10 Feb 2025 to 10 Mar 2025)",
      "quantity": 1,
      "unitAmount": 1500,
      "amount": 1500,
      "discountAmount": 0,
      "taxAmount": 0,
      "taxable": true,
      "discountable": true,
      "planId": "plan_k7j1f9bmdz8gv5k8",
      "periodStart": 1739178000000,
      "periodEnd": 1741597200000
    }
  ],
  "subtotal": 1500,
  "discountTotal": 0,
  "couponId": null,
  "taxExclusive": 0,
  "taxInclusive": 0,
  "taxBreakdown": [],
  "reverseCharge": false,
  "total": 1500,
  "balanceCredited": 0,
  "creditApplied": 0,
  "amountDue": 1500,
  "amountPaid": 0,
  "periodStart": 1739178000000,
  "periodEnd": 1741597200000,
  "createdAt": 1739178000000,
  "finalizedAt": 1739178000000,
… (7 more lines)
```

#### `POST /v1/refunds`

```http
POST /v1/refunds HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "paymentId": "pay_n6k8b615vywh6w1m",
  "amount": 500,
  "reason": "goodwill"
}
```

```http
HTTP/1.1 201 Created
content-type: application/json; charset=utf-8

{
  "refund": {
    "id": "re_my67pwvk05h6mcvg",
    "paymentId": "pay_n6k8b615vywh6w1m",
    "invoiceId": "inv_djjvbtn0gec7v7e9",
    "customerId": "cus_qq18wsyb7zp6pzfp",
    "amount": 500,
    "currency": "EUR",
    "reason": "goodwill",
    "gatewayRef": "refund_gyzc34g7ywtvd5yq",
    "createdAt": 1739178000000
  },
  "creditNote": {
    "id": "cn_8c5kya09c6kak4h0",
    "number": "CN-2025-000001",
    "invoiceId": "inv_djjvbtn0gec7v7e9",
    "customerId": "cus_qq18wsyb7zp6pzfp",
    "amount": 500,
    "currency": "EUR",
    "kind": "refund",
    "reason": "goodwill",
    "createdAt": 1739178000000
  },
  "payment": {
    "id": "pay_n6k8b615vywh6w1m",
    "invoiceId": "inv_djjvbtn0gec7v7e9",
    "customerId": "cus_qq18wsyb7zp6pzfp",
    "amount": 4284,
    "currency": "EUR",
    "status": "succeeded",
    "gatewayRef": "ch_fake_000001",
    "failureCode": null,
    "failureMessage": null,
    "refunded": 500,
    "attempt": 1,
    "createdAt": 1738314000000
  }
}
```

#### `GET /v1/exports/invoices.csv`

```http
GET /v1/exports/invoices.csv?from=2025-01-01T00:00:00Z&to=2025-03-01T00:00:00Z HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: text/csv; charset=utf-8

invoice,status,customer,currency,line,kind,quantity,amount,discount,tax,period_start,period_end
"INV-2025-000001","paid","cus_qq18wsyb7zp6pzfp","EUR","Team x 3 (31 Jan 2025 to 28 Feb 2025)","subscription","3","45.00","9.00","6.84","2025-01-31T09:00:00.000Z","2025-02-28T09:00:00.000Z"
"INV-2025-000002","paid","cus_qq18wsyb7zp6pzfp","EUR","Metered x 1 (31 Jan 2025 to 28 Feb 2025)","subscription","1","5.00","0.00","0.95","2025-01-31T09:00:00.000Z","2025-02-28T09:00:00.000Z"
"INV-2025-000003","open","cus_qq18wsyb7zp6pzfp","EUR","Unused time on Metered after 10 Feb 2025","proration_credit","1","-3.21","0.00","-0.61","",""
"INV-2025-000003","open","cus_qq18wsyb7zp6pzfp","EUR","Remaining time on Team (10 Feb 2025 to 28 Feb 2025)","proration_charge","1","9.64","0.00","1.83","",""
"INV-2025-000004","paid","cus_qq18wsyb7zp6pzfp","EUR","Team x 1 (10 Feb 2025 to 10 Mar 2025)","subscription","1","15.00","0.00","2.85","2025-02-10T09:00:00.000Z","2025-03-10T09:00:00.000Z"
"INV-2025-000007","void","cus_xc2sh7s6yhdm03fk","EUR","Team x 1 (10 Feb 2025 to 10 Mar 2025)","subscription","1","15.00","0.00","0.00","2025-02-10T09:00:00.000Z","2025-03-10T09:00:00.000Z"
"INV-2025-000006","paid","cus_xc2sh7s6yhdm03fk","EUR","Team x 1 (10 Feb 2025 to 10 Mar 2025)","subscription","1","15.00","0.00","0.00","2025-02-10T09:00:00.000Z","2025-03-10T09:00:00.000Z"
"INV-2025-000008","uncollectible","cus_xc2sh7s6yhdm03fk","EUR","Team x 1 (10 Feb 2025 to 10 Mar 2025)","subscription","1","15.00","0.00","0.00","2025-02-10T09:00:00.000Z","2025-03-10T09:00:00.000Z"
"INV-2025-000005","paid","cus_xc2sh7s6yhdm03fk","EUR","Team x 1 (10 Feb 2025 to 10 Mar 2025)","subscription","1","15.00","0.00","0.00","2025-02-10T09:00:00.000Z","2025-03-10T09:00:00.000Z"
```

#### `POST /v1/run`

```http
POST /v1/run HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "processed": 1,
  "invoices": 1,
  "collected": [
    {
      "outcome": "paid",
      "invoice": {
        "id": "inv_0cs9dd76az92f8py",
        "number": "INV-2025-000003",
        "customerId": "cus_qq18wsyb7zp6pzfp",
        "subscriptionId": "sub_kncday3rb1ebyawq",
        "currency": "EUR",
        "status": "paid",
        "lines": [
          {
            "id": "li_gjbe70zn05na9dzp",
            "kind": "proration_credit",
            "description": "Unused time on Metered after 10 Feb 2025",
            "quantity": 1,
            "unitAmount": -321,
            "amount": -321,
            "discountAmount": 0,
            "taxAmount": -61,
            "taxable": true,
            "discountable": false,
            "planId": "plan_v3wrgfyr37ef4frc",
            "periodStart": null,
            "periodEnd": null
          },
          {
            "id": "li_vzw7g7p3zd3vcecz",
            "kind": "proration_charge",
            "description": "Remaining time on Team (10 Feb 2025 to 28 Feb 2025)",
            "quantity": 1,
            "unitAmount": 964,
            "amount": 964,
            "discountAmount": 0,
            "taxAmount": 183,
            "taxable": true,
            "discountable": false,
… (101 more lines)
```

#### `GET /v1/reports/overview`

```http
GET /v1/reports/overview HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "subscriptionsByStatus": {
    "active": 4,
    "past_due": 2
  },
  "mrr": {
    "EUR": 20000
  },
  "openInvoices": 0,
  "lastEventSeq": 82
}
```

#### `GET /v1/reports/mrr`

```http
GET /v1/reports/mrr HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "mrr": {
    "EUR": 20000
  },
  "arr": {
    "EUR": 240000
  },
  "subscriptions": 6,
  "byPlan": [
    {
      "planId": "plan_ra22ptp0m4d6v7vs",
      "name": "Team Plus (2025)",
      "currency": "EUR",
      "subscriptions": 1,
      "mrr": 12500
    },
    {
      "planId": "plan_k7j1f9bmdz8gv5k8",
      "name": "Team",
      "currency": "EUR",
      "subscriptions": 5,
      "mrr": 7500
    }
  ]
}
```

#### `GET /v1/reports/mrr-forecast`

```http
GET /v1/reports/mrr-forecast?months=3&currency=EUR HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "asOf": 1740733200000,
  "months": 3,
  "currencies": [
    {
      "currency": "EUR",
      "opening": 20000,
      "subscriptions": 6,
      "months": [
        {
          "month": "2025-03",
          "at": 1740787200000,
          "opening": 20000,
          "new": 0,
          "expansion": 0,
          "contraction": 0,
          "churn": 0,
          "closing": 20000,
          "atRisk": 3000,
          "subscriptions": 6
        },
        {
          "month": "2025-04",
          "at": 1743465600000,
          "opening": 20000,
          "new": 0,
          "expansion": 0,
          "contraction": 0,
          "churn": 0,
          "closing": 20000,
          "atRisk": 3000,
          "subscriptions": 6
        },
        {
          "month": "2025-05",
          "at": 1746057600000,
          "opening": 20000,
          "new": 0,
          "expansion": 0,
          "contraction": 0,
… (9 more lines)
```

#### `GET /v1/reports/aging`

```http
GET /v1/reports/aging HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "buckets": [
    {
      "label": "current",
      "invoices": 0,
      "amount": {}
    },
    {
      "label": "1-30 days",
      "invoices": 0,
      "amount": {}
    },
    {
      "label": "31-60 days",
      "invoices": 0,
      "amount": {}
    },
    {
      "label": "61-90 days",
      "invoices": 0,
      "amount": {}
    },
    {
      "label": "over 90 days",
      "invoices": 0,
      "amount": {}
    }
  ]
}
```

#### `GET /v1/reports/revenue`

```http
GET /v1/reports/revenue?from=2025-01-01T00:00:00Z&to=2025-03-01T00:00:00Z HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "from": 1735689600000,
  "to": 1740787200000,
  "invoiced": {
    "EUR": 23829
  },
  "collected": {
    "EUR": 22079
  },
  "refunded": {
    "EUR": 500
  },
  "tax": {
    "EUR": 3086
  },
  "discounts": {
    "EUR": 3400
  },
  "invoices": 8
}
```

#### `GET /v1/catalog`

```http
GET /v1/catalog HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "version": 1,
  "exportedAt": 1740733200000,
  "plans": [
    {
      "id": "plan_k7j1f9bmdz8gv5k8",
      "name": "Team",
      "currency": "EUR",
      "interval": {
        "unit": "month",
        "count": 1
      },
      "pricing": {
        "model": "per_unit",
        "unitAmount": 1500
      },
      "usage": null,
      "trialDays": 0,
      "metadata": {},
      "active": true,
      "createdAt": 1738314000000
    },
    {
      "id": "plan_ra22ptp0m4d6v7vs",
      "name": "Team Plus (2025)",
      "currency": "EUR",
      "interval": {
        "unit": "month",
        "count": 1
      },
      "pricing": {
        "model": "per_unit",
        "unitAmount": 2500
      },
      "usage": null,
      "trialDays": 0,
      "metadata": {},
      "active": true,
      "createdAt": 1738314000000
    },
… (91 more lines)
```

#### `POST /v1/catalog`

```http
POST /v1/catalog HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "version": 1,
  "plans": [
    {
      "name": "Imported",
      "currency": "EUR",
      "interval": {
        "unit": "year",
        "count": 1
      },
      "pricing": {
        "model": "flat",
        "amount": 12000
      }
    }
  ],
  "coupons": [],
  "taxRates": []
}
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "plans": 1,
  "coupons": 0,
  "taxRates": 0,
  "skipped": []
}
```

#### `GET /v1/currencies`

```http
GET /v1/currencies HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "code": "AED",
      "exponent": 2,
      "name": "AED",
      "symbol": "AED"
    },
    {
      "code": "AUD",
      "exponent": 2,
      "name": "Australian dollar",
      "symbol": "A$"
    },
    {
      "code": "BHD",
      "exponent": 3,
      "name": "Bahraini dinar",
      "symbol": "BD"
    },
    {
      "code": "BRL",
      "exponent": 2,
      "name": "Brazilian real",
      "symbol": "R$"
    },
    {
      "code": "CAD",
      "exponent": 2,
      "name": "Canadian dollar",
      "symbol": "CA$"
    },
    {
      "code": "CHF",
      "exponent": 2,
      "name": "Swiss franc",
      "symbol": "CHF"
    },
    {
      "code": "CLP",
… (186 more lines)
```

#### `GET /metrics`

```http
GET /metrics HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: text/plain; version=0.0.4

# HELP billkeeper_subscriptions Subscriptions by status
# TYPE billkeeper_subscriptions gauge
billkeeper_subscriptions{status="active"} 4
billkeeper_subscriptions{status="past_due"} 2
# HELP billkeeper_mrr_minor_units Monthly recurring revenue by currency, in minor units
# TYPE billkeeper_mrr_minor_units gauge
billkeeper_mrr_minor_units{currency="EUR"} 20000
# HELP billkeeper_due_subscriptions Subscriptions waiting for a billing run
# TYPE billkeeper_due_subscriptions gauge
billkeeper_due_subscriptions 0
# HELP billkeeper_invoices_awaiting_charge Open invoices never charged
# TYPE billkeeper_invoices_awaiting_charge gauge
billkeeper_invoices_awaiting_charge 0
# HELP billkeeper_invoices_due_for_retry Open invoices whose retry time has come
# TYPE billkeeper_invoices_due_for_retry gauge
billkeeper_invoices_due_for_retry 0
… (30 more lines)
```

#### `GET /v1/reports/integrity`

```http
GET /v1/reports/integrity HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "ok": true,
  "checked": {
    "customers": 2,
    "invoices": 9,
    "subscriptions": 6,
    "payments": 11
  },
  "findings": []
}
```

#### `GET /v1/customers/:id/statement`

```http
GET /v1/customers/cus_qq18wsyb7zp6pzfp/statement?from=2025-01-01T00:00:00Z&to=2025-03-01T00:00:00Z HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "customerId": "cus_qq18wsyb7zp6pzfp",
  "currency": "EUR",
  "from": 1735689600000,
  "to": 1740787200000,
  "openingOwed": 0,
  "closingOwed": 765,
  "creditBalance": 250,
  "lines": [
    {
      "at": 1738314000000,
      "kind": "invoice",
      "reference": "INV-2025-000001",
      "description": "Invoice INV-2025-000001",
      "amount": 4284,
      "balanceOwed": 4284
    },
    {
      "at": 1738314000000,
      "kind": "invoice",
      "reference": "INV-2025-000002",
      "description": "Invoice INV-2025-000002",
      "amount": 595,
      "balanceOwed": 4879
    },
    {
      "at": 1738314000000,
      "kind": "payment",
      "reference": "pay_7q2r1sea3t38eep9",
      "description": "Payment for INV-2025-000002",
      "amount": -595,
      "balanceOwed": 4284
    },
    {
      "at": 1738314000000,
      "kind": "payment",
      "reference": "pay_n6k8b615vywh6w1m",
      "description": "Payment for INV-2025-000001",
      "amount": -4284,
      "balanceOwed": 0
… (70 more lines)
```

#### `GET /v1/search/customers`

```http
GET /v1/search/customers?q=anna HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "cus_qq18wsyb7zp6pzfp",
      "email": "anna@example.com",
      "name": "Anna E. Example",
      "country": "DE",
      "region": null,
      "taxId": null,
      "business": false,
      "metadata": {
        "crm": "A-42"
      },
      "currency": "EUR",
      "balance": 0,
      "createdAt": 1738314000000,
      "deletedAt": null
    }
  ]
}
```

#### `GET /v1/search/invoices`

```http
GET /v1/search/invoices?customerId=cus_qq18wsyb7zp6pzfp&status=paid&limit=5 HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "inv_k12hs9bfq458mbeq",
      "number": "INV-2025-000009",
      "customerId": "cus_qq18wsyb7zp6pzfp",
      "subscriptionId": "sub_xacj5bmcvxhrh5z1",
      "currency": "EUR",
      "status": "paid",
      "lines": [
        {
          "id": "li_7mef3rnbysqnmq8k",
          "kind": "subscription",
          "description": "Team Plus (2025) x 5 (28 Feb 2025 to 31 Mar 2025)",
          "quantity": 5,
          "unitAmount": 2500,
          "amount": 12500,
          "discountAmount": 2500,
          "taxAmount": 1900,
          "taxable": true,
          "discountable": true,
          "planId": "plan_ra22ptp0m4d6v7vs",
          "periodStart": 1740733200000,
          "periodEnd": 1743411600000,
          "scheduledChangeId": "sch_e5w2vywy2k7dx5dd"
        }
      ],
      "subtotal": 12500,
      "discountTotal": 2500,
      "couponId": "cpn_pwva3r1yxcpepwng",
      "taxExclusive": 1900,
      "taxInclusive": 0,
      "taxBreakdown": [
        {
          "rateId": "tax_b026pmp8n6bs783x",
          "name": "VAT",
          "percentPpm": 190000,
          "inclusive": false,
          "taxableAmount": 10000,
          "taxAmount": 1900
… (260 more lines)
```

#### `GET /v1/events`

```http
GET /v1/events?after=0&limit=3 HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "evt_e6mcqk1qrhqzb0sd",
      "seq": 1,
      "type": "customer.created",
      "subject": "cus_qq18wsyb7zp6pzfp",
      "customerId": "cus_qq18wsyb7zp6pzfp",
      "data": {
        "email": "anna@example.com"
      },
      "createdAt": 1738314000000
    },
    {
      "id": "evt_425rww0f3srffv64",
      "seq": 2,
      "type": "customer.updated",
      "subject": "cus_qq18wsyb7zp6pzfp",
      "customerId": "cus_qq18wsyb7zp6pzfp",
      "data": {
        "fields": [
          "name"
        ]
      },
      "createdAt": 1738314000000
    },
    {
      "id": "evt_vf1vrgvyzqb6bq2w",
      "seq": 3,
      "type": "plan.created",
      "subject": "plan_k7j1f9bmdz8gv5k8",
      "customerId": null,
      "data": {
        "name": "Team"
      },
      "createdAt": 1738314000000
    }
  ],
  "next": 3
}
```

#### `POST /v1/webhooks`

```http
POST /v1/webhooks HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "url": "https://hooks.example.com/billkeeper",
  "events": [
    "invoice.paid",
    "subscription.*"
  ]
}
```

```http
HTTP/1.1 201 Created
content-type: application/json; charset=utf-8

{
  "id": "whk_nag17mshnsh8g1h6",
  "url": "https://hooks.example.com/billkeeper",
  "secret": "whsec_c68dc4c8a7b1168e95638aae34d49acbddc4f96a73971412",
  "events": [
    "invoice.paid",
    "subscription.*"
  ],
  "active": true,
  "createdAt": 1738314000000
}
```

#### `GET /v1/webhooks`

```http
GET /v1/webhooks HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "whk_nag17mshnsh8g1h6",
      "url": "https://hooks.example.com/billkeeper",
      "secret": "whsec_c68d***",
      "events": [
        "invoice.paid",
        "subscription.*"
      ],
      "active": true,
      "createdAt": 1738314000000
    }
  ]
}
```

#### `PATCH /v1/webhooks/:id`

```http
PATCH /v1/webhooks/whk_nag17mshnsh8g1h6 HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
content-type: application/json

{
  "active": false
}
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "id": "whk_nag17mshnsh8g1h6",
  "url": "https://hooks.example.com/billkeeper",
  "secret": "whsec_c68d***",
  "events": [
    "invoice.paid",
    "subscription.*"
  ],
  "active": false,
  "createdAt": 1738314000000
}
```

#### `DELETE /v1/webhooks/:id`

```http
DELETE /v1/webhooks/whk_nag17mshnsh8g1h6 HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "deleted": true
}
```

#### `GET /v1/webhooks/:id/deliveries`

```http
GET /v1/webhooks/whk_nag17mshnsh8g1h6/deliveries HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "items": [
    {
      "id": "dlv_xstbe814tzs3cezb",
      "webhookId": "whk_nag17mshnsh8g1h6",
      "eventSeq": 75,
      "status": "pending",
      "attempts": 0,
      "nextAttemptAt": 1740733200000,
      "lastStatusCode": null,
      "lastError": null,
      "createdAt": 1740733200000,
      "deliveredAt": null
    },
    {
      "id": "dlv_gga2tk9nz4ggba6v",
      "webhookId": "whk_nag17mshnsh8g1h6",
      "eventSeq": 73,
      "status": "pending",
      "attempts": 0,
      "nextAttemptAt": 1740733200000,
      "lastStatusCode": null,
      "lastError": null,
      "createdAt": 1740733200000,
      "deliveredAt": null
    },
    {
      "id": "dlv_f0619999seekkjwx",
      "webhookId": "whk_nag17mshnsh8g1h6",
      "eventSeq": 82,
      "status": "pending",
      "attempts": 0,
      "nextAttemptAt": 1740733200000,
      "lastStatusCode": null,
      "lastError": null,
      "createdAt": 1740733200000,
      "deliveredAt": null
    },
    {
      "id": "dlv_e15smqn9672v0ey8",
… (348 more lines)
```

#### `POST /v1/webhooks/dispatch`

```http
POST /v1/webhooks/dispatch HTTP/1.1
authorization: Bearer <BILLKEEPER_API_KEY>
```

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{
  "attempted": 32,
  "delivered": 0,
  "retrying": 32,
  "dead": 0
}
```

<!-- examples:end -->

## Route reference

<!-- reference:start (generated by npm run docs:api; do not edit by hand) -->

| Method | Path | What it does | Query | Body (`*` required) | Returns |
| --- | --- | --- | --- | --- | --- |
| POST | `/v1/customers` | Create a customer |  | email*, name*, country, region, taxId, business, metadata | 201 Customer |
| GET | `/v1/customers` | List customers (by id) | limit, after |  | 200 { items: Customer[], next } |
| GET | `/v1/customers/:id` | Get a customer |  |  | 200 Customer |
| PATCH | `/v1/customers/:id` | Update a customer |  | email, name, country, region, taxId, business, metadata | 200 Customer |
| DELETE | `/v1/customers/:id` | Delete a customer with no live subscription or open invoice |  |  | 200 Customer |
| GET | `/v1/customers/:id/subscriptions` | A customer's subscriptions |  |  | 200 { items: Subscription[] } |
| GET | `/v1/customers/:id/invoices` | A customer's invoices | status |  | 200 { items: Invoice[] } |
| GET | `/v1/customers/:id/balance` | A customer's credit balance and its ledger |  |  | 200 { balance, currency, entries: BalanceEntry[] } |
| POST | `/v1/customers/:id/balance` | Add or remove account credit |  | amount*, reason* | 200 Customer |
| GET | `/v1/customers/:id/credit-notes` | A customer's credit notes |  |  | 200 { items: CreditNote[] } |
| POST | `/v1/plans` | Create a plan |  | name*, currency*, interval*, pricing*, usage, trialDays, metadata | 201 Plan |
| GET | `/v1/plans` | List plans | active |  | 200 { items: Plan[] } |
| GET | `/v1/plans/:id` | Get a plan |  |  | 200 Plan |
| PATCH | `/v1/plans/:id` | Rename, archive or restore a plan (prices never change) |  | name, active, metadata | 200 Plan |
| POST | `/v1/coupons` | Create a coupon |  | code*, name, kind*, percentOff, amountOff, currency, duration*, durationInvoices, maxRedemptions, expiresAt, appliesToPlans, minSubtotal | 201 Coupon |
| GET | `/v1/coupons` | List coupons |  |  | 200 { items: Coupon[] } |
| GET | `/v1/coupons/:id` | Get a coupon |  |  | 200 Coupon |
| PATCH | `/v1/coupons/:id` | Deactivate a coupon (active: false) |  | active* | 200 Coupon |
| POST | `/v1/tax-rates` | Create a tax rate |  | name*, country*, region, percent*, inclusive | 201 TaxRate |
| GET | `/v1/tax-rates` | Tax rates and the tax configuration |  |  | 200 { items: TaxRate[], config: TaxConfig } |
| PUT | `/v1/tax-config` | Set the tax configuration |  | sellerCountry, reverseChargeCountries, rounding | 200 TaxConfig |
| GET | `/v1/dunning-policy` | The dunning policy |  |  | 200 DunningPolicy |
| PUT | `/v1/dunning-policy` | Set the dunning policy |  | retryDays*, finalAction | 200 DunningPolicy |
| POST | `/v1/subscriptions` | Start a subscription (and invoice its first period unless it starts with a trial) |  | customerId*, planId*, quantity, trialDays, couponCode, startAt, metadata | 201 { subscription: Subscription, invoice: Invoice \| null, collection: CollectResult \| null } |
| GET | `/v1/subscriptions` | List subscriptions (by id) | status, limit, after |  | 200 { items: Subscription[], next } |
| GET | `/v1/subscriptions/:id` | Get a subscription |  |  | 200 Subscription |
| PATCH | `/v1/subscriptions/:id` | Change the plan or quantity now, with proration |  | planId, quantity, prorationBehavior | 200 { subscription: Subscription, invoice: Invoice \| null } |
| POST | `/v1/subscriptions/:id/cancel` | Cancel at period end (default) or now |  | atPeriodEnd, reason, creditUnused | 200 { subscription: Subscription, invoice: Invoice \| null, credited } |
| POST | `/v1/subscriptions/:id/undo-cancel` | Withdraw a cancellation at period end |  |  | 200 Subscription |
| POST | `/v1/subscriptions/:id/pause` | Pause, optionally until a date |  | resumesAt | 200 Subscription |
| POST | `/v1/subscriptions/:id/resume` | Resume a paused subscription now |  |  | 200 { subscription: Subscription, invoice: Invoice \| null } |
| GET | `/v1/subscriptions/:id/upcoming-invoice` | The next invoice the billing run will issue, scheduled changes included (a draft) |  |  | 200 Invoice |
| GET | `/v1/subscriptions/:id/invoices` | A subscription's invoices |  |  | 200 { items: Invoice[] } |
| POST | `/v1/subscriptions/:id/usage` | Record metered usage (201 the first time, 200 for a repeated idempotencyKey) |  | meter*, quantity*, timestamp, idempotencyKey* | 201 { record: UsageRecord, duplicate }; 200 { record: UsageRecord, duplicate } |
| POST | `/v1/subscriptions/:id/scheduled-changes` (strict) | Schedule a plan, quantity or coupon change, or a cancellation |  | effectiveAt, atPeriodEnd, planId, quantity, couponCode, removeCoupon, prorationBehavior, cancel, reason, creditUnused | 201 ScheduledChange |
| GET | `/v1/subscriptions/:id/scheduled-changes` (strict) | A subscription's scheduled changes, by effective date | status, kind, from, to, limit, after |  | 200 { items: ScheduledChange[], next } |
| GET | `/v1/subscriptions/:id/scheduled-changes/:changeId` (strict) | Get one scheduled change |  |  | 200 ScheduledChange |
| POST | `/v1/subscriptions/:id/scheduled-changes/:changeId/cancel` (strict) | Withdraw a pending scheduled change (it is kept, as canceled) |  |  | 200 ScheduledChange |
| GET | `/v1/invoices` | List invoices (by id) | status, limit, after |  | 200 { items: Invoice[], next } |
| GET | `/v1/invoices/:id` | Get an invoice |  |  | 200 Invoice |
| GET | `/v1/invoices/:id/render` | An invoice as plain text or HTML | format |  | 200 text/plain; charset=utf-8; 200 text/html; charset=utf-8 |
| GET | `/v1/invoices/:id/payments` | An invoice's payments |  |  | 200 { items: Payment[] } |
| POST | `/v1/invoices/:id/pay` | Charge an open invoice now |  |  | 200 CollectResult |
| POST | `/v1/invoices/:id/mark-paid` | Record a payment made another way |  | reference* | 200 Invoice |
| POST | `/v1/invoices/:id/void` | Void an open invoice |  |  | 200 Invoice |
| POST | `/v1/invoices/:id/uncollectible` | Write off an open invoice |  |  | 200 Invoice |
| POST | `/v1/refunds` | Refund a payment to the card or to the balance |  | paymentId*, amount, reason, toBalance | 201 { refund: Refund, creditNote: CreditNote, payment: Payment } |
| GET | `/v1/exports/invoices.csv` | Invoices issued in a date range, as CSV | from, to |  | 200 text/csv; charset=utf-8 |
| POST | `/v1/run` | Bill everything that is due now |  |  | 200 { processed, invoices, collected: CollectResult[], errors: { subscriptionId, message }[] } |
| GET | `/v1/reports/overview` | Subscriptions by status, MRR, open invoices |  |  | 200 { subscriptionsByStatus, mrr, openInvoices, lastEventSeq } |
| GET | `/v1/reports/mrr` | Monthly recurring revenue by plan |  |  | 200 { mrr, arr, subscriptions, byPlan: { planId, name, currency, subscriptions, mrr }[] } |
| GET | `/v1/reports/mrr-forecast` (strict) | What the MRR report will say on the first of each coming month (docs/mrr-forecast.md) | months, currency |  | 200 MrrForecast |
| GET | `/v1/reports/aging` | Open invoices by how overdue they are |  |  | 200 { buckets: { label, invoices, amount }[] } |
| GET | `/v1/reports/revenue` | Invoiced, collected, refunded, tax and discounts in a date range | from, to |  | 200 { from, to, invoiced, collected, refunded, tax, discounts, invoices } |
| GET | `/v1/catalog` | Export plans, coupons, tax rates and policies |  |  | 200 { version, exportedAt, plans: Plan[], coupons: Coupon[], taxRates: TaxRate[], taxConfig: TaxConfig, dunning: DunningPolicy } |
| POST | `/v1/catalog` | Import a catalog export (existing names and codes are skipped) |  | version*, plans*, coupons, taxRates | 200 { plans, coupons, taxRates, skipped: string[] } |
| GET | `/v1/currencies` | Supported currencies |  |  | 200 { items: Currency[] } |
| GET | `/metrics` | Prometheus metrics |  |  | 200 text/plain; version=0.0.4 |
| GET | `/v1/reports/integrity` | Re-check balances, invoice arithmetic, numbering and due times |  |  | 200 { ok, checked, findings: { severity, check, subject, message }[] } |
| GET | `/v1/customers/:id/statement` | A customer's statement of account | from, to |  | 200 Statement |
| GET | `/v1/search/customers` | Find customers by name or email | q*, limit |  | 200 { items: Customer[] } |
| GET | `/v1/search/invoices` | Find invoices | status, customerId, minTotal, maxTotal, from, to, overdue, limit |  | 200 { items: Invoice[] } |
| GET | `/v1/events` | The event log, in order | after, limit, type, customerId |  | 200 { items: Event[], next } |
| POST | `/v1/webhooks` | Add a webhook endpoint |  | url*, events | 201 Webhook |
| GET | `/v1/webhooks` | List webhook endpoints (secrets masked) |  |  | 200 { items: Webhook[] } |
| PATCH | `/v1/webhooks/:id` | Turn a webhook endpoint on or off |  | active* | 200 Webhook |
| DELETE | `/v1/webhooks/:id` | Delete a webhook endpoint |  |  | 200 { deleted } |
| GET | `/v1/webhooks/:id/deliveries` | Recent deliveries to an endpoint | limit |  | 200 { items: Delivery[] } |
| POST | `/v1/webhooks/dispatch` | Send due webhook deliveries now |  |  | 200 { attempted, delivered, retrying, dead } |

<!-- reference:end -->
