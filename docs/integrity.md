# Integrity checks

`billkeeper verify` (and `GET /v1/reports/integrity`) re-derives what Billkeeper promises from what is stored, and
reports every difference. It is read-only and safe to run on a live database, for example from cron.

```bash
billkeeper verify            # text: each finding, with what to do; "OK" or "PROBLEMS FOUND"
billkeeper verify --json     # {ok, checked, strict, findings: [{severity, check, subject, message, action, repair}]}
billkeeper verify --strict   # warnings fail too
```

| Exit code | Meaning |
| --- | --- |
| 0 | no errors (warnings, if any, are printed) |
| 2 | at least one error; or, with `--strict`, at least one warning |
| 1 | bad usage |

- **Severity.** An **error** means the data breaks a rule Billkeeper guarantees: money or numbering is wrong, or a
  subscription is in an impossible state. Fix it before relying on the affected records. A **warning** means
  something needs a look but nothing is wrong by itself yet. For example, a change that should have applied an hour
  ago usually just means the billing run is not running.
- **Automatic repair.** Only one finding has one, where it is safe: a pending scheduled change on a subscription that
  has ended. It can never apply, no money depends on it, and canceling it is what the engine itself does when a
  subscription ends.

  ```bash
  billkeeper repair pending-change-on-ended-subscription           # dry run: lists what it would cancel
  billkeeper repair pending-change-on-ended-subscription --apply   # cancels them (cause subscription_ended, with events)
  ```

  Every other finding needs a person, because fixing it means deciding about money or about what really happened.
  The table says what to look at.

## What each finding means and what to do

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
| `pending-change-on-ended-subscription` | error | a canceled subscription still has pending scheduled changes | They can never apply: run billkeeper repair pending-change-on-ended-subscription (dry run), then again with --apply. **Safe repair:** `billkeeper repair pending-change-on-ended-subscription`. |
| `too-many-pending-changes` | warning | more pending scheduled changes than the limit | Review them with billkeeper changes <subscription> and withdraw the ones no longer wanted. |
| `scheduled-change-orphan` | error | a scheduled change belongs to a subscription that does not exist | Restore the subscription from a backup; if it was deliberately removed, delete the orphan rows by hand after keeping a copy. |
| `scheduled-change-same-instant` | error | two pending changes share one instant, so their order is undefined | Withdraw one (billkeeper unschedule) and schedule one change that does both; check why the unique index is missing. |
| `scheduled-change-overdue` | warning | a change could have applied more than an hour ago but has not | Check that the billing run is running (billkeeper run, or the server's loop) and look at its errors for this subscription. |
| `scheduled-change-renewal-moved` | error | a change tied to a renewal the schedule no longer has is still pending | Withdraw it (billkeeper unschedule) and schedule it again for the new renewal if it is still wanted; then report it as a bug. |
| `scheduled-change-after-end` | error | a change is marked applied for a date after the subscription ended | Compare with the events and invoices of that subscription; credit anything billed after the end. |
| `scheduled-change-events` | warning | a change's status differs from what its events said | Webhook consumers saw something else: tell them, or emit a correction; check for hand edits of the table. |
| `scheduled-change-not-applied` | error | a change marked applied does not show on the subscription | Compare the change with the subscription and its events; apply the missing part as an immediate change with prorationBehavior none, or credit the difference. |

## Notes on the scheduled-change checks

- **`scheduled-change-overdue`** counts only changes that could apply: a subscription that is active or in its
  trial, or a cancellation.
  - A change held while a subscription was paused, past due or unpaid counts from when the subscription was billed
    again (its last `subscription.reactivated` or `subscription.resumed` event), not from its date. A payment
    that reactivates a subscription is recorded after the run's apply step, so the next run applies the change.
  - There is one hour of grace.
- **`scheduled-change-not-applied`** looks at a subscription's **latest** applied change. It only checks the
  fields no later event changed (a later immediate plan change, for instance, is not a finding). The events the
  change wrote itself while being applied do not count as later.
- **`scheduled-change-events`** compares each change's status with its last event. The events are what webhook
  consumers saw. A difference means the table was edited by hand, or events were lost.
- **Invoice numbers** are read as `<prefix>-<year>-<sequence>`, whatever `BILLKEEPER_INVOICE_PREFIX` is. The prefix
  may contain dashes, digits, lower case and spaces, and may change during a year. The sequence is per year, so
  gaps are found across prefixes. Before 0.2 only prefixes made of capital letters were checked; numbers with any
  other prefix were reported as "unexpected" and never gap-checked.
