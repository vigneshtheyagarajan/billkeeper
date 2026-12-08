# Changelog

## Unreleased

### Fixed

- **Credit lines in `shareOf` (BUG-1).** Entries of both signs now get shares of their own sign:
  `shareOf(50, [100, -50], "USD", 1, 2)` is `[50, -25]`, not `[17, 8]`. Entries of one sign split as before.
- **Object internals as currencies (BUG-2).** `money`, `formatAmount`, `parseAmount` and `exponentOf` now refuse
  `"toString"`, `"__proto__"` and the like, as `isSupportedCurrency` already did.
- **Private webhook addresses (BUG-3).** The private-address check now parses addresses properly. IPv4-mapped and
  IPv4-compatible IPv6 (`[::ffff:127.0.0.1]`), `[::]`, all of `fe80::/10` and `fec0::/10`, `100.64.0.0/10`, and
  `localhost.` with a trailing dot are refused. Public names such as `fdic.gov` are no longer refused.
- **Impossible dates (BUG-4).** Times such as `2026-02-30T00:00:00Z`, `2026-04-31…` or hour `24` are refused with a
  `400` instead of rolling over into the next day or month (coupon expiry, usage, pause, reports, exports).
- **Negative amounts in the CSV export (BUG-5).** Amounts are plain numbers (`-12.34`); only text fields get the
  formula guard.
- **Tax on credit-heavy invoices (BUG-6).** With per-invoice rounding (the default), an invoice whose lines add up to
  less than zero, such as a downgrade, now refunds its tax instead of charging it. `allocateSigned` flipped the sign
  twice when the weights summed below zero. A 100.00 to 20.00 downgrade with 19% VAT now credits 47.60, not 32.40.
- **Tax rate duplicates (BUG-7).** With two active rates of one name for one place, the newest applies (ties: the
  larger id), so creating a new VAT rate takes effect for every customer.
- **Out-of-range shares (BUG-8).** `allocateSigned` refuses a share outside the safe-integer range with a
  `ValidationError` instead of returning an unsafe number.
- **`toBalance` in refunds (BUG-9).** Must be `true` or `false`; `"true"`, `1` or `"yes"` are a `400` instead of a
  refund to the card.
- **HTML invoices (BUG-10).** Show the reverse-charge statement, the customer's tax id and "Credited to your balance",
  like the text invoice.
- **Coupons on proration charges (BUG-11).** Only subscription and usage lines take a coupon unless a line says
  otherwise, as documented; proration charges, credits and adjustments do not.
- **Zone-less times in `ManualClock` (BUG-12).** `"2026-01-15T09:00:00"` now means UTC on every machine; text that is
  not ISO-8601 is refused.
- **`reactivate` (BUG-13).** Puts past-due and unpaid subscriptions back to active and takes back a scheduled
  cancellation, as its comment says.
- **Double charge on a retried request (BUG-14).** An `Idempotency-Key` is now reserved before the request runs. A
  repeat that arrives while the first request is still running (typically waiting on the payment gateway) gets a `409`
  "still in progress" instead of running again; once the first has finished, repeats get its answer.
- **Coupon code lookups (BUG-15).** Saving a coupon with a new code now updates the lookup column, so the new code finds
  it and the old one does not.
- **Emails with broken characters (BUG-16).** Emails with lone UTF-16 surrogates are refused, and the store keys any
  such email apart, so two different addresses no longer share one lookup key.
- **FakeGateway amounts (BUG-17).** Zero, negative and fractional charges and refunds are refused (`invalid_amount`),
  like a real gateway.
- **Async transaction callbacks (BUG-18).** `Db.tx` and `Store.tx` refuse an async callback (and roll back one that
  returns a promise) instead of committing at its first `await`.
- **Opening a database in use (BUG-19).** The busy timeout is now set before switching to WAL, so opening a file that
  another process is opening, closing or writing waits for it (up to 5 seconds) instead of failing at once.
- **Error body shape (BUG-20).** Errors are now `{"error": {"code", "message", "details"}}` as documented, for every
  status. Errors Billkeeper raised on purpose (400, 401, 404, 409) used to be wrapped twice.
- **Coupon after an interval change (BUG-21).** The invoice for the new period (monthly to yearly) now gets the
  subscription's coupon, like every renewal: 760.00 instead of 960.00 in the documented example.
- **Proration from the price paid (BUG-22).** A same-interval plan or quantity change credits what was paid for the
  period (after the coupon), not the list price: 40.00, not 50.00, under a 20% coupon.
- **Billing runs stalling (BUG-23).** A subscription paused during dunning stays paused when dunning gives up, instead
  of making every later billing run fail; an invoice that cannot be collected no longer stops the others.
- **Integrity check with a dashed prefix (BUG-24).** Invoice numbers are read from the right, so prefixes such as
  `ACME-INV` are checked for gaps like any other.
- **Interval change with `prorationBehavior: "none"` (BUG-25).** The new period is invoiced (without a credit), and the
  old period's usage is billed, instead of a free period.
