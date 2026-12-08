import { afterEach, describe, expect, it } from "vitest";
import { at } from "../fixtures.js";
import { type TestServer, seed, startServer } from "./server.js";

let t: TestServer;
afterEach(async () => {
  await t?.close();
});

const path = (sub: string, rest = "") => `/v1/subscriptions/${sub}/scheduled-changes${rest}`;

/** The documented error shape, checked on every error these tests see. */
function expectError(r: { status: number; body: any }, status: number, code: string, message?: RegExp | string) {
  expect(r.status).toBe(status);
  expect(Object.keys(r.body)).toEqual(["error"]);
  expect(r.body.error.code).toBe(code);
  expect(typeof r.body.error.message).toBe("string");
  if (message !== undefined) expect(r.body.error.message).toMatch(message);
}

describe("the scheduled-change routes", () => {
  it("schedule, list, read and cancel, with the documented bodies", async () => {
    t = await startServer();
    const { pro, subscription } = await seed(t);
    const made = await t.call("POST", path(subscription.id), { atPeriodEnd: true, planId: pro.id, quantity: 3 });
    expect(made.status).toBe(201);
    expect(made.body).toEqual({
      id: expect.stringMatching(/^sch_[0-9a-z]{16}$/),
      subscriptionId: subscription.id,
      effectiveAt: at(2025, 2, 28),
      action: { type: "update", planId: pro.id, quantity: 3, coupon: null, prorationBehavior: "create_prorations" },
      alignedToRenewal: true,
      status: "pending",
      note: null,
      createdAt: at(2025, 1, 31),
      settledAt: null,
      kinds: ["plan", "quantity"],
      landsOnRenewal: true,
    });
    const id = made.body.id;
    expect((await t.call("GET", path(subscription.id))).body).toEqual({ items: [made.body], next: null });
    expect((await t.call("GET", path(subscription.id, `/${id}`))).body).toEqual(made.body);
    const canceled = await t.call("POST", path(subscription.id, `/${id}/cancel`));
    expect(canceled.status).toBe(200);
    expect(canceled.body).toMatchObject({ id, status: "canceled", note: "canceled by request", settledAt: at(2025, 1, 31), landsOnRenewal: null });
    expectError(await t.call("POST", path(subscription.id, `/${id}/cancel`)), 409, "invalid_state", /already canceled/);
    expectError(await t.call("GET", path(subscription.id, "/sch_0000000000000000")), 404, "not_found");
    expectError(await t.call("GET", path("sub_missing")), 404, "not_found");
    expectError(await t.call("POST", path(subscription.id, `/${id}/cancel`), { why: "no" }), 400, "validation_failed", /no body/);
  });

  it("needs the API key, like every other route", async () => {
    t = await startServer();
    const { subscription } = await seed(t);
    expectError(await t.call("GET", path(subscription.id), undefined, { authorization: "" }), 401, "unauthorized");
    expectError(await t.call("POST", path(subscription.id), { atPeriodEnd: true, quantity: 3 }, { authorization: "Bearer wrong-wrong-wrong-wrong" }), 401, "unauthorized");
    expect((await t.call("GET", path(subscription.id))).body.items).toEqual([]); // nothing was scheduled
  });

  it("replays a repeated Idempotency-Key and refuses the key for a different request", async () => {
    t = await startServer();
    const { subscription } = await seed(t);
    const headers = { "idempotency-key": "schedule-3-seats-1" };
    const first = await t.call("POST", path(subscription.id), { atPeriodEnd: true, quantity: 3 }, headers);
    const again = await t.call("POST", path(subscription.id), { atPeriodEnd: true, quantity: 3 }, headers);
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers.get("idempotent-replay")).toBe("true");
    expect(again.body).toEqual(first.body);
    expectError(await t.call("POST", path(subscription.id), { atPeriodEnd: true, quantity: 4 }, headers), 409, "conflict", /different request/);
    expect((await t.call("GET", path(subscription.id))).body.items).toHaveLength(1);
  });

  it("shows a pending change in the upcoming-invoice preview", async () => {
    t = await startServer();
    const { pro, subscription } = await seed(t);
    const before = (await t.call("GET", `/v1/subscriptions/${subscription.id}/upcoming-invoice`)).body;
    expect(before.lines.map((l: any) => [l.description, l.amount])).toEqual([["Seats seed@example.com x 2 (28 Feb 2025 to 31 Mar 2025)", 2000]]);
    await t.call("POST", path(subscription.id), { atPeriodEnd: true, planId: pro.id, quantity: 3 });
    const after = (await t.call("GET", `/v1/subscriptions/${subscription.id}/upcoming-invoice`)).body;
    expect(after.lines.map((l: any) => [l.description, l.amount])).toEqual([["Pro seed@example.com x 3 (28 Feb 2025 to 31 Mar 2025)", 4500]]);
    t.clock.set(at(2025, 2, 28));
    await t.call("POST", "/v1/run");
    const real = (await t.call("GET", `/v1/subscriptions/${subscription.id}/invoices`)).body.items.at(-1);
    expect(real.lines.map((l: any) => [l.description, l.amount])).toEqual(after.lines.map((l: any) => [l.description, l.amount]));
    expect(real.total).toBe(after.total);
  });
});

