/**
 * Slice 8, item 4: every list route, its `limit` and its cursor.
 *
 *   paged (limit and cursor):  /v1/customers, /v1/subscriptions, /v1/invoices (limit 1-200, default 50, cursor
 *                              `after` = the last id seen, answer {items, next}); /v1/events (limit 1-500, default 100,
 *                              `after` = the last seq seen, answer {items, next})
 *   limit only:                /v1/webhooks/:id/deliveries (1-200), /v1/search/customers (1-200),
 *                              /v1/search/invoices (1-1000)
 *   neither (everything):      plans, coupons, tax rates, currencies, and the lists under one customer, subscription
 *                              or invoice (D49)
 * Limits are tried at 0, 1, the maximum, one over, negative, text, a decimal and empty. Cursors are tried empty,
 * unknown, as text, negative and decimal. Then pages are walked while rows are added between them.
 */
import { describe, expect, it } from "vitest";
import { errorOf, useBilling, webhookFixture } from "../helpers/index.js";
import { startApi } from "./http.s8.js";

const PAGED: Array<{ path: string; max: number; fallback: number }> = [
  { path: "/v1/customers", max: 200, fallback: 50 },
  { path: "/v1/subscriptions", max: 200, fallback: 50 },
  { path: "/v1/invoices", max: 200, fallback: 50 },
  { path: "/v1/events", max: 500, fallback: 100 },
  { path: "/v1/webhooks/whk_lists000000000/deliveries", max: 200, fallback: 50 },
  { path: "/v1/search/customers?q=customer", max: 200, fallback: 50 },
  { path: "/v1/search/invoices", max: 1000, fallback: 100 },
];

/** A world with more rows than any fallback limit: 120 customers and subscriptions, and so over 100 events. */
async function crowded() {
  const t = useBilling();
  t.store.putWebhook(webhookFixture({ id: "whk_lists000000000", url: "https://hooks.example.test/x", events: ["customer.created"] }));
  const plan = t.plan();
  for (let i = 0; i < 120; i++) await t.subscribe({ plan });
  return { t, api: await startApi(t) };
}

const q = (path: string, extra: string) => `${path}${path.includes("?") ? "&" : "?"}${extra}`;

describe("limit", () => {
  it("accepts 1 and the maximum, and uses the documented default when left out", async () => {
    const { t, api } = await crowded();
    for (const { path, max, fallback } of PAGED) {
      const one = await api.req("GET", q(path, "limit=1"));
      expect([one.status, one.body.items.length], path).toEqual([200, 1]);
      const most = await api.req("GET", q(path, `limit=${max}`));
      expect(most.status, path).toBe(200);
      const total = path.startsWith("/v1/events") ? t.store.lastEventSeq() : 120; // 120 of everything else
      expect(most.body.items.length, path).toBe(Math.min(max, total));
      const none = await api.req("GET", path);
      expect(none.body.items.length, path).toBe(fallback);
    }
  });

  it("refuses 0, one over the maximum, negative, text, a decimal and an empty value, naming the range", async () => {
    const { api } = await crowded();
    for (const { path, max } of PAGED) {
      for (const bad of ["0", String(max + 1), "-1", "abc", "2.5", ""]) {
        const r = await api.req("GET", q(path, `limit=${bad}`));
        expect(r.status, `${path} limit=${bad}`).toBe(400);
        expect(errorOf(r.body)).toEqual({ code: "validation_failed", message: `limit must be a whole number from 1 to ${max}` });
      }
    }
  });

  it("D48: reads the limit with Number(), so 1e2, 0x10, +3 and ' 5' are accepted", async () => {
    const { api } = await crowded();
    const sizes: number[] = [];
    for (const v of ["1e2", "0x10", "+3", " 5"]) sizes.push((await api.req("GET", `/v1/customers?limit=${encodeURIComponent(v)}`)).body.items.length);
    expect(sizes).toEqual([100, 16, 3, 5]);
  });

  it("D49: the unpaged lists ignore limit, even an invalid one, and return everything", async () => {
    const { t, api } = await crowded();
    const c = t.store.listCustomers(1, null).items[0]!;
    const sub = t.store.listSubscriptions(null, 1, null).items[0]!;
    const inv = t.store.listInvoicesForSubscription(sub.id)[0]!;
    for (const path of ["/v1/plans", "/v1/coupons", "/v1/tax-rates", "/v1/currencies", `/v1/customers/${c.id}/subscriptions`, `/v1/customers/${c.id}/invoices`, `/v1/customers/${c.id}/credit-notes`, `/v1/subscriptions/${sub.id}/invoices`, `/v1/invoices/${inv.id}/payments`]) {
      const all = await api.req("GET", path);
      for (const v of ["0", "abc", "-1"]) {
        const r = await api.req("GET", `${path}?limit=${v}`);
        expect(r.status, `${path} limit=${v}`).toBe(200);
        expect(r.body.items).toEqual(all.body.items);
      }
    }
    expect((await api.req("GET", "/v1/currencies?limit=1")).body.items).toHaveLength(37);
  });
});