- **Credit for unpaid time (BUG-26).** Cancelling with `creditUnused` and plan changes credit nothing for a period whose
  invoice was not paid.
- **Usage before a pause (BUG-27).** Usage recorded between the start of the period and the pause is billed on resume.
- **Preview of a subscription that ends (BUG-28).** The upcoming-invoice preview of a subscription set to cancel at the
  period end shows only the final usage, or answers `409` when nothing more will be invoiced.
- **Tax in the cancel-now credit (BUG-29).** The unused-time credit includes the tax that was paid on it: 59.50, not
  50.00, of a 119.00 period cancelled half-way.
- **Usage at the end of a subscription (BUG-30).** Cancel-now bills usage stamped up to 5 minutes ahead of the clock,
  and a subscription set to end refuses usage stamped at or after its end, so no recorded usage is lost.
- **Overlapping refunds (BUG-31).** Only one refund of a payment runs at a time, also across processes; a second one
  gets a `409` "another refund of this payment is in progress" before anything is sent to the gateway.
- **Two runners recording one payment twice (BUG-32).** When two billing runners collect the same invoice at the same
  time, the one gateway charge is now recorded once. The second copy used to be credited to the customer's balance.
- **Slow webhook endpoints (BUG-33).** Endpoints are served side by side, each in event order, so a slow or dead
  endpoint delays only its own deliveries.
- **Webhook names that resolve to private addresses (BUG-34).** Names are resolved at delivery and refused if any
  address is private; the real transport connects to the checked address.
- **Card numbers in gateway texts (BUG-35).** Card numbers and security codes are removed from gateway messages before
  they are stored, returned or logged.
- **Duplicate webhooks from two dispatchers (BUG-36).** A dispatcher claims an endpoint's due deliveries before sending
  them, so the server's loop and a `billkeeper run` (or two servers) no longer send each delivery twice.
- **Customer statements (BUG-37).** Every refund now appears as its credit note and the money given back, so refunds no
  longer show as owed; a charge credited to the balance is no longer listed as a payment. The closing balance is what
  is still owed.
- **ARR (BUG-38).** ARR now makes each price yearly and rounds once per subscription; a 10.00 yearly plan is 10.00 of
  ARR, not 9.96.
- **Refunded revenue (BUG-39).** The revenue report's `refunded` now counts money paid back to the card only; refunds
  to the account credit pay nothing back and are left out.
- **Reversed date ranges (BUG-40).** The revenue report, customer statements, the invoice CSV export and
  `billkeeper revenue` now refuse a range whose start is after its end, instead of answering with nothing.
- **Integrity check and deleted customers (BUG-41).** Deleted customers' balances and ledgers are now checked too.
- **Invoice search totals (BUG-42).** `minTotal` and `maxTotal` must be whole numbers; anything else is a `400` instead
  of a filter that is silently dropped.
- **Coupons in a catalog import (BUG-43).** Imported coupons are now validated like new ones; a bad coupon (a negative
  amount, more than 100%, an unknown kind, a bad code) refuses the whole import with the entry and field named.
- **Misspelt fields (BUG-48).** Every API route (and library call) that reads a body now refuses fields it does not
  know, instead of dropping them: a refund with `amout` no longer refunds the whole payment.
- **Webhook secret in idempotent replays (BUG-49).** A replay of `POST /v1/webhooks` shows the secret masked, and the
  stored answer never holds it.
- **Events cursor errors (BUG-50).** A bad `after` is refused with a message about `after`, not `v`.
- **OpenAPI document (BUG-51, partly).** Documents query parameters, the real success status, text content types,
  how each write uses its body, the 405/429/500 answers, proper tags, and `/healthz` and `/openapi.json`. JSON success
  bodies are not described yet.
- **CLI dates and numbers (BUG-52).** `--from`/`--to` need ISO-8601 with a zone on a real day, and `events --after`
  a whole number, like the API.
- **CLI configuration errors (BUG-53).** A bad setting or an unopenable database is one `error:` line and exit 1, not a
  stack trace.
- **CLI lists (BUG-54).** `customers`, `invoices` and `events` list every row instead of stopping at 200.
- **Control characters in emails (BUG-55).** Emails with NUL, DEL or other control characters are refused.
- **Deliveries of an unknown endpoint (BUG-56).** `GET /v1/webhooks/:id/deliveries` answers `404` for an endpoint that
  does not exist.
- **Voiding a settled invoice (BUG-57).** Voiding or writing off an invoice that is not open is a `409 invalid_state`,
  like paying one twice, instead of `400 validation_failed`.
- **`billkeeper serve` on a busy port (BUG-58).** "listening on …" is printed only once the port is bound; a bind error
  is one error line and exit 1. `listen()` returns a `ready` promise.

## 0.1.0

First release: plans and pricing models, subscriptions with trials, proration, pause and cancellation, invoices with
discounts and tax, payments with dunning and refunds, usage metering, events and signed webhooks, reports, HTTP API, CLI.
