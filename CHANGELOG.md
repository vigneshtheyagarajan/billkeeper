# Changelog

## Unreleased

- Scheduled subscription changes (see `docs/scheduled-changes.md`): a plan, quantity or coupon change, or a
  cancellation, dated in the future. The billing run applies each one exactly once, on a renewal date without
  proration, or mid-period with the same proration as an immediate change. Available from the library
  (`Billing.scheduleChange`, `cancelScheduledChange` and `listScheduledChanges`), the HTTP API and the command line
  (both below).
- The billing run finds due changes through the existing `due_at` index. An immediate plan or quantity change cancels
  pending changes to the same field. Ending a subscription (now, at the end of term, or after failed payments) cancels
  its pending changes. Updates held during a pause are applied on resume.
- New events: `subscription.change_scheduled`, `subscription.scheduled_change_applied`,
  `subscription.scheduled_change_skipped`, `subscription.scheduled_change_canceled` and `subscription.coupon_removed`.
- `billkeeper verify` also checks each subscription's due time and reports pending changes on canceled subscriptions.
- The upcoming-invoice preview is now the invoice the run will really issue. It runs the real billing step at the
  moment of the next invoice, in a transaction that is rolled back. It now gets right:
  - scheduled changes, and credit left by a scheduled downgrade;
  - subscriptions set to cancel at period end: the final usage invoice, or `409` if there is nothing to bill.
    Before, it showed a full period charge.
  - paused subscriptions: the resume invoice at `resumesAt`;
  - past-due subscriptions.

  Its `createdAt` and `dueAt` are those of that invoice, not now. A preview briefly takes the database write lock.

- Scheduled changes are safe next to everything else that can happen to a subscription. Every interaction is decided
  in `docs/scheduled-changes.md` ("Interactions") and tested through the billing run. Two rules are new:
  - **A change scheduled "at period end" belongs to that renewal.** If an immediate interval change, a scheduled
    mid-period interval change or a resume re-anchors the schedule first, an update attached to it is canceled
    (instead of being prorated mid-period), and a cancellation attached to it becomes cancel-at-period-end.
  - **Scheduled changes are prorated on what was paid.** The period's discount carries over to the rest of the
    period, the credit follows the current terms (an earlier change in the period included), and an interval change's
    new period gets the coupon.
  - Immediate changes keep their amounts. The two rules agree to the unit when nothing was discounted and there was
    one change in the period.
- The upcoming-invoice preview:
  - steps through the subscription's due times like an on-time scheduler (it could pick the wrong invoice when a
    re-anchoring change and a renewal fell in one step);
  - for a past-due or unpaid subscription, pays its outstanding invoices before running;
  - shows the final usage invoice however a subscription ends.
- `billkeeper replay-credits` lists, and with `--reverse <payment id>|all --note <text>` reverses, balance credit left
  by the 0.1.0 two-engine replay bug.
  - A reversal marks the second payment record `duplicate`, so it counts nowhere, and takes back what is still on
    the balance.
  - Credit already spent on later invoices is reported and left alone. Invoices are never changed.
  - New payment status `duplicate` and new event `payment.duplicate_reversed`.
- A randomized test (`test/billing/random-sequences.test.ts`) plays long random sequences of events with the billing
  run between them. After every step it checks that verify is clean, that the money adds up, and that the preview
  matches the real invoice.

- HTTP API for scheduled changes:
  - `POST/GET /v1/subscriptions/:id/scheduled-changes`, `GET .../:changeId` and `POST .../:changeId/cancel`;
  - list filters (status, kind, effective date) and a stable cursor;
  - strict input: unknown fields, repeated keys, impossible dates and unknown query parameters are refused;
  - every change includes `kinds` and `landsOnRenewal`.
- Command line: `billkeeper schedule`, `changes`, `change`, `unschedule` and `upcoming`.
  - `--json` prints the API's JSON.
  - Exit codes: 0 done, 1 bad usage or input, 3 not found, 4 refused, 5 other.
  - Existing commands keep their exit codes.
- The OpenAPI document now has schemas for every request and response and the query parameters of every route. It
  and the route reference in `docs/api.md` (`npm run docs:api`) are generated from the route table, and tests check
  that they agree and that every real response matches its schema.

