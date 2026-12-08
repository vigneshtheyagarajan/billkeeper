import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Customer } from "../../src/core/customer.js";
import { type ScheduledChange, applyDueChanges, cancelScheduledChange } from "../../src/core/schedule.js";
import { Db } from "../../src/storage/db.js";
import { MIGRATIONS } from "../../src/storage/migrations.js";
import { Store } from "../../src/storage/store.js";
import { ConflictError, NotFoundError, StateError } from "../../src/util/errors.js";
import { at, basic, catalog, jan31, pro, schedule } from "../fixtures.js";

const customer: Customer = {
  id: "cus_1",
  email: "a@example.com",
  name: "A",
  country: null,
  region: null,
  business: false,
  taxId: null,
  metadata: {},
  currency: "USD",
  balance: 0,
  createdAt: 0,
  deletedAt: null,
};

function seeded(): Store {
  const store = Store.open(":memory:");
  store.putCustomer(customer);
  store.putPlan(basic);
  store.putPlan(pro);
  store.putSubscription(jan31());
  return store;
}

describe("migration 4", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "billkeeper-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates the table and its indexes on a new database", () => {
    const db = new Db(":memory:");
    expect(db.schemaVersion()).toBe(4);
    const names = db.all("SELECT name FROM sqlite_master WHERE tbl_name = 'scheduled_changes' ORDER BY name").map((r) => r["name"]);
    expect(names).toEqual(expect.arrayContaining(["scheduled_changes", "scheduled_changes_pending", "scheduled_changes_subscription"]));
    db.close();
  });

  it("upgrades a version 3 database in place and keeps its rows", () => {
    const path = join(dir, "v3.db");
    const raw = new DatabaseSync(path);
    raw.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
    for (const m of MIGRATIONS.filter((x) => x.version <= 3)) {
      raw.exec(m.sql);
      raw.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(m.version, m.name, 0);
    }
    const sub = jan31();
    raw.prepare("INSERT INTO customers (id, email_key, deleted, created_at, data) VALUES (?, ?, 0, 0, ?)").run(customer.id, customer.email, JSON.stringify(customer));
    raw.prepare("INSERT INTO subscriptions (id, customer_id, plan_id, status, due_at, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      sub.id, sub.customerId, sub.planId, sub.status, sub.currentPeriodEnd, sub.createdAt, JSON.stringify(sub),
    );
    raw.close();

    const store = new Store(new Db(path));
    expect(store.db.schemaVersion()).toBe(4);
    expect(store.requireSubscription(sub.id)).toEqual(sub);
    const c = schedule(sub, { atPeriodEnd: true, planId: pro.id }, at(2025, 2, 1));
    store.insertScheduledChange(c);
    expect(store.pendingScheduledChanges(sub.id)).toEqual([c]);
    store.close();

    // Opening again does not re-run the migration.
    const again = new Db(path);
    expect(again.all("SELECT version FROM schema_migrations ORDER BY version").map((r) => r["version"])).toEqual([1, 2, 3, 4]);
    again.close();
  });

  it("enforces the status values and that only settled rows have settled_at", () => {
    const store = seeded();
    const insert = (status: string, settledAt: number | null) =>
      store.db.run("INSERT INTO scheduled_changes (id, subscription_id, status, effective_at, created_at, settled_at, data) VALUES (?, 'sub_jan31', ?, 1, 0, ?, '{}')", `sch_${status}${settledAt}`, status, settledAt);
    expect(() => insert("done", 5)).toThrow(/CHECK/);
    expect(() => insert("pending", 5)).toThrow(/CHECK/);
    expect(() => insert("applied", null)).toThrow(/CHECK/);
    expect(() => insert("applied", 5)).not.toThrow();
  });
});