describe("the cursor of customers, subscriptions and invoices (`after` = last id)", () => {
  const LISTS = ["/v1/customers", "/v1/subscriptions", "/v1/invoices"];

  it("walks every row once, in id order, with next = the last id until the end, then null", async () => {
    const { api } = await crowded();
    for (const path of LISTS) {
      const seen: string[] = [];
      let after: string | null = null;
      let pages = 0;
      for (;;) {
        const r = await api.req("GET", `${path}?limit=50${after === null ? "" : `&after=${after}`}`);
        pages += 1;
        seen.push(...r.body.items.map((x: { id: string }) => x.id));
        if (r.body.next === null) break;
        expect(r.body.next).toBe(r.body.items.at(-1).id);
        after = r.body.next;
      }
      expect(pages, path).toBe(3);
      expect(seen).toHaveLength(120);
      expect(seen).toEqual([...seen].sort());
    }
  });

  it("gives next = null when the last page is exactly full", async () => {
    const { api } = await crowded();
    const r = await api.req("GET", "/v1/customers?limit=120");
    expect([r.body.items.length, r.body.next]).toEqual([120, null]);
    const r2 = await api.req("GET", "/v1/customers?limit=119");
    expect(r2.body.next).toBe(r2.body.items.at(-1).id);
  });

  it("D50: any text is a position, not an error: empty starts at the beginning, an unknown id or word continues after it", async () => {
    const { api } = await crowded();
    for (const path of LISTS) {
      const all: string[] = (await api.req("GET", `${path}?limit=200`)).body.items.map((x: { id: string }) => x.id);
      const after = async (v: string) => (await api.req("GET", `${path}?limit=200&after=${encodeURIComponent(v)}`)).body.items.map((x: { id: string }) => x.id);
      expect(await after("")).toEqual(all);
      expect(await after("-1")).toEqual(all); // "-" sorts before every id
      expect(await after("2.5")).toEqual(all);
      expect(await after("zzz")).toEqual([]);
      const middle = all[60] as string;
      expect(await after(`${middle}0`)).toEqual(all.slice(61)); // an id that does not exist, just after a real one
    }
  });

  it("keeps the order stable while rows are added between pages: every earlier row once, new rows only if after the cursor", async () => {
    const { t, api } = await crowded();
    const original = new Set(t.store.listCustomers(500, null).items.map((c) => c.id));
    const seen: string[] = [];
    const added: Array<{ id: string; cursor: string }> = [];
    let after: string | null = null;
    for (;;) {
      const r = await api.req("GET", `/v1/customers?limit=25${after === null ? "" : `&after=${after}`}`);
      seen.push(...r.body.items.map((x: { id: string }) => x.id));
      if (r.body.next === null) break;
      after = r.body.next as string;
      for (let i = 0; i < 5; i++) added.push({ id: t.customer().id, cursor: after });
    }
    expect(seen).toEqual([...seen].sort());
    expect(new Set(seen).size).toBe(seen.length);
    for (const id of original) expect(seen.filter((x) => x === id)).toHaveLength(1);
    for (const a of added) expect(seen.includes(a.id), `${a.id} added after ${a.cursor}`).toBe(a.id > a.cursor);
  });

  it("keeps a status-filtered walk free of repeats while rows change status between pages", async () => {
    const t = useBilling();
    const plan = t.plan();
    const open: string[] = [];
    for (let i = 0; i < 30; i++) {
      const c = t.customer();
      t.gateway.decline(c.id, "insufficient_funds");
      open.push((await t.subscribe({ customer: c, plan })).invoice!.id);
    }
    const api = await startApi(t);
    const seen: string[] = [];
    let after: string | null = null;
    for (;;) {
      const r = await api.req("GET", `/v1/invoices?status=open&limit=7${after === null ? "" : `&after=${after}`}`);
      seen.push(...r.body.items.map((x: { id: string }) => x.id));
      if (r.body.next === null) break;
      after = r.body.next as string;
      // Between pages, the smallest not-yet-seen open invoice is voided: it must simply drop out.
      const pending = open.filter((id) => id > (after as string) && t.store.requireInvoice(id).status === "open").sort();
      if (pending[0]) t.billing.voidInvoice(pending[0]);
    }
    expect(new Set(seen).size).toBe(seen.length);
    // Exactly the invoices that were still open when the walk reached them: the voided ones dropped out.
    expect(seen).toEqual(open.filter((id) => t.store.requireInvoice(id).status === "open").sort());
    expect(t.store.listInvoices("void", 100, null).items.length).toBeGreaterThan(0);
  });
});

