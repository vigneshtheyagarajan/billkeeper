# Architecture

## Layers

1. **core**: functions over plain data. A subscription is a value and `renew(sub, plan)` returns the next value; nothing
   here reads a clock, a database or the network. This is where the arithmetic lives and where it is easiest to check.
2. **storage**: one SQLite file. Each entity is a JSON document in a `data` column; other columns exist to index, look up
   or make rows unique. Money columns are integers. Migrations are numbered and applied in order on open, all pending
   ones in one transaction (fully upgraded or untouched); a database from a newer build is refused. See
   [upgrading.md](upgrading.md).
3. **billing**: orchestration. Every public method of `Billing` reads, decides with core functions, and writes in one
   transaction. Calls to the payment gateway happen outside transactions.
4. **api / cli**: thin adapters over `Billing`: 69 HTTP API routes and 21 command-line commands.

## Transactions

`Db.tx` takes the write lock up front (`BEGIN IMMEDIATE`) so two writers never deadlock on a lock upgrade. Nested calls
become savepoints. Events, webhook deliveries, the invoice number, the credit ledger and the invoice itself are written
in the same transaction as the change that caused them; either all of it exists or none of it.

Several engines may share one database file (two servers, or a server and `billkeeper run`).

- **Writers** take turns on the write lock. One that waits longer than `BILLKEEPER_BUSY_TIMEOUT_MS` gets a `BusyError`
  (HTTP `503 busy`, retryable), with nothing written.
- **Reports that read many rows** take a read transaction (`Db.read`), which sees one consistent snapshot without
  blocking writers (WAL mode). These are the MRR report and the MRR forecast.
- **Charges** are made outside any transaction, with an idempotency key. A charge that two collectors make at once is
  recorded once, and the billing run skips an invoice that someone else charged after the run listed it.

## Charging a customer

```text
issue invoice (tx)  ->  gateway.charge(key = invoice:attempt)  ->  record result (tx)
```

If the process dies after the gateway answered but before the result was recorded, the next run repeats the same
attempt with the same key; the gateway returns the first result instead of charging again.

Two collectors can also send the same attempt at once, for example two engines on one database, or a run and a
"pay now". They share the key, so the gateway makes one charge and answers both. A charge is recorded once per
(invoice, attempt, gateway reference), and the second answer is skipped.

If the invoice really changed while a charge was in flight (it was voided, or paid another way) and money was
taken, that money goes to the customer's credit balance instead of being lost. `billkeeper verify` reports a charge
recorded twice as `duplicate-payment`. In 0.1.0 that could happen, and it credited the customer with money never
received. `billkeeper replay-credits` lists those cases, and `--reverse <payment id>|all --note <text>` reverses them.
A reversal marks the second record `duplicate`, so it counts nowhere, and takes back as much of the credit as is still
on the balance. It never touches an invoice. Credit that has already paid later invoices is reported and left to the
operator.

One invoice whose result cannot be recorded (the transaction fails) is reported as an `error` for that invoice.
The run goes on collecting the others, and the next run repeats the same attempt with the same key.

## Invoice arithmetic

1. subtotal = sum of line amounts (credits are negative)
2. coupon discount on the discountable lines, allocated per line by largest remainder
3. tax on each line after its discount; exclusive tax is added, inclusive tax is only reported
4. total = subtotal - discount + exclusive tax, never below zero; a shortfall becomes customer credit
5. customer credit is applied to the total; what remains is the amount due

`assertInvariants` re-checks these identities every time an invoice is built, and `billkeeper verify` re-checks every
stored invoice, ledger and invoice number sequence.

## Subscription states

`trialing`, `active`, `past_due`, `unpaid`, `paused`, `canceled`. Allowed transitions are listed in
`src/core/subscription.ts`. A past-due subscription is not renewed again until its open invoice is paid or the dunning
policy gives up.

## Scheduled changes

Future-dated plan, quantity and coupon changes and cancellations live in the `scheduled_changes` table. The earliest
one that can act is folded into the subscription's `due_at`, so the billing run finds it with the same query as
renewals. The run applies it before the renewal, in the same transaction. See [scheduled changes](scheduled-changes.md).

## MRR forecast

`src/core/forecast.ts` replays the billing run in memory over every live subscription. It uses the same core
functions and the same order as the run, skips the invoices, and starts from one read of the store
(`src/billing/forecast.ts`). This gives what the MRR report will say on the first of each coming month. The MRR of
one subscription is defined once, in `mrrContribution`, and the report and the forecast both use it. See
[mrr-forecast.md](mrr-forecast.md).

