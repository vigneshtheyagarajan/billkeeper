# Architecture

## Layers

1. **core**: functions over plain data. A subscription is a value and `renew(sub, plan)` returns the next value; nothing
   here reads a clock, a database or the network. This is where the arithmetic lives and where it is easiest to check.
2. **storage**: one SQLite file. Each entity is a JSON document in a `data` column; other columns exist to index, look up
   or make rows unique. Money columns are integers. Migrations are numbered and applied in order on open.
3. **billing**: orchestration. Every public method of `Billing` reads, decides with core functions, and writes in one
   transaction. Calls to the payment gateway happen outside transactions.
4. **api / cli**: thin adapters over `Billing`.

## Transactions

`Db.tx` takes the write lock up front (`BEGIN IMMEDIATE`) so two writers never deadlock on a lock upgrade. Nested calls
become savepoints. Events, webhook deliveries, the invoice number, the credit ledger and the invoice itself are written
in the same transaction as the change that caused them; either all of it exists or none of it.

## Charging a customer

```
issue invoice (tx)  ->  gateway.charge(key = invoice:attempt)  ->  record result (tx)
```

If the process dies after the gateway answered but before the result was recorded, the next run repeats the same
attempt with the same key; the gateway returns the first result instead of charging again. If the invoice changed while
the call was in flight and money was taken, the money goes to the customer's credit balance instead of being lost.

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

## Dunning

A failed charge is classified as soft (insufficient funds, network) or hard (stolen card, closed account). Soft failures
are retried at the delays in the dunning policy; a hard failure or the last failed retry applies the policy's final
action: cancel, mark unpaid or pause.

## Events and webhooks

Every event is stored with a strictly increasing sequence number. Active webhooks that match an event pattern
(`invoice.*`, `*`) get a delivery row in the same transaction. Deliveries are sent in event order, signed with
`t=<seconds>,v1=<hmac>`, retried with backoff (1 min up to 24 h), and then marked dead. Each endpoint is served on its
own, side by side with the others, so a slow endpoint delays only itself. A dispatcher claims an endpoint's due
deliveries in a write transaction before sending them, so two dispatchers (the server's loop and a cron
`billkeeper run`, or two servers on one file) never send a delivery twice; the claim runs out after the worst-case
sending time plus a minute, in case the process dies. Host names are resolved at delivery, and an endpoint whose name
resolves to any private address is refused.