describe("the cursor of events (`after` = the last seq)", () => {
  it("accepts empty (the start), 0 and any seq; beyond the last is an empty page with next = null", async () => {
    const { t, api } = await crowded();
    const last = t.store.lastEventSeq();
    const page = async (v: string) => (await api.req("GET", `/v1/events?limit=500&after=${v}`)).body;
    expect((await page("")).items[0].seq).toBe(1);
    expect((await page("0")).items[0].seq).toBe(1);
    expect((await page(String(last - 2))).items.map((e: { seq: number }) => e.seq)).toEqual([last - 1, last]);
    expect(await page(String(last))).toEqual({ items: [], next: null });
    expect(await page("999999999")).toEqual({ items: [], next: null });
  });

  it("D50: next is the last seq of every non-empty page, also the final one; only an empty page says null", async () => {
    const { t, api } = await crowded();
    const last = t.store.lastEventSeq();
    const r = await api.req("GET", `/v1/events?limit=500&after=${last - 10}`);
    expect(r.body.items).toHaveLength(10);
    expect(r.body.next).toBe(last); // a client cannot tell from `next` that this was the end
    expect((await api.req("GET", `/v1/events?after=${last}`)).body.next).toBeNull();
  });

  it("appends events added between pages at the end, in seq order, without repeats", async () => {
    const { t, api } = await crowded();
    const seen: number[] = [];
    let after = 0;
    for (let round = 0; round < 100; round++) {
      const r = await api.req("GET", `/v1/events?limit=100&after=${after}`);
      seen.push(...r.body.items.map((e: { seq: number }) => e.seq));
      if (r.body.next === null) break;
      after = r.body.next;
      if (round < 5) t.customer(); // one more event while the client is between pages
    }
    expect(seen).toEqual(Array.from({ length: t.store.lastEventSeq() }, (_, i) => i + 1));
  });

  it("BUG-50 fixed: a bad cursor is refused with a message about `after`", async () => {
    const { api } = await crowded();
    const messages: string[] = [];
    for (const v of ["abc", "-1", "2.5"]) {
      const r = await api.req("GET", `/v1/events?after=${v}`);
      expect(r.status).toBe(400);
      messages.push(errorOf(r.body).message as string);
    }
    expect(messages).toEqual(["after must be an integer", "after must be between 0 and 9007199254740991", "after must be an integer"]);
  });

  it("BUG-50: a bad events cursor is refused with a message about `after`", async () => {
    const { api } = await crowded();
    for (const v of ["abc", "-1", "2.5"]) expect(errorOf((await api.req("GET", `/v1/events?after=${v}`)).body).message).toMatch(/^after /);
  });
});

describe("limit-only lists", () => {
  it("deliveries come newest first and search results as documented, with no cursor: a second page cannot be asked for", async () => {
    const { api } = await crowded();
    const d = await api.req("GET", "/v1/webhooks/whk_lists000000000/deliveries?limit=200");
    expect(d.body.items).toHaveLength(120);
    expect(d.body.next).toBeUndefined();
    const times = d.body.items.map((x: { createdAt: number }) => x.createdAt);
    expect(times).toEqual([...times].sort((a: number, b: number) => b - a));
    const after = await api.req("GET", `/v1/webhooks/whk_lists000000000/deliveries?limit=5&after=${d.body.items[4].id}`);
    expect(after.body.items.map((x: { id: string }) => x.id)).toEqual(d.body.items.slice(0, 5).map((x: { id: string }) => x.id));
  });

  it("BUG-56 fixed: deliveries of an endpoint that does not exist are a 404 not_found naming the webhook", async () => {
    const { api } = await crowded();
    const r = await api.req("GET", "/v1/webhooks/whk_nobody_here_00/deliveries");
    expect([r.status, errorOf(r.body).code]).toEqual([404, "not_found"]);
    expect(errorOf(r.body).message).toMatch(/webhook/);
  });

  it("BUG-56: deliveries of an endpoint that does not exist are a 404", async () => {
    const { api } = await crowded();
    expect((await api.req("GET", "/v1/webhooks/whk_nobody_here_00/deliveries")).status).toBe(404);
  });
});

