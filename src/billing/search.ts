import type { Customer } from "../core/customer.js";
import type { Invoice } from "../core/invoice.js";
import { ValidationError } from "../util/errors.js";
import type { Ctx } from "./context.js";

export interface InvoiceFilter {
  readonly status?: string;
  readonly customerId?: string;
  readonly from?: number;
  readonly to?: number;
  readonly minTotal?: number;
  readonly maxTotal?: number;
  readonly overdueAt?: number;
}

/** Every filter is optional and they combine with AND. Results come back newest first, at most `limit`. */
export function searchInvoices(ctx: Ctx, f: InvoiceFilter, limit = 100): Invoice[] {
  if (limit < 1 || limit > 1000) throw new ValidationError("limit must be from 1 to 1000");
  if (f.from !== undefined && f.to !== undefined && f.from >= f.to) throw new ValidationError("from must be before to");
  const found: Invoice[] = [];
  let after: string | null = null;
  for (;;) {
    const page: { items: Invoice[]; next: string | null } = f.customerId ? { items: ctx.store.listInvoicesForCustomer(f.customerId), next: null } : ctx.store.listInvoices(f.status ?? null, 500, after);
    for (const i of page.items) {
      if (f.status && i.status !== f.status) continue;
      if (f.from !== undefined && i.createdAt < f.from) continue;
      if (f.to !== undefined && i.createdAt >= f.to) continue;
      if (f.minTotal !== undefined && i.total < f.minTotal) continue;
      if (f.maxTotal !== undefined && i.total > f.maxTotal) continue;
      if (f.overdueAt !== undefined && !(i.status === "open" && i.dueAt !== null && i.dueAt < f.overdueAt)) continue;
      found.push(i);
    }
    if (page.next === null) break;
    after = page.next;
  }
  return found.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).slice(0, limit);
}

/** Case-insensitive match on name or email; an exact tax id also matches. */
export function searchCustomers(ctx: Ctx, text: string, limit = 50): Customer[] {
  const q = text.trim().toLowerCase();
  if (q.length < 2) throw new ValidationError("search text must be at least 2 characters");
  const found: Customer[] = [];
  let after: string | null = null;
  for (;;) {
    const page = ctx.store.listCustomers(500, after);
    for (const c of page.items) {
      if (c.email.includes(q) || c.name.toLowerCase().includes(q) || (c.taxId !== null && c.taxId.toLowerCase() === q)) found.push(c);
      if (found.length >= limit) return found;
    }
    if (page.next === null) return found;
    after = page.next;
  }
}
