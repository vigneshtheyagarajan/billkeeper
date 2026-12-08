# Operations

This guide is for the person who runs Billkeeper in production. It covers starting and stopping the server, the
settings, the health check, the metrics, the logs, running billing from cron, backups, upgrades, and what to watch.
For what an error or a `verify` finding means, see [troubleshooting.md](troubleshooting.md); for step-by-step
procedures (a stuck subscription, a locked database, a webhook backlog), see the [runbook](runbook.md).

Each section ends with **Checked by**: the tests or commands that show the section is true. `test/slice10/operations.test.ts`
checks that each one exists, that the metrics and log messages listed here are exactly the ones in the code, and that
every setting is listed.

## Starting and stopping the server

```bash
export BILLKEEPER_DB=/var/lib/billkeeper/billing.db
export BILLKEEPER_API_KEY="$(cat /etc/billkeeper/api-key)"
billkeeper serve
```

- **On start** it opens the database (upgrading its schema if it is older, with a `note: upgraded the database ...`
  line on stderr), binds the port, and prints one line on stdout: `listening on http://127.0.0.1:8080`. Anything
  that watches for that line can rely on it: it is printed only once the port is bound.
- **If it cannot start** it prints one `error: ...` line on stderr and exits with 1. A port already in use reads
  `error: cannot listen on 127.0.0.1:8080: the port is already in use`. A missing or short API key, a bad setting,
  or a database from a newer Billkeeper also stop it here, before it listens.
- **While it runs** it answers the HTTP API and, every `BILLKEEPER_TICK_MS` (30 seconds by default), runs billing
  (renewals, scheduled changes, trial ends, payment retries) and sends due webhook deliveries, 100 at most per tick.
  A tick that is still busy when the next one is due makes the next one skip; ticks never overlap.
- **To stop it** send SIGTERM or SIGINT. It stops accepting requests, closes open connections, waits for a billing
  run in progress to finish, closes the database and exits with 0. Before 0.2 a stop during a run closed the
  database under it: a charge the gateway had taken could be left unrecorded until the next run.
- **One process per database is enough.** Two servers on one file are safe (every write is one transaction, and the
  billing run claims each subscription inside it), but they add lock waits and nothing else.
- **Put TLS in front of it.** The server speaks plain HTTP and binds `127.0.0.1` unless `BILLKEEPER_HOST` says
  otherwise. Put a reverse proxy with TLS in front of anything reachable from outside the machine.

Built-in limits, not configurable: request bodies up to 256 KiB (`request body is too large`), 30 seconds for a
whole request and 10 seconds for its headers, and 600 authenticated requests per minute per process (then `429`
`rate_limited` with `Retry-After: 60`). Library users set the rate with `rateLimitPerMinute` in the `ServerOptions` of `listen` or `createApp`.

**Checked by:** [test/slice10/serve.test.ts](../test/slice10/serve.test.ts) (start, the `listening` line, SIGTERM and
exit code 0, the port in use), [test/slice10/operations.test.ts](../test/slice10/operations.test.ts) (a stop waits for
the run in progress), [test/api/concurrency.test.ts](../test/api/concurrency.test.ts) (two servers on one file),
[test/api/hostile.test.ts](../test/api/hostile.test.ts) (the body limit and the rate limit),
[test/slice9/configuration.test.ts](../test/slice9/configuration.test.ts) (a short API key stops `serve`).

## Settings

All settings are environment variables, read once at start. [configuration.md](configuration.md) has each one's
default and the values it accepts; a value it does not accept stops the command with a message naming the variable
(exit code 1). What each one means for running it:

