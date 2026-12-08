# Runbook

Procedures for five incidents. Each one was run on a real database file with the commands shown, and the output under
each procedure is the real output of that run:

- the `billkeeper` command line, built from this repository;
- the HTTP API of `billkeeper serve`, on the same file;
- the real clock (December 2026).

[test/slice10/runbook/run-all.sh](../test/slice10/runbook/run-all.sh) runs all five again. It makes each starting
point with [test/slice10/runbook-setup.ts](../test/slice10/runbook-setup.ts) and keeps the transcripts next to itself;
`test/slice10/runbook.test.ts` checks that the transcripts shown here are those files.

For what an error code or a `verify` finding means, see [troubleshooting.md](troubleshooting.md). For the settings
and the metrics, see [operations.md](operations.md).

In the transcripts, `api` is a small helper for the HTTP API of the server in question:

```bash
api() { curl -s -X "$1" "localhost:$PORT$2" -H "authorization: Bearer $KEY" ${3:+-H "content-type: application/json" -d "$3"}; echo; }
```

Before you change anything, whatever the incident: `billkeeper backup <file>`. It copies the database as it is, while
everything keeps running.

## A stuck subscription

**Signs:**

- `billkeeper verify` warns `scheduled-change-overdue`, or `billkeeper run` (or the server's log) reports
  `error on <subscription>` at every run;
- `billkeeper_due_subscriptions` stays above 0 between runs.

**Two different causes.** A warning alone usually means nobody runs billing. Check the cron job or that
`billkeeper serve` is up, then run it once by hand. An `error on <subscription>` at every run means the run cannot
process that subscription: its data is damaged. Here it is `missing-plan`: its plan was deleted by hand, so its renewal
can never be invoiced.

1. `billkeeper verify`: see what is wrong, and with which subscription.
2. `billkeeper run`: the run processes everything else and names what it cannot. It exits 2 and writes the errors to
   stderr.
3. Back up, then repair the data. Here that means copying the plan row back from the last nightly backup, because
   Billkeeper never deletes plans itself. The `node` one-liners use the SQLite driver built into Node; `sqlite3`
   does the same.
4. `billkeeper run`, then `billkeeper verify`: the overdue renewal is invoiced now, and verify is clean.

```text
$ billkeeper verify
checked 3 customers, 3 invoices, 3 subscriptions, 3 payments
WARNING [scheduled-change-overdue] sch_se17epw7bt72acg8: pending since 2026-12-06T15:20:44.338Z (able to apply since 2026-12-06T15:20:44.338Z); it should have been applied by now
  what to do: Check that the billing run is running (billkeeper run, or the server's loop) and look at its errors for this subscription.
ERROR [missing-plan] sub_cx0hbs1nf8m4jfjv: plan plan_8m7h2zys1v8fgstd does not exist
  what to do: Restore the plan (plans are never deleted by Billkeeper) from a backup or a catalog export.
PROBLEMS FOUND
(exit 2)
$ billkeeper run
processed 3 subscriptions, issued 3 invoices, 3 collection attempts
webhooks: 0 delivered, 0 to retry, 0 dead
error on sub_cx0hbs1nf8m4jfjv: plan plan_8m7h2zys1v8fgstd does not exist
(exit 2)
$ billkeeper backup stuck-before-repair.db
wrote stuck-before-repair.db
(exit 0)
$ node -e 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync("stuck-nightly.db", { readOnly: true }); console.log(db.prepare("SELECT id, data FROM plans WHERE id = ?").get("plan_8m7h2zys1v8fgstd"))'
[Object: null prototype] {
  id: 'plan_8m7h2zys1v8fgstd',
  data: '{"id":"plan_8m7h2zys1v8fgstd","name":"Legacy","currency":"EUR","interval":{"unit":"month","count":1},"pricing":{"model":"flat","amount":4900},"usage":null,"trialDays":0,"metadata":{},"active":true,"createdAt":1793121644320}'
}
(exit 0)
$ node -e 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync("stuck.db"); db.exec("ATTACH DATABASE \"stuck-nightly.db\" AS nightly"); console.log(db.prepare("INSERT INTO plans SELECT * FROM nightly.plans WHERE id = ?").run("plan_8m7h2zys1v8fgstd"))'
{ lastInsertRowid: 2, changes: 1 }
(exit 0)
$ billkeeper run
processed 1 subscriptions, issued 1 invoices, 1 collection attempts
webhooks: 0 delivered, 0 to retry, 0 dead
(exit 0)
$ billkeeper verify
checked 3 customers, 7 invoices, 3 subscriptions, 7 payments
OK
(exit 0)
```

## A renewal that keeps failing

**Signs:**

- an open invoice with `attemptCount` going up;
- `subscription.past_due` and `invoice.payment_failed` events;
- `billkeeper_invoices_due_for_retry` above 0 at retry times.

This is dunning doing its job: the card is declined, and the invoice is retried on the policy's schedule
(`GET /v1/dunning-policy`). After the last retry, the policy's final action applies (here: mark unpaid). You only
need to act if you know something the gateway does not.

1. Find the invoice: `billkeeper invoices --status open`. Its history is in `billkeeper events`.
2. Look at it: `attemptCount`, `nextAttemptAt` and `lastError` say how far dunning is.
3. Choose what happens:
   - **The customer fixed the card:** charge now, without waiting for the next retry:
     `POST /v1/invoices/:id/pay`.
   - **The customer paid another way:** `POST /v1/invoices/:id/mark-paid` with a reference.
   - **Give up now:** `POST /v1/invoices/:id/uncollectible` (write it off; the retries stop).
4. A paid invoice reactivates the subscription (`past_due` → `active`) once none of its invoices is still open.
   `billkeeper verify` to finish.

```text
$ billkeeper invoices --status open
number           status  customer              total      due
INV-2026-000002  open    cus_vwrb0sae516e6acb  60.00 EUR  60.00
(exit 0)
$ billkeeper events --after 0 | grep -E 'payment.failed|past_due|payment_failed'
    11  2026-12-06T17:20:46.880Z  payment.failed  pay_8y79w8ckemjyqf74
    12  2026-12-06T17:20:46.880Z  invoice.payment_failed  inv_zbwn9dqvb5n6z3cv
    13  2026-12-06T17:20:46.881Z  subscription.past_due  sub_pw5602b8dfn6214h
    14  2026-12-06T17:20:46.881Z  payment.failed  pay_nj3a7jvem30hy2w1
    15  2026-12-06T17:20:46.881Z  invoice.payment_failed  inv_zbwn9dqvb5n6z3cv
(exit 0)
$ api GET /v1/invoices/inv_zbwn9dqvb5n6z3cv | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);console.log({status:i.status,number:i.number,amountDue:i.amountDue,attemptCount:i.attemptCount,nextAttemptAt:new Date(i.nextAttemptAt).toISOString(),lastError:i.lastError})})'
{
  status: 'open',
  number: 'INV-2026-000002',
  amountDue: 6000,
  attemptCount: 2,
  nextAttemptAt: '2026-12-09T17:20:46.881Z',
  lastError: 'the payment was declined (insufficient_funds)'
}
(exit 0)
$ api POST /v1/invoices/inv_zbwn9dqvb5n6z3cv/pay
{"outcome":"paid","invoice":{"id":"inv_zbwn9dqvb5n6z3cv","number":"INV-2026-000002","customerId":"cus_vwrb0sae516e6acb","subscriptionId":"sub_pw5602b8dfn6214h","currency":"EUR","status":"paid","lines":[{"id":"li_nwhdkbm9x2708esn","kind":"subscription","description":"Team x 4 (3 Dec 2026 to 3 Jan 2027)","quantity":4,"unitAmount":1500,"amount":6000,"discountAmount":0,"taxAmount":0,"taxable":true,"discountable":true,"planId":"plan_3v4nsxqebyv3vx17","periodStart":1796318446867,"periodEnd":1798996846867}],"subtotal":6000,"discountTotal":0,"couponId":null,"taxExclusive":0,"taxInclusive":0,"taxBreakdown":[],"reverseCharge":false,"total":6000,"balanceCredited":0,"creditApplied":0,"amountDue":6000,"amountPaid":6000,"periodStart":1796318446867,"periodEnd":1798996846867,"createdAt":1796577646878,"finalizedAt":1796577646878,"dueAt":1797787246878,"paidAt":1796577649301,"voidedAt":null,"attemptCount":2,"nextAttemptAt":null,"lastError":null}}
(exit 0)
$ api GET /v1/subscriptions/sub_pw5602b8dfn6214h | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).status))'
active
(exit 0)
$ billkeeper verify
checked 1 customers, 2 invoices, 1 subscriptions, 4 payments
OK
(exit 0)
```

## A locked database

**Signs:**

- API writes answer `503` with `{"error": {"code": "busy"}}` and `Retry-After: 1`;
- commands fail with `error: busy: ...`;
- the billing run reports `the database is busy` for subscriptions.

Reads keep working. Nothing is written by a refused request, so clients can send it again.

Something holds SQLite's write lock for longer than `BILLKEEPER_BUSY_TIMEOUT_MS` (5 s by default). That can be a long
transaction in another process, a tool with the file open in a write transaction, or a stuck process.

1. Confirm: a write fails with `busy`, a read still works.
2. Find the processes that have the file open. On Linux, `/proc/<pid>/fd` lists each process's open files, and
   `lsof billing.db` or `fuser billing.db` do the same where installed. The Billkeeper server always has it open, so
   look for anything else.
3. Stop the other process: let it finish if it is a legitimate job, kill it if it is stuck. An interrupted transaction
   is rolled back, so nothing is half written.
4. Send the failed writes again, then run `billkeeper verify`.

Here the other process is a script standing in for a maintenance job that holds a write transaction for 20 seconds.

```text
$ api POST /v1/customers '{"email": "new@example.com", "name": "New"}'
{"error":{"code":"busy","message":"the database is busy; nothing was written, retry in a moment","details":{"retryable":true},"error":{"code":"busy","message":"the database is busy; nothing was written, retry in a moment","details":{"retryable":true}}}}
(exit 0)
$ curl -s -o /dev/null -D - -X POST localhost:18092/v1/customers -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"email": "new@example.com", "name": "New"}' | grep -iE '^(HTTP|retry-after)'
HTTP/1.1 503 Service Unavailable
retry-after: 1
(exit 0)
$ BILLKEEPER_BUSY_TIMEOUT_MS=500 billkeeper schedule sub_pw5602b8dfn6214h --at +1d --quantity 5
error: busy: the database is busy; nothing was written, retry in a moment
(exit 5)
$ for p in /proc/[0-9]*; do ls -l $p/fd 2>/dev/null | grep -q 'locked.db$' && ps -o pid=,args= -p ${p#/proc/}; done; true
 1001 node /workspace/billkeeper/dist/cli/index.js serve
 1009 node -e const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("locked.db");d.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");console.log("holding");setTimeout(()=>{d.exec("ROLLBACK");process.exit(0)},20000)
(exit 0)
$ kill 1009
(exit 0)
$ api POST /v1/customers '{"email": "new@example.com", "name": "New"}'
{"id":"cus_5262367fxdhjmdzg","email":"new@example.com","name":"New","country":null,"region":null,"taxId":null,"business":false,"metadata":{},"currency":null,"balance":0,"createdAt":1796577664166,"deletedAt":null}
(exit 0)
$ billkeeper verify
checked 2 customers, 2 invoices, 1 subscriptions, 4 payments
OK
(exit 0)
```

## A dispatcher backlog

**Signs:**

- `billkeeper_webhook_deliveries_retrying` goes up, or `billkeeper_webhook_deliveries_dead` is above 0;
- `billkeeper run` says `N to retry`;
- a consumer misses events.

The endpoint is down or answers with an error. Each delivery is retried after 1 minute, 5 minutes, 30 minutes,
2 hours, 6 hours and 24 hours, then given up (`dead`).

1. See it: the metrics, and `GET /v1/webhooks/:id/deliveries` (each delivery's `lastError` and `nextAttemptAt`).
2. Fix the endpoint. Billkeeper cannot do that part.
3. The deliveries go out at their next attempt, from the server's loop or `billkeeper run`. They are not sent earlier:
   the retry times are kept, so a recovering endpoint is not flooded.
4. Deliveries already `dead` are not sent again. The consumer catches up from the event log with
   `GET /v1/events?after=<last seq it processed>`, which has every event in order.

Here a local endpoint answered 500 for five new subscriptions' worth of events (30 deliveries), then recovered.

```text
$ billkeeper run
processed 0 subscriptions, issued 0 invoices, 0 collection attempts
webhooks: 0 delivered, 30 to retry, 0 dead
(exit 0)
$ api GET /metrics | grep -E '^billkeeper_(webhook|events)'
billkeeper_webhook_deliveries_due 0
billkeeper_events_total 31
billkeeper_webhook_deliveries_retrying 30
billkeeper_webhook_deliveries_dead 0
(exit 0)
$ api GET '/v1/webhooks/whk_runbookbacklog01/deliveries' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).items;const by={};for(const d of r){const k=d.status+" / "+(d.lastError??"-");by[k]=(by[k]??0)+1}console.log(by,"next attempt:",new Date(Math.min(...r.map(d=>d.nextAttemptAt??Infinity))).toISOString())})'
{ 'pending / the endpoint answered 500': 30 } next attempt: 2026-12-06T17:22:06.862Z
(exit 0)
$ echo 200 > endpoint-status
(exit 0)
$ sleep 61
(exit 0)
$ billkeeper run
processed 0 subscriptions, issued 0 invoices, 0 collection attempts
webhooks: 30 delivered, 0 to retry, 0 dead
(exit 0)
$ api GET /metrics | grep -E '^billkeeper_webhook'
billkeeper_webhook_deliveries_due 0
billkeeper_webhook_deliveries_retrying 0
billkeeper_webhook_deliveries_dead 0
(exit 0)
```

## A damaged book

**Signs:** `billkeeper verify` reports errors. The most likely one on a database that ran 0.1.0 with two engines is
`duplicate-payment`: one gateway charge recorded twice, which credited the customer with money never received.

1. `billkeeper verify` names the damage; [troubleshooting.md](troubleshooting.md#integrity-checks) says what to do
   about each finding.
2. Back up.
3. For `duplicate-payment`, `billkeeper replay-credits` lists each duplicate and what can be taken back.
   `--reverse <payment id>` (or `all`) with `--note <text>` reverses it: the record is marked `duplicate`, and the
   credit still on the balance is taken back. Invoices are never changed.
4. `billkeeper verify` again.

This is the 0.1.0 database from `test/slice9/fixtures/original-0.1.0.db`, so the first command also upgrades it
(the `note:` line).

```text
$ billkeeper verify
note: upgraded the database from schema version 3 to 4 (4 scheduled subscription changes)
checked 10 customers, 17 invoices, 13 subscriptions, 21 payments
ERROR [duplicate-payment] inv_brm23hbexdscp0sa: attempt 1 (ch_book_000020) is recorded twice, as pay_adzh934zjqzpnbn0 and pay_jnv9f137qaw5y9tn; a balance credit made from it may be money that was never received (see billkeeper replay-credits)
  what to do: Run billkeeper replay-credits, review, then reverse with --reverse <payment id> --note <text>.
PROBLEMS FOUND
(exit 2)
$ billkeeper backup damaged-before-repair.db
wrote damaged-before-repair.db
(exit 0)
$ billkeeper replay-credits
payment record        duplicate of          invoice          customer              credited  still on balance  already used  reversed
pay_jnv9f137qaw5y9tn  pay_adzh934zjqzpnbn0  INV-2025-000017  cus_vhda9d0njsefqys2  40.00     40.00             0.00          no
1 duplicate payment record(s); 40.00 EUR can be taken back
(exit 0)
$ billkeeper replay-credits --reverse pay_jnv9f137qaw5y9tn --note 'duplicate from the 0.1.0 replay bug, INC-0042'
reversed pay_jnv9f137qaw5y9tn: took back 40.00 EUR
(exit 0)
$ billkeeper replay-credits
payment record        duplicate of          invoice          customer              credited  still on balance  already used  reversed
pay_jnv9f137qaw5y9tn  pay_adzh934zjqzpnbn0  INV-2025-000017  cus_vhda9d0njsefqys2  40.00     0.00              0.00          yes
0 duplicate payment record(s); 0 can be taken back
(exit 0)
$ billkeeper verify
checked 10 customers, 17 invoices, 13 subscriptions, 21 payments
OK
(exit 0)
```