- Events, webhooks and operations for scheduled changes:
  - every schedule event carries the whole change (`payloadVersion: 1`), and cancellations their `cause`
    (`requested`, `superseded`, `subscription_ended`, `renewal_moved`);
  - `docs/events.md` documents every event kind, its order, its payload and the test that covers it.
- Invoice lines and the upcoming-invoice preview carry `scheduledChangeId` where a scheduled change caused or shaped
  them. Customer statements list each change's states as zero-amount `scheduled_change` lines.
- `billkeeper verify`: 7 new `scheduled-change-*` checks, `--json` (with what to do about each finding), `--strict`
  (warnings fail too) and advice printed under each finding. `docs/integrity.md` lists every check and what to do.
  `billkeeper repair pending-change-on-ended-subscription [--apply]` is the one safe automatic repair.
- Metrics: `billkeeper_scheduled_changes_total{event}`, `billkeeper_scheduled_changes_canceled_total{cause}` and
  `billkeeper_scheduled_changes_pending`. They are shown once a scheduled change has existed, so the output is
  unchanged for databases that never had one.
- Logs: one JSON line per applied scheduled change, with ids only. The CLI logs to stderr (`BILLKEEPER_LOG=off`);
  the library is silent unless given a `logger`.

- **MRR forecast** (see `docs/mrr-forecast.md`). `GET /v1/reports/mrr-forecast?months=12&currency=EUR` and
  `billkeeper forecast [--months N] [--currency XXX] [--json]`.
  - **What it shows.** What the MRR report will say at 00:00 UTC on the first of each of the next 1 to 24 months,
    per currency.
  - **Each row.** Opening, `new`, `expansion`, `contraction`, `churn`, closing, `atRisk` (past-due MRR) and the
    number of subscriptions. Every row bridges exactly.
  - **How it is computed.** It replays renewals, trial ends, resumes, scheduled changes and cancellations, and the
    dunning of invoices already failing, with the billing run's own functions and order.
  - **What it assumes.** Other charges succeed, failing invoices keep failing, and nothing new is scheduled.
  - **MRR.** It uses the report's definition and rounding: the list price, rounded once per subscription, with the
    remainder not spread.
  - **Input and cost.** The query is strict. The forecast is read-only. For 5000 subscriptions over 24 months it
    takes 0.25 to 1 second.
  - **The existing MRR report is unchanged.** It now shares the per-subscription rule (`mrrContribution`) with the
    forecast. `dueAtFor` moved to `src/core/schedule.ts` and is re-exported from the store.

  For example, a Team subscription with 5 seats at 15.00 EUR is scheduled to move to Team Plus with 8 seats at 25.00
  at its 6 January renewal:

  ```text
  $ billkeeper forecast --months 2 --currency EUR
  MRR forecast as of 2026-12-06T14:06:40.491Z, 2 months ahead (each row as of 00:00 UTC on the 1st)
  assumes: new charges are paid, invoices already failing keep failing, nothing new is scheduled (docs/mrr-forecast.md)

  EUR: now 75.00 from 1 subscription
  month    opening     new  expansion  contraction  churn  closing  at risk  subs
  2027-01    75.00  +45.00          0            0      0   120.00     0.00     2
  2027-02   120.00       0    +125.00            0      0   245.00     0.00     2
  ```

  The `+45.00` is a 3-seat trial that converts on 20 December. The full walk-through is in `docs/mrr-forecast.md`.

- **Documentation for people who use and run Billkeeper.** Every example in it is run or checked by a test
  (`test/slice10/`):
  - guides: [scheduled changes](docs/guide-scheduled-changes.md), [the MRR forecast](docs/guide-forecast.md) and
    [receiving webhooks](docs/guide-webhooks.md);
  - [operations](docs/operations.md): starting and stopping, settings, health, every metric and log message,
    backups, upgrades, what to watch;
  - a [runbook](docs/runbook.md) for five incidents, with the transcripts of real runs, and
    [troubleshooting](docs/troubleshooting.md) for every error code, payment failure code and `verify` finding;
  - `docs/api.md` has a request and its real response for every route (`npm run docs:api` regenerates them);
  - `docs/money-and-time.md` lists the limits on amounts and every rounding rule, with examples the tests recompute;
  - runnable examples: `npm run example:scheduled-changes`, `example:forecast`, `example:upgrade` and
    `example:webhooks`, whose output is pinned by a test.