describe("Store scheduled changes", () => {
  const sub = jan31();
  const now = at(2025, 2, 1);

  it("round-trips a change and lists a subscription's changes in date order", () => {
    const store = seeded();
    const late = schedule(sub, { atPeriodEnd: true, planId: pro.id }, now);
    const early = schedule(sub, { effectiveAt: at(2025, 2, 14), quantity: 2 }, now, [late]);
    store.insertScheduledChange(late);
    store.insertScheduledChange(early);
    expect(store.requireScheduledChange(late.id)).toEqual(late);
    expect(store.pendingScheduledChanges(sub.id).map((c) => c.id)).toEqual([early.id, late.id]);
    expect(store.listScheduledChanges("sub_other")).toEqual([]);
    expect(() => store.requireScheduledChange("sch_missing")).toThrow(NotFoundError);
  });

  it("refuses a second pending change at the same instant, but allows one once the first is settled", () => {
    const store = seeded();
    const first = schedule(sub, { atPeriodEnd: true, planId: pro.id }, now);
    store.insertScheduledChange(first);
    const same = { ...schedule(sub, { effectiveAt: at(2025, 2, 20), quantity: 3 }, now), effectiveAt: first.effectiveAt };
    expect(() => store.insertScheduledChange(same)).toThrow(ConflictError);
    store.settleScheduledChange(cancelScheduledChange(first, now, "withdrawn"));
    store.insertScheduledChange(same);
    expect(store.pendingScheduledChanges(sub.id)).toEqual([same]);
    expect(store.listScheduledChanges(sub.id).map((c) => c.status).sort()).toEqual(["canceled", "pending"]);
  });

  it("refuses a change for a subscription that does not exist, and inserting a settled change", () => {
    const store = seeded();
    const c = schedule(sub, { atPeriodEnd: true, quantity: 2 }, now);
    expect(() => store.insertScheduledChange({ ...c, subscriptionId: "sub_missing" })).toThrow(NotFoundError);
    expect(() => store.insertScheduledChange(cancelScheduledChange(c, now, "x"))).toThrow(StateError);
  });

  it("settles a change exactly once", () => {
    const store = seeded();
    const c = schedule(sub, { effectiveAt: at(2025, 2, 14), planId: pro.id }, now);
    store.insertScheduledChange(c);
    const run = applyDueChanges(sub, store.pendingScheduledChanges(sub.id), catalog(), at(2025, 2, 14));
    const applied = run.settled[0]!.change;
    store.settleScheduledChange(applied);
    expect(store.requireScheduledChange(c.id)).toMatchObject({ status: "applied", settledAt: at(2025, 2, 14) });
    expect(store.pendingScheduledChanges(sub.id)).toEqual([]);
    // A retried or concurrent run that read the change while it was pending cannot settle it again.
    expect(() => store.settleScheduledChange(applied)).toThrow(ConflictError);
    expect(() => store.settleScheduledChange(cancelScheduledChange(c, now, "too late"))).toThrow("already applied");
    expect(() => store.settleScheduledChange({ ...c })).toThrow(StateError);
    expect(() => store.settleScheduledChange({ ...applied, id: "sch_missing" })).toThrow(NotFoundError);
  });

  it("rolls back the subscription write together with a failed settle", () => {
    const store = seeded();
    const c = schedule(sub, { effectiveAt: at(2025, 2, 14), planId: pro.id }, now);
    store.insertScheduledChange(c);
    const run = applyDueChanges(sub, [c], catalog(), at(2025, 2, 14));
    store.settleScheduledChange(run.settled[0]!.change); // someone else got there first
    expect(() =>
      store.tx(() => {
        store.updateSubscription(sub, run.subscription);
        for (const s of run.settled) store.settleScheduledChange(s.change);
      }),
    ).toThrow(ConflictError);
    expect(store.requireSubscription(sub.id)).toEqual(sub);
  });

  it("cancels all pending changes of a subscription and leaves settled ones alone", () => {
    const store = seeded();
    const a: ScheduledChange = schedule(sub, { effectiveAt: at(2025, 2, 14), quantity: 2 }, now);
    const b: ScheduledChange = schedule(sub, { atPeriodEnd: true, planId: pro.id }, now, [a]);
    store.insertScheduledChange(a);
    store.insertScheduledChange(b);
    store.settleScheduledChange({ ...a, status: "applied", settledAt: at(2025, 2, 14) });
    const canceled = store.cancelPendingScheduledChanges(sub.id, "the subscription was canceled", at(2025, 2, 20));
    expect(canceled.map((c) => c.id)).toEqual([b.id]);
    expect(store.requireScheduledChange(b.id)).toMatchObject({ status: "canceled", note: "the subscription was canceled", settledAt: at(2025, 2, 20) });
    expect(store.requireScheduledChange(a.id).status).toBe("applied");
    expect(store.cancelPendingScheduledChanges(sub.id, "again", at(2025, 2, 21))).toEqual([]);
  });

  it("folds the next change into due_at, so the run's existing query finds it, and moves it back once settled", () => {
    const store = seeded();
    expect(store.storedDueAt(sub.id)).toBe(at(2025, 2, 28));
    const c = schedule(sub, { effectiveAt: at(2025, 2, 14), quantity: 2 }, now);
    store.insertScheduledChange(c);
    expect(store.storedDueAt(sub.id)).toBe(at(2025, 2, 14));
    expect(store.dueSubscriptions(at(2025, 2, 14) - 1, 10)).toEqual([]);
    expect(store.dueSubscriptions(at(2025, 2, 14), 10).map((s) => s.id)).toEqual([sub.id]);
    store.settleScheduledChange(cancelScheduledChange(c, now, "withdrawn"));
    expect(store.storedDueAt(sub.id)).toBe(at(2025, 2, 28));
    expect(store.dueSubscriptions(at(2025, 2, 20), 10)).toEqual([]);
  });

  it("keeps a later change from moving due_at, and recomputes when the subscription itself is written", () => {
    const store = seeded();
    store.insertScheduledChange(schedule(sub, { effectiveAt: at(2025, 3, 14), quantity: 2 }, now));
    expect(store.storedDueAt(sub.id)).toBe(at(2025, 2, 28));
    store.putSubscription({ ...sub, status: "paused", pausedAt: now, resumesAt: null, version: sub.version + 1 });
    // A paused subscription holds plan and quantity changes: they must not make it due.
    expect(store.storedDueAt(sub.id)).toBeNull();
  });

  it("counts only a cancellation for a paused subscription", () => {
    const store = seeded();
    const update = schedule(sub, { effectiveAt: at(2025, 2, 14), quantity: 2 }, now);
    const cancel = schedule(sub, { effectiveAt: at(2025, 3, 14), cancel: true }, now, [update]);
    store.putSubscription({ ...sub, status: "paused", pausedAt: now, resumesAt: at(2025, 4, 1), version: sub.version + 1 });
    store.insertScheduledChange(update);
    expect(store.storedDueAt(sub.id)).toBe(at(2025, 4, 1));
    store.insertScheduledChange(cancel);
    expect(store.storedDueAt(sub.id)).toBe(at(2025, 3, 14));
  });
});
