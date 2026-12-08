# Troubleshooting

This guide explains what an error means and what to do about it. It covers:

- every error code the API, the library and the command line can return;
- every payment failure code that changes how dunning behaves;
- every finding of `billkeeper verify`.

`test/slice10/troubleshooting.test.ts` fails when a code appears in the source and not here, or here and not in the
source. For incidents that need a procedure (a stuck subscription, a locked database, a webhook backlog), see the
[runbook](runbook.md).

## Reading an error

Every error from the HTTP API has this shape: `{"error": {"code": "...", "message": "...", "details": {...}}}`.

- **`code`** is stable; branch on it.
- **`message`** is for people: it says which field or rule was broken.
- **`details`**, when present, carries the values involved, such as `{ "limit": 262144 }` or
  `{ "changeId": "sch_..." }`.
- **`error.error`** is the same object again, kept for clients written before 0.2 (see [api.md](api.md#errors)).

The command line prints `error: <code>: <message>` on stderr. With `--json` it prints `{"error": {"code", "message"}}`.

| Exit code | Meaning |
| --- | --- |
| 0 | done |
| 1 | bad usage or invalid input (`usage`, `validation_failed`), or any error from a command that does not split them further |
| 2 | `billkeeper verify` found errors (or warnings with `--strict`); `billkeeper migrate --status` found pending migrations; `billkeeper run` could not process a subscription or record a charge (the errors are on stderr) |
| 3 | not found (`not_found`), from the scheduled-change commands |
| 4 | refused (`conflict`, `invalid_state`), from the scheduled-change commands |
| 5 | anything else, from the scheduled-change and forecast commands |

## Error codes

| Code | HTTP status | Meaning | What to do |
| --- | --- | --- | --- |
| `validation_failed` | 400 | The request is malformed or breaks a rule that does not depend on stored data: a missing field, a wrong type, a value past its limit, an unknown field on a strict route, a date that does not exist. | Fix the request. The message names the field; the limits are in [scheduled-changes.md](scheduled-changes.md#limits-of-every-field). |
| `unauthorized` | 401 | The `Authorization: Bearer <key>` header is missing or the key is wrong. | Send the key from `BILLKEEPER_API_KEY`. The word `Bearer` can be in any case, but nothing may follow the key. |
| `not_found` | 404 | No such object (customer, plan, coupon, subscription, invoice, payment, scheduled change, webhook), or no such route. | Check the id, and that the object belongs to the subscription in the path. A change of another subscription is "not found", never shown. |
| `method_not_allowed` | 405 | The path exists, but not with this method. | See the route list in [api.md](api.md#route-reference). |
| `conflict` | 409 | It clashes with something that exists: an email or coupon code already used, a second scheduled change for the same instant, an `Idempotency-Key` used with another body, or still being processed (`details.retryable: true`). | For a key still being processed, send the same request again in a moment. Otherwise change the request: one change per instant, so cancel the existing one and schedule one that does both. |
| `invalid_state` | 409 | The object exists, but its state does not allow this. For example: a canceled subscription, a paused one asked for "at period end", a period that has already ended, the 11th pending change, an invoice that is not open. Also a total too large to report exactly (past 2^53 minor units). | Read the message. Undo what blocks it first (undo the cancellation, resume, withdraw a change), or use `effectiveAt` instead of `atPeriodEnd`. |
| `rate_limited` | 429 | More requests than the server's per-minute limit. | Wait for the number of seconds in `Retry-After`. |
| `request_too_large` | 431 | Refused before routing: the request line or headers are larger than 16 KB. | Send fewer or shorter headers and query parameters. |
| `bad_request` | 400 | Refused before routing: the request is not valid HTTP. For example, a wrong or duplicated `Content-Length`, a length together with chunked encoding, or a control character in a header. | Fix the client or proxy that sends it. |
| `internal_error` | 500 | A bug on our side. Nothing about it is shown to the client; the server logs it with the request id. | Report it with the `x-request-id` of the response and the server log line with the same id. |
| `gateway_error` | 502 | The payment gateway failed in a way that says nothing about the card: a timeout or a 5xx. | Retry later. The billing run retries charges itself, with the same idempotency key. |
| `busy` | 503 | Another writer held the database lock longer than `BILLKEEPER_BUSY_TIMEOUT_MS`. Nothing was written. `Retry-After: 1`, and `details.retryable: true`. | Send the same request again, with the same `Idempotency-Key` if it had one. If it keeps happening, see "A locked database" in the [runbook](runbook.md). |
| `schema_too_new` | 500 | The database was written by a newer Billkeeper. This build refuses to open it and wrote nothing. | Run the newer version, or restore the backup taken before it upgraded the database ([upgrading.md](upgrading.md#a-database-from-a-newer-version)). |
| `migration_failed` | 500 | One step of a database upgrade failed; the message names it. The whole upgrade rolled back and the database is at its old version. | Fix what the message names and run `billkeeper migrate` again ([upgrading.md](upgrading.md#if-the-upgrade-fails)). |
| `usage` | (command line only) | The command or its options are wrong: an unknown command or option, an option given twice, a value missing. | Run `billkeeper help`. |

### Messages you are likely to meet

| Message (or its start) | Code | Why | What to do |
| --- | --- | --- | --- |
| `effectiveAt must be in the future` | `validation_failed` | The date is now, in the past, or in year 0. | Send a later instant. |
| `effectiveAt may be at most five years ahead` | `validation_failed` | A date more than 5 × 366 days ahead. | Schedule it later, closer to the date. |
| `<field> must be an ISO-8601 time with a zone` | `validation_failed` | No `Z` or offset, a space instead of `T`, or digits sent as a string. | Use `2026-03-01T00:00:00Z`, an offset such as `+05:30`, or a JSON number of milliseconds. |
| `another change is already scheduled for that instant` | `conflict` | One pending change per instant. | Withdraw the other change and schedule one that does both. |
| `the current period has already ended; give effectiveAt` | `invalid_state` | `atPeriodEnd` after the period end passed (the billing run is behind). | Run the billing run, or give `effectiveAt`. |
| `a subscription can have at most <10> pending scheduled changes` | `invalid_state` | The cap. | Withdraw one (`billkeeper unschedule`). |
| `<after this change, one period> would cost more than <limit> minor units, the most one period may cost` | `validation_failed` | The plan price × quantity is past the limit. | Use a smaller quantity or another plan. |
| `the body gives <field> more than once` | `validation_failed` | A repeated JSON key on a strict route. | Send each field once. |
| `Idempotency-Key is given more than once` | `validation_failed` | Two `Idempotency-Key` headers. | Send one. A proxy may be adding its own. |
| `there is no database at <path>` | `error` (command line) | `backup` or `migrate` was pointed at a path with no file. | Check `BILLKEEPER_DB`. |

## Payment failure codes

A payment gateway answers a failed charge with its own code. Billkeeper stores the code on the payment and the
invoice, and uses it for one decision: retry, or give up at once.

| Code | Kind | What happens |
| --- | --- | --- |
| `card_stolen` | hard | No retry: the dunning policy's final action now (cancel, mark unpaid or pause). |
| `card_lost` | hard | The same. |
| `account_closed` | hard | The same. |
| `invalid_card` | hard | The same. |
| `fraudulent` | hard | The same. |
| `do_not_honor_permanent` | hard | The same. |
| `card_declined` | soft | Retried on the dunning policy's schedule. This is what the fake gateway answers by default for a declined customer. |
| `unknown_charge` | refund failure | The fake gateway was asked to refund a charge it never made. The refund is refused and nothing is recorded. |
| `amount_too_large` | refund failure | The fake gateway was asked to refund more than is left on the charge. The refund is refused. |
| `invalid_amount` | refused | The fake gateway was asked to charge or refund an amount that is not a whole number above zero. The answer is stored under its idempotency key and replayed like any other. |

Any other failure code (`insufficient_funds`, a network timeout, ...) is soft, and the charge is retried. To stop the
retries for a customer, mark the invoice uncollectible (`POST /v1/invoices/:id/uncollectible`) or paid
(`POST /v1/invoices/:id/mark-paid`).

## Integrity checks

Every finding `billkeeper verify` can report, with what to do. [integrity.md](integrity.md) has the long form: how to
run it, the exit codes, and the one automatic repair.

| Check | Severity | Meaning | What to do |
| --- | --- | --- | --- |
| `balance-ledger` | error | a customer's balance differs from the sum of their ledger | Stop manual balance edits; restore the balance from the ledger (the ledger is the record) after finding which write skipped it. |
| `ledger-running-total` | error | a ledger entry's balance-after does not follow from the entries before it | The ledger was edited or written out of order; restore it from a backup or a database copy taken before the damage. |
| `ledger-negative` | error | the balance went below zero | Find the debit that did it (its ref names the invoice or payment) and add a correcting credit with a reason. |
| `invoice-arithmetic` | error | an invoice's totals do not add up | Do not send or charge it. Void it if it is open and re-issue; if paid, issue a credit note for the difference. |
| `invoice-number-format` | warning | an invoice number is not <prefix>-<year>-<sequence> | Check whether it was typed by hand or imported; gap checking skips it. |
| `invoice-number-gap` | error | an invoice number is missing or repeated in a year | Find the missing number (deleted row, restored backup). Invoice numbers must be gap-free for tax purposes: ask your accountant before renumbering anything. |
| `open-without-balance` | error | an open invoice owes nothing | Mark it paid by hand (mark-paid with a reference explaining why) so it leaves the retry queue. |
| `tax-on-credit` | warning | an invoice from 0.1.0 charged tax on a net credit | Credit the customer the tax amount shown (POST /v1/customers/:id/balance with a reason) and keep the invoice as it is. |
| `paid-without-payments` | warning | a paid invoice's payments do not cover what it says was paid | Look for a manual payment that was not recorded; record it, or reopen the question with the customer. |
| `duplicate-payment` | error | one gateway charge is recorded twice (the 0.1.0 replay bug) | Run billkeeper replay-credits, review, then reverse with --reverse <payment id> --note <text>. |
| `refund-total` | error | a payment's refunded total differs from its refunds | Compare with the gateway's refunds for that charge and correct the payment record. |
| `over-refund` | error | more was refunded than paid | Check the gateway: if the money really went out, recover it or write it off; fix the records to match. |
| `period-order` | error | a subscription's period ends before it starts | Damaged row: restore the subscription from a backup; do not run billing for it until fixed. |
| `canceled-without-end` | error | a canceled subscription has no end time | Set endedAt from its subscription.canceled event. |
| `ended-but-live` | error | a live subscription has an end time | Check its events: if it was canceled, restore the status; otherwise clear endedAt. |
| `missing-plan` | error | a subscription's plan does not exist | Restore the plan (plans are never deleted by Billkeeper) from a backup or a catalog export. |
| `missing-customer` | error | a subscription's customer does not exist | Restore the customer from a backup; the subscription cannot be billed meanwhile. |
| `duplicate-period-invoice` | error | a period was invoiced twice | Void the second invoice if open; refund or credit it if paid. |
| `due-at` | error | a subscription's due time does not match its state and scheduled changes | Writing the subscription again recomputes it; if it recurs, report it as a bug with the subscription id. |
| `pending-change-on-ended-subscription` | error | a canceled subscription still has pending scheduled changes | They can never apply: run billkeeper repair pending-change-on-ended-subscription (dry run), then again with --apply. (automatic repair available) |
| `too-many-pending-changes` | warning | more pending scheduled changes than the limit | Review them with billkeeper changes <subscription> and withdraw the ones no longer wanted. |
| `scheduled-change-orphan` | error | a scheduled change belongs to a subscription that does not exist | Restore the subscription from a backup; if it was deliberately removed, delete the orphan rows by hand after keeping a copy. |
| `scheduled-change-same-instant` | error | two pending changes share one instant, so their order is undefined | Withdraw one (billkeeper unschedule) and schedule one change that does both; check why the unique index is missing. |
| `scheduled-change-overdue` | warning | a change could have applied more than an hour ago but has not | Check that the billing run is running (billkeeper run, or the server's loop) and look at its errors for this subscription. |
| `scheduled-change-renewal-moved` | error | a change tied to a renewal the schedule no longer has is still pending | Withdraw it (billkeeper unschedule) and schedule it again for the new renewal if it is still wanted; then report it as a bug. |
| `scheduled-change-after-end` | error | a change is marked applied for a date after the subscription ended | Compare with the events and invoices of that subscription; credit anything billed after the end. |
| `scheduled-change-events` | warning | a change's status differs from what its events said | Webhook consumers saw something else: tell them, or emit a correction; check for hand edits of the table. |
| `scheduled-change-not-applied` | error | a change marked applied does not show on the subscription | Compare the change with the subscription and its events; apply the missing part as an immediate change with prorationBehavior none, or credit the difference. |