- Metrics `billkeeper_webhook_deliveries_retrying` and `billkeeper_webhook_deliveries_dead`, shown once the database
  has a delivery (so the `/metrics` output of a database without any is unchanged).
- The library exports what its documentation tells you to use: the types a `PaymentGateway` implementation needs
  (`ChargeRequest`, `ChargeResult`, `RefundRequest`, `RefundResult`), `BillingOptions`, `jsonLogger`,
  `silentLogger` and `Logger`, `createApp`, `listen` and `ServerOptions`, `verifyIntegrity` and `IntegrityReport`,
  and `backupTo`. Every export has a doc comment; `docs/architecture.md` lists them ("Public API").

### Changed

- **Upgrading** (see `docs/upgrading.md`: the steps, rolling back, what to do when an upgrade fails, and a walk-through).
  - All pending migrations now run in one transaction, each in its own savepoint, so an upgrade either completes or
    leaves the database exactly as it was.
  - The version is checked again once the write lock is held.
  - `billkeeper migrate --status [--json]` lists the pending migrations without applying them. It exits with 2 when
    some are pending.
  - `billkeeper migrate` says what it applied, or `already up to date, nothing to do`.
  - Any other command that upgrades a database says so on stderr.
  - For the library: `Store.open(path, { migrate: false })`, `db.migrationStatus()`, `db.upgrade()` and
    `db.migration` (what opening did, and how long it held the write lock).
- **Stricter settings.** `BILLKEEPER_LOG` takes `on` or `off`, and `BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS` takes `1` or
  `0`. Numbers are digits only. `BILLKEEPER_INVOICE_PREFIX` and `BILLKEEPER_SELLER_NAME` are checked. A bad value
  stops the command with a message naming the variable. `docs/configuration.md` lists every variable with its default,
  and a test keeps it complete.

- **A busy database is a `503`, not a `500`.** A write waits for another writer's lock (another engine, a backup) for
  `BILLKEEPER_BUSY_TIMEOUT_MS` (new, default 5000 ms).
  - After that it gets `503` `busy`, with `Retry-After: 1` and `details.retryable: true`. Nothing was written, so the
    same request can be sent again.
  - It used to be a `500 internal_error` with a stack trace in the log.
  - The billing run reports a busy subscription as an error and carries on.
- **Limits.**
  - The price of one period (plan price × quantity) and the usage of one period may each be at most 10^15 minor units
    (10 trillion in a two-decimal currency). Past that, some sums on an invoice are no longer exact in JavaScript.
  - Every field's limit and the error one over it are listed in one table in `docs/scheduled-changes.md`
    ("Limits of every field").
  - Offsets in scheduled-change dates may be at most ±14:00. `+14:30` used to be accepted.
- **The forecast and the MRR report read from one snapshot** (a read transaction). Another process writing meanwhile
  can no longer make them count a subscription before a change and another after it, and in WAL mode they never hold
  writers up.
- **The command line.**
  - Control characters and bidirectional overrides in stored text are printed as `\uXXXX`.
  - Errors of every command go to stderr as JSON with `--json`.
  - An unknown command exits 1 before opening (or creating) a database.
  - A bad setting or a database path that cannot be opened is an error message instead of a stack trace.
- **Duplicate `Idempotency-Key` headers** on one request are refused with `400`.
- **`billkeeper run` exits with 2** when a subscription could not be processed or a charge could not be recorded,
  and names each one on stderr (`error on <id>: <reason>`). It used to print nothing about them and exit 0, so cron
  and monitoring never noticed. Everything else due is still processed.
- `npm run docs:api` also regenerates the per-route examples in `docs/api.md`.

- **Errors now have the documented shape.** They are `{"error": {"code", "message", "details"}}` on every route. Most
  errors used to come back nested one level deeper, `{"error": {"error": {...}}}`, so `error.code` was missing. That
  old object is still sent, unchanged, at `error.error` (deprecated, to be removed in 1.0), so existing clients keep
  working. Successful responses are unchanged: every existing route was checked against responses recorded before
  this work (`test/api/golden/responses.json`).
- Requests Node refuses before routing (headers over 16 KB, not HTTP) now get a JSON error (`request_too_large` 431,
  `bad_request` 400) instead of an empty body. An oversized request body is refused as before (400) and the
  connection is then closed instead of being left half-read.

