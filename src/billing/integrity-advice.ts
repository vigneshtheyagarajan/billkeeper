/**
 * What an operator should do about each finding of `billkeeper verify`. docs/integrity.md is the long form and a test
 * keeps the two in step: every check the checker can raise has advice here and a row there.
 */
export interface Advice {
  readonly severity: "error" | "warning";
  readonly meaning: string;
  readonly action: string;
  /** `billkeeper repair <check>` can fix it safely. */
  readonly repair?: true;
}

export const ADVICE: Readonly<Record<string, Advice>> = {
  "balance-ledger": { severity: "error", meaning: "a customer's balance differs from the sum of their ledger", action: "Stop manual balance edits; restore the balance from the ledger (the ledger is the record) after finding which write skipped it." },
  "ledger-running-total": { severity: "error", meaning: "a ledger entry's balance-after does not follow from the entries before it", action: "The ledger was edited or written out of order; restore it from a backup or a database copy taken before the damage." },
  "ledger-negative": { severity: "error", meaning: "the balance went below zero", action: "Find the debit that did it (its ref names the invoice or payment) and add a correcting credit with a reason." },
  "invoice-arithmetic": { severity: "error", meaning: "an invoice's totals do not add up", action: "Do not send or charge it. Void it if it is open and re-issue; if paid, issue a credit note for the difference." },
  "invoice-number-format": { severity: "warning", meaning: "an invoice number is not <prefix>-<year>-<sequence>", action: "Check whether it was typed by hand or imported; gap checking skips it." },
  "invoice-number-gap": { severity: "error", meaning: "an invoice number is missing or repeated in a year", action: "Find the missing number (deleted row, restored backup). Invoice numbers must be gap-free for tax purposes: ask your accountant before renumbering anything." },
  "open-without-balance": { severity: "error", meaning: "an open invoice owes nothing", action: "Mark it paid by hand (mark-paid with a reference explaining why) so it leaves the retry queue." },
  "tax-on-credit": { severity: "warning", meaning: "an invoice from 0.1.0 charged tax on a net credit", action: "Credit the customer the tax amount shown (POST /v1/customers/:id/balance with a reason) and keep the invoice as it is." },
  "paid-without-payments": { severity: "warning", meaning: "a paid invoice's payments do not cover what it says was paid", action: "Look for a manual payment that was not recorded; record it, or reopen the question with the customer." },
  "duplicate-payment": { severity: "error", meaning: "one gateway charge is recorded twice (the 0.1.0 replay bug)", action: "Run billkeeper replay-credits, review, then reverse with --reverse <payment id> --note <text>." },
  "refund-total": { severity: "error", meaning: "a payment's refunded total differs from its refunds", action: "Compare with the gateway's refunds for that charge and correct the payment record." },
  "over-refund": { severity: "error", meaning: "more was refunded than paid", action: "Check the gateway: if the money really went out, recover it or write it off; fix the records to match." },
  "period-order": { severity: "error", meaning: "a subscription's period ends before it starts", action: "Damaged row: restore the subscription from a backup; do not run billing for it until fixed." },
  "canceled-without-end": { severity: "error", meaning: "a canceled subscription has no end time", action: "Set endedAt from its subscription.canceled event." },
  "ended-but-live": { severity: "error", meaning: "a live subscription has an end time", action: "Check its events: if it was canceled, restore the status; otherwise clear endedAt." },
  "missing-plan": { severity: "error", meaning: "a subscription's plan does not exist", action: "Restore the plan (plans are never deleted by Billkeeper) from a backup or a catalog export." },
  "missing-customer": { severity: "error", meaning: "a subscription's customer does not exist", action: "Restore the customer from a backup; the subscription cannot be billed meanwhile." },
  "duplicate-period-invoice": { severity: "error", meaning: "a period was invoiced twice", action: "Void the second invoice if open; refund or credit it if paid." },
  "due-at": { severity: "error", meaning: "a subscription's due time does not match its state and scheduled changes", action: "Writing the subscription again recomputes it; if it recurs, report it as a bug with the subscription id." },
  "pending-change-on-ended-subscription": { severity: "error", meaning: "a canceled subscription still has pending scheduled changes", action: "They can never apply: run billkeeper repair pending-change-on-ended-subscription (dry run), then again with --apply.", repair: true },
  "too-many-pending-changes": { severity: "warning", meaning: "more pending scheduled changes than the limit", action: "Review them with billkeeper changes <subscription> and withdraw the ones no longer wanted." },
  "scheduled-change-orphan": { severity: "error", meaning: "a scheduled change belongs to a subscription that does not exist", action: "Restore the subscription from a backup; if it was deliberately removed, delete the orphan rows by hand after keeping a copy." },
  "scheduled-change-same-instant": { severity: "error", meaning: "two pending changes share one instant, so their order is undefined", action: "Withdraw one (billkeeper unschedule) and schedule one change that does both; check why the unique index is missing." },
  "scheduled-change-overdue": { severity: "warning", meaning: "a change could have applied more than an hour ago but has not", action: "Check that the billing run is running (billkeeper run, or the server's loop) and look at its errors for this subscription." },
  "scheduled-change-renewal-moved": { severity: "error", meaning: "a change tied to a renewal the schedule no longer has is still pending", action: "Withdraw it (billkeeper unschedule) and schedule it again for the new renewal if it is still wanted; then report it as a bug." },
  "scheduled-change-after-end": { severity: "error", meaning: "a change is marked applied for a date after the subscription ended", action: "Compare with the events and invoices of that subscription; credit anything billed after the end." },
  "scheduled-change-events": { severity: "warning", meaning: "a change's status differs from what its events said", action: "Webhook consumers saw something else: tell them, or emit a correction; check for hand edits of the table." },
  "scheduled-change-not-applied": { severity: "error", meaning: "a change marked applied does not show on the subscription", action: "Compare the change with the subscription and its events; apply the missing part as an immediate change with prorationBehavior none, or credit the difference." },
};