## Dunning

A failed charge is classified as soft (insufficient funds, network) or hard (stolen card, closed account). Soft failures
are retried at the delays in the dunning policy; a hard failure or the last failed retry applies the policy's final
action: cancel, mark unpaid or pause. A subscription that was paused in the meantime stays paused when the final action is
"mark unpaid", because a paused subscription cannot become unpaid. The invoice is marked uncollectible as usual. (In
0.1.0 this case stopped the billing run.) In the same way, the final action "pause" leaves an already paused or unpaid
subscription as it is. Until 0.2 that case failed on every run, and it paused the subscription again after the
customer resumed.

## Events and webhooks

Every event is stored with a strictly increasing sequence number. Active webhooks that match an event pattern
(`invoice.*`, `*`) get a delivery row in the same transaction. Deliveries are sent in event order, signed with
`t=<seconds>,v1=<hmac>`, retried with backoff (1 min up to 24 h), and then marked dead. Each endpoint is served on its
own, side by side with the others, so a slow endpoint delays only itself. A dispatcher claims an endpoint's due
deliveries in a write transaction before sending them, so two dispatchers (the server's loop and a cron
`billkeeper run`, or two servers on one file) never send a delivery twice; the claim runs out after the worst-case
sending time plus a minute, in case the process dies. Host names are resolved at delivery, and an endpoint whose name
resolves to any private address is refused.
(`invoice.*`, `*`) get a delivery row in the same transaction.
- Deliveries are sent in event order, signed with `t=<seconds>,v1=<hmac>`, retried with backoff (1 min up to 24 h),
  and then marked dead.
- Each delivery is claimed before it is sent, so two dispatchers never send it twice. A claim left by a dispatcher
  that died runs out after two minutes.
- Every kind, its payload and its order are in [events.md](events.md). What `billkeeper verify` checks is in
  [integrity.md](integrity.md).

## Public API

`import { ... } from "billkeeper"` gives what `src/index.ts` exports, and nothing else is promised to stay stable.
Every export has a doc comment. `test/slice10/library.test.ts` checks that this list is exactly the exports, and runs
the README's library examples against them.

- **The engine:** `Billing` (every operation the API and the command line expose), with `BillingOptions`,
  `CreatedSubscription`, `RunReport`, and the scheduled-change types `ScheduledChange`, `ScheduledAction` and
  `ScheduledChangeStatus`.
- **Storage:** `Store` (`Store.open(path)`; see [upgrading.md](upgrading.md#for-library-users)) and `backupTo`.
- **Payments:** `PaymentGateway`, `ChargeRequest`, `ChargeResult`, `RefundRequest`, `RefundResult`, and
  `FakeGateway` for tests and development.
- **Time:** `Clock`, `SystemClock` and `ManualClock`.
- **Webhooks:** `dispatchDue` (send due deliveries) and `isPrivateHost`.
- **Reports and checks:** `overview`, `mrrReport`, `revenueReport`, `agingReport`, `verifyIntegrity` and
  `IntegrityReport`.
- **The HTTP API:** `createApp` (a server, not listening) and `listen` (listening, with the background billing loop),
  with `ServerOptions`.
- **Logging:** `Logger`, `jsonLogger` (the JSON lines of [operations.md](operations.md#logs)) and `silentLogger`.
- **Errors:** `BillingError` and its subclasses `ValidationError`, `NotFoundError`, `ConflictError`, `StateError`,
  `AuthError`, `GatewayError`, `BusyError`, `SchemaTooNewError`, `MigrationError`, and `isBillingError`.
- **Money:** `Money`, `Currency`, `CURRENCY_EXPONENTS`, `isSupportedCurrency`, `exponentOf`, `money`, `zero`, `add`,
  `sub`, `negate`, `abs`, `isZero`, `isNegative`, `compare`, `min`, `max`, `sum`, `sumAmounts`, `times`, `mulRatio`,
  `divRound`, `RoundingMode`, `ROUNDING_MODES`, `PPM`, `percentOf`, `percentToPpm`, `ppmToPercent`, `allocate`,
  `allocateSigned`, `shareOf`, `formatAmount`, `formatMoney` and `parseAmount`. [money-and-time.md](money-and-time.md) has the rules.