### Fixed (these change what some existing invoices look like)

- **Two processes opening an old database at the same time:** one of them failed to start with `table
  scheduled_changes already exists`. It read the schema version before taking the write lock, then ran a migration the
  other had just applied. The version is now read again under the lock: one process upgrades, and the other waits and
  finds nothing to do.
- **`billkeeper backup` upgraded the database before copying it.** A backup taken with the new build "before
  upgrading" was therefore already upgraded, and useless for rolling back. It now copies the database as it is.
- **A database written by a newer version was opened silently** and used with the older rules. It is now refused,
  before anything is written, with a message saying what to do (`schema_too_new`; see `docs/upgrading.md`).
- **A failing migration step reported SQLite's bare error** (`table ... already exists`) without saying which step
  failed. An upgrade across several versions also left the database at whatever version it reached, because each step
  was its own transaction. Now the error names the step and says the database is unchanged, and the whole upgrade rolls
  back together.
- **`billkeeper backup` and `billkeeper migrate` on a mistyped path created an empty database there.** They now say
  `there is no database at <path>`.
- **Opening a restored backup while another process held it gave a raw `database is locked` error.** A backup is in
  rollback-journal mode, and switching it to WAL needs the file to itself. It is now the usual `busy` error, safe to
  retry.
- **Settings with a wrong value were silently taken as something else.** `BILLKEEPER_LOG=OFF` logged,
  `BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS=true` stayed off, and `BILLKEEPER_PORT=0x50` meant port 80. They are now refused.

- **Two engines (or a billing run and "pay now") could retry a failing invoice at once, ahead of the dunning
  schedule.** A run that had listed an invoice charged it after the other collector had just recorded a failure, as
  the next attempt. A customer could then go through the retries in minutes instead of days, and get the final
  action early. The run now skips an invoice whose attempt count changed after it listed it. Found with two billing
  runs in separate processes (`test/slice8/two-runs.test.ts`).
- **A scheduled change whose price could not be billed stopped the subscription's billing for good.** For example,
  1 000 000 seats at the largest plan price.
  - The change was accepted. The renewal then failed at every billing run, so the subscription was never invoiced
    again.
  - Its upcoming-invoice preview failed, and so did the MRR forecast for every subscription.
  - Now such a change is refused when it is scheduled. One stored earlier is skipped with a note when it comes due.
- **Usage that could not be billed did the same.** A usage record that made the period's usage charge too large to
  compute exactly was accepted, and the renewal then failed at every run. It is now refused when it is recorded.
- **A customer balance past 2^53 minor units was stored rounded,** and later invoices used the wrong credit. The
  adjustment is now refused.
- **MRR totals past 2^53 came back rounded.** The MRR report and the forecast now answer `409` `invalid_state` with a
  plain message. The Prometheus gauge, which is a float anyway, still shows the total.
- **A metadata key `__proto__` vanished without a word.** It is now refused.
- **A client that hung up in the middle of its request body was logged as a server error,** with a stack trace. Any
  client could fill the log that way. It is now a plain `400`, and nothing is logged.
- **Text stored through the API could drive the operator's terminal.** A cancellation reason, for example, could hold
  ANSI escape sequences that `billkeeper changes` printed raw.
- **A mistyped command created an empty `billkeeper.db`** in the current directory.
- **`billkeeper serve` on a port already in use** printed `listening on ...` and then crashed with a stack trace. It
  now prints `error: cannot listen on <host>:<port>: the port is already in use` and exits with 1, and the
  `listening` line means the port is really bound.
- **The server's background billing run threw its errors away.** A subscription it could not process, a charge it
  could not record or a webhook delivery given up on was logged nowhere, so an operator running only
  `billkeeper serve` never saw it. Each is now a JSON log line (see `docs/operations.md`, "Logs").
- **Stopping the server during a billing run closed the database under the run.** A charge the gateway had just made
  was then left unrecorded until the next run. A stop now waits for the run in progress.
- **`billkeeper backup --help`** (or any option typed as the path) wrote a backup file named after the option. It is
  now a usage error.
- **The upgrade test fixtures were excluded from the repository.** `.gitignore` ignores `*.db`, which also matched
  the databases written by the 0.1.0 code in `test/slice9/fixtures/`, so a fresh clone would fail the upgrade tests
  and `npm run example:upgrade`. They are now kept. `npm run typecheck` now covers `examples/` too.