| Variable | What to decide |
| --- | --- |
| `BILLKEEPER_DB` | Where the database lives. Keep the `-wal` and `-shm` files next to it together with it; back up with `billkeeper backup`, never by copying the file of a running server. |
| `BILLKEEPER_API_KEY` | The one API key (at least 16 characters). Clients send it as `Authorization: Bearer <key>`. To change it, restart with the new value. |
| `BILLKEEPER_PORT` | The port. |
| `BILLKEEPER_HOST` | The interface. Keep `127.0.0.1` behind a reverse proxy on the same machine. |
| `BILLKEEPER_TICK_MS` | How often billing runs and webhooks go out. The default, 30 seconds, is also the longest a renewal or a scheduled change waits after its time. |
| `BILLKEEPER_BUSY_TIMEOUT_MS` | How long a write waits for another writer's lock before it fails with `503 busy`. Raise it if backups or batch jobs cause `busy` answers; lower it if clients would rather retry sooner. |
| `BILLKEEPER_LOG` | `off` silences the JSON log lines (see [Logs](#logs)). |
| `BILLKEEPER_INVOICE_PREFIX` | The prefix of invoice numbers. Choose it before the first invoice: changing it later starts numbers with a new prefix. |
| `BILLKEEPER_DUE_DAYS` | Days between an invoice's issue and due dates. |
| `BILLKEEPER_SELLER_NAME` | Your name as shown on rendered invoices. |
| `BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS` | Keep `0` in production: `1` lets webhooks reach private addresses, including the server's own network. |

Tax rates, the tax configuration and the dunning policy are in the database, not in settings: change them through
the API.

**Checked by:** [test/slice9/configuration.test.ts](../test/slice9/configuration.test.ts) (every variable the code
reads is in configuration.md with its real default; bad values are refused with one error line),
[test/slice10/operations.test.ts](../test/slice10/operations.test.ts) (every variable is in the table above).

## Health check

`GET /healthz` needs no API key and answers `200` with `{"ok":true}` while the process is up and serving requests.
It does not touch the database: use it for "is the process alive" (a load balancer, a container's liveness probe).
For "is it doing its work", watch the metrics below; a scrape of `/metrics` reads the database and fails if it
cannot.

**Checked by:** [test/slice10/serve.test.ts](../test/slice10/serve.test.ts).

## Metrics

`GET /metrics` needs the API key and answers in the Prometheus text format. Every value is read from the database at
the time of the scrape, so the numbers survive restarts and agree between two servers on one file.

```bash
curl -s -H "authorization: Bearer $BILLKEEPER_API_KEY" localhost:8080/metrics
```

| Metric | Type | Labels | What it counts |
| --- | --- | --- | --- |
| `billkeeper_subscriptions` | gauge | `status` | Subscriptions in each status: `trialing`, `active`, `past_due`, `unpaid`, `paused`, `canceled` |
| `billkeeper_mrr_minor_units` | gauge | `currency` | Monthly recurring revenue, in minor units (cents) |
| `billkeeper_due_subscriptions` | gauge | | Subscriptions whose renewal, trial end, end of term, resume date or scheduled change is due now: the billing run's work still to do |
| `billkeeper_invoices_awaiting_charge` | gauge | | Open invoices never charged |
| `billkeeper_invoices_due_for_retry` | gauge | | Open invoices whose next dunning retry is due now |
| `billkeeper_webhook_deliveries_due` | gauge | | Webhook deliveries ready to send now |
| `billkeeper_webhook_deliveries_retrying` | gauge | | Webhook deliveries that failed at least once and wait for their next attempt (shown once there has been a delivery) |
| `billkeeper_webhook_deliveries_dead` | gauge | | Webhook deliveries given up after their last attempt (shown once there has been a delivery) |
| `billkeeper_events_total` | counter | | Events recorded since the database was created |
| `billkeeper_schema_version` | gauge | | The database's schema version |
| `billkeeper_scheduled_changes_total` | counter | `event` | Scheduled changes by what happened to them: `scheduled`, `applied`, `skipped`, `canceled` (shown once there has been one) |
| `billkeeper_scheduled_changes_canceled_total` | counter | `cause` | Canceled scheduled changes by cause: `requested`, `superseded`, `subscription_ended`, `renewal_moved` (shown once there has been one) |
| `billkeeper_scheduled_changes_pending` | gauge | | Scheduled changes waiting for their date (shown once there has been one) |

Before 0.2 a failing webhook endpoint was nearly invisible here: `billkeeper_webhook_deliveries_due` counts only
deliveries whose time has come, and a failing delivery spends most of its time waiting minutes to hours for its next
attempt. The `retrying` and `dead` gauges show it.

**Checked by:** [test/slice6/metrics.test.ts](../test/slice6/metrics.test.ts) (the scheduled-change families),
[test/slice10/operations.test.ts](../test/slice10/operations.test.ts) (this table is exactly the metrics the code
serves; a failing endpoint shows in `retrying` and then `dead`), [test/api/compat.test.ts](../test/api/compat.test.ts)
(the recorded `/metrics` answer of a database without deliveries or scheduled changes is unchanged).

## Logs

The server and the command line write one JSON object per line on stderr. `BILLKEEPER_LOG=off` turns them off. The
library itself never logs unless it is given a logger (`logger` in the `Billing` options; `jsonLogger()` writes these
lines).

```json
{"t":"2025-03-14T09:00:00.000Z","level":"info","msg":"scheduled change applied","changeId":"sch_...","subscriptionId":"sub_...","customerId":"cus_...","effectiveAt":"2025-03-14T09:00:00.000Z","timing":"mid_period","kinds":["quantity"],"invoiceIds":["inv_..."]}
```

Every line has `t` (the time, ISO 8601 UTC), `level` (`info`, `warn` or `error`) and `msg`, then the fields of that
message:

| Level | Message | Fields | What to do |
| --- | --- | --- | --- |
| info | `scheduled change applied` | `changeId`, `subscriptionId`, `customerId`, `effectiveAt`, `timing` (`renewal` or `mid_period`), `kinds`, `invoiceIds` | Nothing: a record of what the run did. |
| error | `billing run: a subscription could not be processed` | `subscriptionId`, `error` | The subscription's data is damaged; it repeats at every tick until fixed. See [A stuck subscription](runbook.md#a-stuck-subscription). |
| error | `billing run: a charge could not be recorded` | `invoiceId`, `error` | The gateway did not answer, or its answer could not be written (for example the database was busy). Nothing was recorded; the next run repeats the same attempt with the same idempotency key, so the customer is not charged twice. If it repeats, check the gateway, then [A locked database](runbook.md#a-locked-database). |
| warn | `webhooks: deliveries given up after their last retry` | `dead` | An endpoint failed every attempt. See [A dispatcher backlog](runbook.md#a-dispatcher-backlog). |
| error | `background run failed` | `error` | The whole tick failed, usually because the database could not be read or written. It is tried again at the next tick. |

What never appears in a log line: customer emails and names, coupon codes, the free-text reason of a change, webhook
payloads, the API key. Any field whose name contains `secret`, `token`, `password`, `authorization`, `api_key` or
`card` is written as `[redacted]`.

Two kinds of plain (not JSON) lines can also appear on stderr, with the request id the client got in `x-request-id`:

- `[<request id>] <error>`: a request failed in a way Billkeeper did not expect. The client got `500`
  `internal_error`. This is a bug; please report it with the line.
- `[<request id>] could not store the answer for idempotency key replays: <message>`: the request succeeded, but a
  retry with the same `Idempotency-Key` will not get the stored answer back.

Before 0.2 the server's background run threw its errors away: a subscription it could not process was logged
nowhere, and an operator who ran only `billkeeper serve` never saw it.

**Checked by:** [test/slice6/logs.test.ts](../test/slice6/logs.test.ts) (one line per applied change, with those
fields and nothing else; silent by default), [test/slice10/serve.test.ts](../test/slice10/serve.test.ts) (the line
from a running `serve`, and the background run's errors), [test/slice10/operations.test.ts](../test/slice10/operations.test.ts)
(this table lists exactly the messages in the code).

## Running billing from cron

Instead of (or as well as) the server's loop, billing can run from cron:

```bash
billkeeper run
```

It bills everything due, sends due webhooks, and prints two summary lines. It exits with:

- **0** when everything due was processed;
- **2** when a subscription could not be processed or a charge could not be recorded. Each one is named on stderr
  (`error on sub_...: <reason>` or `error on inv_...: <reason>`), and everything else was still processed. Before 0.2 it exited 0 in this case, so
  cron never noticed;
- **1** when it could not run at all (a bad setting, a database it cannot open).

**Checked by:** [test/slice10/operations.test.ts](../test/slice10/operations.test.ts) (exit 2 and the error line for a
subscription whose plan was deleted), the [stuck subscription](runbook.md#a-stuck-subscription) transcript.

## Backups

```bash
billkeeper backup "/var/backups/billkeeper/billing-$(date +%F).db"
```

- It writes a consistent copy of the whole database in one file (SQLite `VACUUM INTO`). The server keeps running
  and keeps writing while it does.
- It copies the database as it is: it never upgrades the schema first, so it is the right tool before an upgrade.
- It refuses to overwrite an existing file, a path with characters other than letters, digits, spaces, `_`, `.`,
  `/` and `-` (or with `..`), and a path starting with `-`, which is an option typed by mistake (before 0.2,
  `billkeeper backup --help` wrote a backup named `--help`).
- A backup is an ordinary Billkeeper database: check one with the same build, on a copy,
  `BILLKEEPER_DB=/tmp/check.db billkeeper verify`.

To restore: stop every process that uses the database, delete the `-wal` and `-shm` files next to it, copy the
backup over it, start again and run `billkeeper verify`.

```bash
rm -f billing.db-wal billing.db-shm && cp /var/backups/billkeeper/billing-2025-03-14.db billing.db
```

Anything written after the backup is lost by a restore, including invoices already sent to customers and payments
already taken. Invoice numbers continue from the backup's numbers, so a number already sent could be used again:
before restoring over real activity, read [A damaged book](runbook.md#a-damaged-book) and consider repairing instead.

**Checked by:** [test/slice9/backup-restore.test.ts](../test/slice9/backup-restore.test.ts) (a backup is taken as it
is, restores and upgrades to the same result; it refuses a path with no database),
[test/slice10/operations.test.ts](../test/slice10/operations.test.ts) (an option typed as the path),
[docs/runbook.md](runbook.md) (backups taken and used in real runs).

## Upgrading

[upgrading.md](upgrading.md) has the full procedure and a walk-through. In short:

1. `billkeeper migrate --status`: what would change (exit 2 when something is pending).
2. Stop every process that writes to the database (the server, cron jobs, your own code).
3. `billkeeper backup <file>`.
4. `billkeeper migrate`.
5. `billkeeper verify`.
6. Start the new version. `billkeeper_schema_version` shows the new version.

To roll back, restore the backup; never start an older version on an upgraded file.

**Checked by:** [test/slice9/migrate-cli.test.ts](../test/slice9/migrate-cli.test.ts),
[test/slice9/backup-restore.test.ts](../test/slice9/backup-restore.test.ts),
[test/slice10/examples.test.ts](../test/slice10/examples.test.ts) (`npm run example:upgrade` upgrades a real 0.1.0
database).

## What to watch

| Signal | Usually means | Where to go |
| --- | --- | --- |
| `/healthz` does not answer `200` | The process is down or hung | Restart it; look at the last lines on stderr |
| `billkeeper_due_subscriptions` above 0 for more than a few ticks | Billing is not running, or a subscription cannot be processed | [A stuck subscription](runbook.md#a-stuck-subscription) |
| Any log line with `"level":"error"`, or `billkeeper run` exiting 2 | Same | [A stuck subscription](runbook.md#a-stuck-subscription) |
| `billkeeper_subscriptions{status="past_due"}` rising, or `billkeeper_invoices_due_for_retry` above 0 for more than a few ticks | Renewals failing to charge | [A renewal that keeps failing](runbook.md#a-renewal-that-keeps-failing) |
| `billkeeper_webhook_deliveries_retrying` above 0 for an hour, or `billkeeper_webhook_deliveries_dead` rising | A webhook endpoint is failing | [A dispatcher backlog](runbook.md#a-dispatcher-backlog) |
| `billkeeper_webhook_deliveries_due` high and not falling | More webhooks than 100 per tick can send | [A dispatcher backlog](runbook.md#a-dispatcher-backlog) |
| Clients getting `503` `busy` | Something holds the write lock | [A locked database](runbook.md#a-locked-database) |
| `billkeeper_scheduled_changes_total{event="skipped"}` rising | Scheduled changes to archived plans or unusable coupons | `GET /v1/events?type=subscription.scheduled_change_skipped` names them and why ([scheduled-changes.md](scheduled-changes.md)) |
| A nightly `billkeeper verify` exiting 2 | Damaged or inconsistent data | [Integrity checks](troubleshooting.md#integrity-checks), [A damaged book](runbook.md#a-damaged-book) |
| `billkeeper_schema_version` not what the release notes say | The upgrade did not happen, or an old process is still running | [upgrading.md](upgrading.md) |

A nightly cron job that covers the routine part:

```bash
billkeeper backup "/var/backups/billkeeper/billing-$(date +%F).db" && billkeeper verify
```

**Checked by:** [test/slice10/runbook.test.ts](../test/slice10/runbook.test.ts) (each procedure linked above was run
on a real database and ends with the problem solved).