describe("listing: filters, order and a stable cursor", () => {
  async function fixture() {
    t = await startServer();
    const s = await seed(t);
    const dates = [5, 9, 12, 14, 18, 20, 22, 25].map((d) => at(2025, 2, d));
    const made: any[] = [];
    for (const [i, d] of dates.entries()) {
      const body = i % 4 === 0 ? { effectiveAt: d, planId: s.pro.id } : i % 4 === 1 ? { effectiveAt: d, quantity: 2 + i } : i % 4 === 2 ? { effectiveAt: d, planId: s.seats.id, quantity: 5 } : { effectiveAt: d, prorationBehavior: "none", quantity: 7 };
      made.push((await t.call("POST", path(s.subscription.id), body)).body);
    }
    await t.call("POST", path(s.subscription.id, `/${made[1].id}/cancel`));
    await t.call("POST", path(s.subscription.id, `/${made[6].id}/cancel`));
    t.clock.set(at(2025, 2, 10));
    await t.call("POST", "/v1/run"); // applies 5 Feb and 9 Feb (canceled, so nothing)
    return { ...s, made };
  }

  it("orders by effective date and pages with a cursor that survives new rows", async () => {
    const { subscription, made } = await fixture();
    const all = (await t.call("GET", path(subscription.id))).body.items.map((c: any) => c.id);
    expect(all).toEqual(made.map((c) => c.id));
    const p1 = (await t.call("GET", path(subscription.id, "?limit=3"))).body;
    expect(p1.items.map((c: any) => c.id)).toEqual(all.slice(0, 3));
    expect(p1.next).toMatch(/^[A-Za-z0-9_-]+$/);
    // Added between two pages: one before the cursor (not repeated, not returned), one after it (returned).
    const early = (await t.call("POST", path(subscription.id), { effectiveAt: at(2025, 2, 11), quantity: 9 })).body;
    const late = (await t.call("POST", path(subscription.id), { effectiveAt: at(2025, 2, 27), quantity: 10 })).body;
    const rest: string[] = [];
    let next = p1.next;
    while (next) {
      const p = (await t.call("GET", path(subscription.id, `?limit=3&after=${next}`))).body;
      rest.push(...p.items.map((c: any) => c.id));
      next = p.next;
    }
    expect(rest).toEqual([...all.slice(3), late.id]);
    expect(rest).not.toContain(early.id);
    expect(new Set([...p1.items.map((c: any) => c.id), ...rest]).size).toBe(p1.items.length + rest.length); // no duplicates
  });

  it("filters by status, kind and effective date, in SQL before the page limit", async () => {
    const { subscription, made } = await fixture();
    const ids = async (q: string) => (await t.call("GET", path(subscription.id, q))).body.items.map((c: any) => c.id);
    expect(await ids("?status=canceled")).toEqual([made[1].id, made[6].id]);
    expect(await ids("?status=applied")).toEqual([made[0].id]);
    expect(await ids("?status=applied,canceled")).toEqual([made[0].id, made[1].id, made[6].id]);
    expect(await ids("?status=pending&limit=2")).toEqual([made[2].id, made[3].id]);
    expect(await ids("?kind=plan")).toEqual([made[0].id, made[2].id, made[4].id, made[6].id]);
    expect(await ids("?kind=quantity&status=pending")).toEqual([made[2].id, made[3].id, made[5].id, made[7].id]);
    expect(await ids(`?from=${at(2025, 2, 12)}&to=2025-02-20T09:00:00Z`)).toEqual([made[2].id, made[3].id, made[4].id]);
    expect(await ids("?kind=cancel")).toEqual([]);
  });

  it("refuses a filter or cursor it cannot read", async () => {
    const { subscription } = await fixture();
    const bad = async (q: string, message: RegExp) => expectError(await t.call("GET", path(subscription.id, q)), 400, "validation_failed", message);
    await bad("?status=done", /status must be one or more of pending, applied, skipped, canceled/);
    await bad("?kind=price", /kind must be/);
    await bad("?from=2025-02-20T00:00:00Z&to=2025-02-10T00:00:00Z", /from must be before to/);
    await bad("?from=2025-02-30T00:00:00Z", /not a real date/);
    await bad("?limit=0", /limit/);
    await bad("?limit=201", /limit/);
    await bad("?limit=5abc", /limit/);
    await bad("?after=not-a-cursor", /not a cursor/);
    await bad(`?after=${Buffer.from("1.sub_0000000000000000").toString("base64url")}`, /not a cursor/);
    await bad("?sort=desc", /unknown query parameter: sort/);
    await bad("?status=pending&status=applied", /status is given more than once/);
  });
});