- **The tests were checked to fail when the code is wrong.** Twelve key behaviors were each broken in two ways, and
  every break turned a test red (see `docs/scheduled-changes.md`, "Can the tests fail?"). One extra probe showed a
  missing test: a database from a newer version must be refused at once, not after waiting for that version's write
  lock. There is now a test for it; the code was already right.

- **An interval change with `prorationBehavior: "none"` gave the new period away.** For example, monthly → yearly on
  `PATCH /v1/subscriptions/:id` issued no invoice, the subscription moved to a new year, and the next invoice came a
  year later. The old plan's usage up to the change was dropped too.
  - Now the new period is invoiced in full and charged at once, together with that usage. "none" only leaves out
    the credit for the unused old time.
  - Example: 30.00 monthly → 600.00 yearly on 14 Feb gave no invoice before, and now gives a 600.00 invoice for
    14 Feb 2025 – 14 Feb 2026.
  - Same-interval changes with "none" are unchanged.
- **Tax on a net credit had the wrong sign under per-invoice rounding (the default).** A mid-period downgrade (or a
  switch to a cheaper interval leaving a credit) was charged tax on the credit instead of getting it back.
  - Example: 49.99 → 29.99 with 19% VAT, 14 of 28 days left. Before: tax +1.90, credit 8.10. Now: tax −1.90, credit
    11.90, and the next invoice is 3.80 lower.
  - Per-line rounding was already right.
  - `billkeeper verify` flags past invoices with this error as `tax-on-credit` (warning).
- **Two engines collecting the same invoice at once recorded the one gateway charge twice** and credited the customer
  with money never received. For example, 30.00 of balance appeared after a single 30.00 charge.
  - The card was never charged twice: the gateway dedupes by idempotency key.
  - Now the second report of the same charge is skipped.
  - `billkeeper verify` reports existing duplicates as `duplicate-payment`.
- **Invoice-number gaps were only found for prefixes made of capital letters.** With a prefix such as `ACME-EU`,
  `inv`, `F1` or `A-2024`, every number was reported as "unexpected" (a warning) and never checked for gaps. Numbers
  are now read as `<prefix>-<year>-<sequence>` whatever the prefix, across prefix changes.
- **Two webhook dispatchers running at once could send the same delivery twice.** Each delivery is now claimed
  before it is sent.
- **Concurrent requests with the same `Idempotency-Key` could all run.** The key was stored only after the request
  finished. With a payment gateway answering over the network, five identical `POST /v1/subscriptions` sent at once
  created five subscriptions and five charges. The key is now claimed before the request runs: a duplicate that
  arrives meanwhile gets `409` ("still being processed"), and one that arrives afterwards gets the stored answer.
  Sequential replays are unchanged.
- **Dunning giving up on an invoice of a paused subscription stopped the billing run.** This happened with the default
  final action, "mark unpaid", on a subscription paused while past due. The run threw, and no other customer was
  charged after that invoice, on every run.
  - Now the subscription stays paused and the invoice becomes uncollectible.
  - Also: an invoice whose result cannot be recorded no longer stops collection for the others; it is reported as an
    `error` and retried with the same key.
  - No invoice amount changes.
- **Dunning with the final action "pause" got stuck on a subscription that was already paused (or unpaid).** The last
  failed retry could not be recorded, because the subscription could not be written unchanged, and "unpaid → paused"
  is not a transition.
  - The invoice stayed open and was retried with the same key on every run, each time reported as an `error`.
  - As soon as the customer resumed, the next run gave up on it and paused the subscription again, with no resume
    date.
  - Now the invoice becomes uncollectible and the subscription stays as it is, with no event, since nothing changed.
    This matches what "mark unpaid" already did for a paused subscription.
  - Found by the MRR forecast's randomized test.
- The backup `snapshot` now counts every table, including the six it used to miss.
- Database migration 4 adds the `scheduled_changes` table. It is applied automatically when the database is opened and
  does not touch existing rows. Back up first with `billkeeper backup` and read `docs/upgrading.md`; rolling back means
  restoring that backup.

## 0.1.0

First release: plans and pricing models, subscriptions with trials, proration, pause and cancellation, invoices with
discounts and tax, payments with dunning and refunds, usage metering, events and signed webhooks, reports, HTTP API, CLI.
