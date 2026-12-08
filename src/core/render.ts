import type { Customer } from "./customer.js";
import type { Invoice } from "./invoice.js";
import { formatAmount } from "./money.js";
import { shortDate } from "./proration.js";
import { ppmToPercent } from "./money.js";

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

function padLeft(s: string, n: number): string {
  return s.length >= n ? s : " ".repeat(n - s.length) + s;
}

/** A plain-text invoice, suitable for email bodies and the CLI. */
export function renderInvoiceText(inv: Invoice, customer: Customer | null, seller = "Billkeeper"): string {
  const c = inv.currency;
  const out: string[] = [];
  out.push(`${seller}`);
  out.push(`Invoice ${inv.number ?? "(draft)"}    status: ${inv.status}`);
  out.push(`Date: ${shortDate(inv.createdAt)}${inv.dueAt !== null ? `    Due: ${shortDate(inv.dueAt)}` : ""}`);
  if (customer) {
    out.push(`Bill to: ${customer.name} <${customer.email}>${customer.taxId ? `   Tax id: ${customer.taxId}` : ""}`);
  }
  if (inv.periodStart !== null && inv.periodEnd !== null) out.push(`Period: ${shortDate(inv.periodStart)} to ${shortDate(inv.periodEnd)}`);
  out.push("");
  const width = Math.max(30, ...inv.lines.map((l) => l.description.length));
  out.push(`${pad("Description", width)}  ${padLeft("Qty", 6)}  ${padLeft(`Amount (${c})`, 14)}`);
  out.push("-".repeat(width + 24));
  for (const l of inv.lines) {
    out.push(`${pad(l.description, width)}  ${padLeft(String(l.quantity), 6)}  ${padLeft(formatAmount(l.amount, c), 14)}`);
    if (l.discountAmount !== 0) out.push(`${pad("  discount", width)}  ${padLeft("", 6)}  ${padLeft(formatAmount(-l.discountAmount, c), 14)}`);
  }
  out.push("-".repeat(width + 24));
  const row = (label: string, amount: number): void => {
    out.push(`${pad(label, width + 8)}  ${padLeft(formatAmount(amount, c), 14)}`);
  };
  row("Subtotal", inv.subtotal);
  if (inv.discountTotal !== 0) row("Discount", -inv.discountTotal);
  for (const t of inv.taxBreakdown) {
    row(`${t.name} ${ppmToPercent(t.percentPpm)}%${t.inclusive ? " (included)" : ""}`, t.taxAmount);
  }
  if (inv.reverseCharge) out.push("Reverse charge: the customer accounts for the tax.");
  row("Total", inv.total);
  if (inv.creditApplied > 0) row("Credit applied", -inv.creditApplied);
  if (inv.balanceCredited > 0) row("Credited to your balance", inv.balanceCredited);
  row("Amount due", inv.amountDue - inv.amountPaid);
  return out.join("\n");
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** A small self-contained HTML invoice. Every dynamic value is escaped. */
export function renderInvoiceHtml(inv: Invoice, customer: Customer | null, seller = "Billkeeper"): string {
  const c = inv.currency;
  const rows = inv.lines
    .map((l) => `<tr><td>${esc(l.description)}</td><td class="n">${l.quantity}</td><td class="n">${esc(formatAmount(l.amount, c))}</td></tr>`)
    .join("\n");
  const totals: string[] = [`<tr><td colspan="2">Subtotal</td><td class="n">${esc(formatAmount(inv.subtotal, c))}</td></tr>`];
  if (inv.discountTotal !== 0) totals.push(`<tr><td colspan="2">Discount</td><td class="n">${esc(formatAmount(-inv.discountTotal, c))}</td></tr>`);
  for (const t of inv.taxBreakdown) {
    totals.push(`<tr><td colspan="2">${esc(t.name)} ${esc(ppmToPercent(t.percentPpm))}%${t.inclusive ? " (included)" : ""}</td><td class="n">${esc(formatAmount(t.taxAmount, c))}</td></tr>`);
  }
  // The same lines as the text invoice (BUG-10): the reverse-charge statement, and credit given to the balance.
  if (inv.reverseCharge) totals.push(`<tr><td colspan="3">Reverse charge: the customer accounts for the tax.</td></tr>`);
  totals.push(`<tr class="total"><td colspan="2">Total</td><td class="n">${esc(formatAmount(inv.total, c))}</td></tr>`);
  if (inv.creditApplied > 0) totals.push(`<tr><td colspan="2">Credit applied</td><td class="n">${esc(formatAmount(-inv.creditApplied, c))}</td></tr>`);
  if (inv.balanceCredited > 0) totals.push(`<tr><td colspan="2">Credited to your balance</td><td class="n">${esc(formatAmount(inv.balanceCredited, c))}</td></tr>`);
  totals.push(`<tr class="total"><td colspan="2">Amount due</td><td class="n">${esc(formatAmount(inv.amountDue - inv.amountPaid, c))}</td></tr>`);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Invoice ${esc(inv.number ?? "draft")}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:720px;margin:2rem auto;padding:0 1rem}table{width:100%;border-collapse:collapse}td,th{padding:.4rem .5rem;border-bottom:1px solid #ddd;text-align:left}.n{text-align:right}.total td{font-weight:600}</style></head>
<body>
<h1>${esc(seller)}</h1>
<p>Invoice <strong>${esc(inv.number ?? "(draft)")}</strong> &middot; ${esc(inv.status)}<br>Date: ${esc(shortDate(inv.createdAt))}${inv.dueAt !== null ? ` &middot; Due: ${esc(shortDate(inv.dueAt))}` : ""}</p>
${customer ? `<p>Bill to: ${esc(customer.name)} &lt;${esc(customer.email)}&gt;${customer.taxId ? `<br>Tax id: ${esc(customer.taxId)}` : ""}</p>` : ""}
<table><thead><tr><th>Description</th><th class="n">Qty</th><th class="n">Amount (${esc(c)})</th></tr></thead>
<tbody>
${rows}
${totals.join("\n")}
</tbody></table>
</body></html>`;
}

/** One CSV row per invoice line, for accountants. Fields are quoted and quote-escaped; formulas are neutralised. */
export function invoicesToCsv(invoices: readonly Invoice[]): string {
  const header = ["invoice", "status", "customer", "currency", "line", "kind", "quantity", "amount", "discount", "tax", "period_start", "period_end"];
  const cell = (v: string | number): string => {
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s) && typeof v === "string") s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  // Amounts are plain numbers such as -12.34: no formula guard, so a spreadsheet reads them as numbers (BUG-5).
  const amount = (minor: number, currency: string): string => `"${formatAmount(minor, currency)}"`;
  const rows: string[] = [header.join(",")];
  for (const inv of invoices) {
    for (const l of inv.lines) {
      rows.push([
        cell(inv.number ?? inv.id), cell(inv.status), cell(inv.customerId), cell(inv.currency), cell(l.description), cell(l.kind), cell(l.quantity),
        amount(l.amount, inv.currency), amount(l.discountAmount, inv.currency), amount(l.taxAmount, inv.currency),
        cell(l.periodStart === null ? "" : new Date(l.periodStart).toISOString()), cell(l.periodEnd === null ? "" : new Date(l.periodEnd).toISOString()),
      ].join(","));
    }
  }
  return rows.join("\n") + "\n";
}