describe("input checks on every field", () => {
  const cases: Array<[string, unknown, number, string, RegExp]> = [
    ["no body", undefined, 400, "validation_failed", /body must be a JSON object/],
    ["an array", [], 400, "validation_failed", /body must be a JSON object/],
    ["null", null, 400, "validation_failed", /body must be a JSON object/],
    ["no date", { quantity: 3 }, 400, "validation_failed", /give effectiveAt or atPeriodEnd/],
    ["nothing to change", { atPeriodEnd: true }, 400, "validation_failed", /give planId, quantity, couponCode, removeCoupon or cancel/],
    ["both dates", { atPeriodEnd: true, effectiveAt: "2025-02-20T09:00:00Z", quantity: 3 }, 400, "validation_failed", /not both/],
    ["quantity as text", { atPeriodEnd: true, quantity: "3" }, 400, "validation_failed", /quantity must be an integer/],
    ["quantity fractional", { atPeriodEnd: true, quantity: 2.5 }, 400, "validation_failed", /quantity must be an integer/],
    ["quantity zero", { atPeriodEnd: true, quantity: 0 }, 400, "validation_failed", /quantity must be between 1 and 1000000/],
    ["quantity negative", { atPeriodEnd: true, quantity: -2 }, 400, "validation_failed", /quantity must be between 1 and 1000000/],
    ["quantity huge", { atPeriodEnd: true, quantity: 1e12 }, 400, "validation_failed", /quantity must be between 1 and 1000000/],
    ["planId as a number", { atPeriodEnd: true, planId: 5 }, 400, "validation_failed", /planId must be a string/],
    ["atPeriodEnd as text", { atPeriodEnd: "yes", quantity: 3 }, 400, "validation_failed", /atPeriodEnd must be true or false/],
    ["effectiveAt as an object", { effectiveAt: {}, quantity: 3 }, 400, "validation_failed", /effectiveAt must be a time/],
    ["effectiveAt beyond safe integers", { effectiveAt: 1e20, quantity: 3 }, 400, "validation_failed", /non-negative integer/],
    ["effectiveAt ten years ahead", { effectiveAt: "2035-01-01T00:00:00Z", quantity: 3 }, 400, "validation_failed", /at most five years ahead/],
    ["a date that does not exist", { effectiveAt: "2025-02-30T09:00:00Z", quantity: 3 }, 400, "validation_failed", /not a real date/],
    ["29 February in a common year", { effectiveAt: "2025-02-29T09:00:00Z", quantity: 3 }, 400, "validation_failed", /not a real date/],
    ["no zone", { effectiveAt: "2025-02-20T09:00:00", quantity: 3 }, 400, "validation_failed", /with a zone/],
    ["in the past", { effectiveAt: "2025-01-30T09:00:00Z", quantity: 3 }, 400, "validation_failed", /must be in the future/],
    ["now", { effectiveAt: at(2025, 1, 31), quantity: 3 }, 400, "validation_failed", /must be in the future/],
    ["an unknown field", { atPeriodEnd: true, quantity: 3, couponcode: "SAVE" }, 400, "validation_failed", /couponcode is not a field of the request body/],
    ["an unknown plan", { atPeriodEnd: true, planId: "plan_doesnotexist0000" }, 404, "not_found", /plan plan_doesnotexist0000 does not exist/],
    ["an unknown coupon", { atPeriodEnd: true, couponCode: "NOPE-NOPE" }, 404, "not_found", /coupon NOPE-NOPE does not exist/],
    ["a bad coupon code", { atPeriodEnd: true, couponCode: "!" }, 400, "validation_failed", /coupon code/],
    ["a long reason", { atPeriodEnd: true, cancel: true, reason: "x".repeat(201) }, 400, "validation_failed", /reason must be at most 200/],
    ["a long planId", { atPeriodEnd: true, planId: "p".repeat(61) }, 400, "validation_failed", /planId must be at most 60/],
    ["cancel with a plan", { atPeriodEnd: true, cancel: true, quantity: 3 }, 400, "validation_failed", /cannot also change/],
    ["an unknown proration behavior", { atPeriodEnd: true, quantity: 3, prorationBehavior: "sometimes" }, 400, "validation_failed", /prorationBehavior must be one of/],
  ];

  it.each(cases)("%s", async (_name, body, status, code, message) => {
    t = await startServer();
    const { subscription } = await seed(t);
    const r = await t.call("POST", path(subscription.id), body, body === undefined ? { "content-type": "application/json" } : {});
    expectError(r, status, code, message);
    expect((await t.call("GET", path(subscription.id))).body.items).toEqual([]); // nothing was stored
  });

  it("two changes for the same instant: the second is refused (combine them)", async () => {
    t = await startServer();
    const { subscription } = await seed(t);
    expect((await t.call("POST", path(subscription.id), { effectiveAt: "2025-02-14T09:00:00Z", quantity: 3 })).status).toBe(201);
    expectError(await t.call("POST", path(subscription.id), { effectiveAt: at(2025, 2, 14), quantity: 4 }), 409, "conflict", /already scheduled for that instant/);
  });

  it("an archived plan and a used-up coupon are refused when scheduling", async () => {
    t = await startServer();
    const { pro, subscription } = await seed(t);
    await t.call("PATCH", `/v1/plans/${pro.id}`, { active: false });
    expectError(await t.call("POST", path(subscription.id), { atPeriodEnd: true, planId: pro.id }), 409, "invalid_state", /is not active/);
    await t.call("POST", "/v1/coupons", { code: "SHORT", kind: "percent", percentOff: "10", duration: "forever", expiresAt: "2025-02-10T00:00:00Z" });
    expectError(await t.call("POST", path(subscription.id), { atPeriodEnd: true, couponCode: "SHORT" }), 400, "validation_failed", /expired on that date/);
  });
});

describe("one subscription's URL cannot reach another customer's scheduled changes", () => {
  // Billkeeper has one API key, for the operator; customers do not hold keys. What must hold is that a change is only
  // reachable through its own subscription, so a wrong (or guessed) path neither shows nor touches it.
  it("reading, listing or canceling through another subscription is 'not found' and changes nothing", async () => {
    t = await startServer();
    const a = await seed(t, "alice@example.com");
    const b = await seed(t, "bruno@example.com");
    const change = (await t.call("POST", path(a.subscription.id), { atPeriodEnd: true, quantity: 5 })).body;
    expectError(await t.call("GET", path(b.subscription.id, `/${change.id}`)), 404, "not_found", new RegExp(`scheduled change ${change.id} does not exist`));
    expectError(await t.call("POST", path(b.subscription.id, `/${change.id}/cancel`)), 404, "not_found");
    expect((await t.call("GET", path(b.subscription.id))).body).toEqual({ items: [], next: null });
    expect((await t.call("GET", path(a.subscription.id, `/${change.id}`))).body.status).toBe("pending");
    // A cursor from one subscription's list is only a position: on another subscription it finds that one's rows.
    await t.call("POST", path(a.subscription.id), { effectiveAt: at(2025, 2, 10), quantity: 3 });
    const p = (await t.call("GET", path(a.subscription.id, "?limit=1"))).body;
    expect((await t.call("GET", path(b.subscription.id, `?after=${p.next}`))).body.items).toEqual([]);
  });
});
