/**
 * Slice 10, item 6: BUG-36 fixed, proved with two processes on one database file. A dispatcher now claims an
 * endpoint's due deliveries in one write transaction before sending them (their next attempt moves past a lease), so
 * a second dispatcher, here in another process, finds nothing left to send. Before the fix both sent everything.
 *
 * The webhook receiver (test/s10/processes.s10.ts) counts requests per `billkeeper-delivery` id and can hold its
 * answers, so the first test forces the overlap: dispatcher B starts and finishes while all of A's sends are still in
 * flight. The second starts both at the same moment and lets them compete for the claims.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_START, makeBilling, useTempDir, webhookFixture } from "../helpers/index.js";
import { type Receiver, spawnS10Worker, startReceiver } from "./processes.s10.js";

const ENDPOINTS = 10;
const CUSTOMERS = 5; // one customer.created event each: 50 deliveries

/** A database file with ENDPOINTS endpoints on the receiver and CUSTOMERS events, all due. Returns events in order. */
function seed(path: string, receiver: Receiver): string[] {
  const t = makeBilling({ dbPath: path });
  t.store.tx(() => {
    for (let i = 0; i < ENDPOINTS; i++) t.store.putWebhook(webhookFixture({ id: `whk_${i}`, url: `${receiver.url}/h${i}` }));
  });
  for (let i = 0; i < CUSTOMERS; i++) t.customer();
  const events = t.store.listEvents(0, 100).map((e) => e.id);
  t.close();
  return events;
}

function checkOnce(path: string, receiver: Receiver, events: string[]): void {
  expect(receiver.counts.size).toBe(ENDPOINTS * CUSTOMERS);
  expect([...receiver.counts.values()].every((n) => n === 1), JSON.stringify([...receiver.counts])).toBe(true);
  // Every endpoint got every event once, in event order.
  for (let i = 0; i < ENDPOINTS; i++) expect(receiver.eventsByPath.get(`/h${i}`), `/h${i}`).toEqual(events);
  const t = makeBilling({ dbPath: path, start: DEFAULT_START });
  try {
    for (let i = 0; i < ENDPOINTS; i++) {
      for (const d of t.store.listDeliveries(`whk_${i}`, 100)) expect(d).toMatchObject({ status: "delivered", attempts: 1 });
    }
  } finally {
    t.close();
  }
}

/** The report a worker printed: its last line. */
const reportOf = (stdout: string) => JSON.parse(stdout.trim().split("\n").at(-1) as string);

describe("two dispatchers in two processes on one file (BUG-36 fixed)", () => {
  it("the second dispatcher, run while the first one's sends are in flight, sends nothing", async () => {
    const dir = useTempDir();
    const path = join(dir, "hooks.db");
    const receiver = await startReceiver();
    const events = seed(path, receiver);
    const a = spawnS10Worker("dispatch-worker.ts", [path, DEFAULT_START]);
    const b = spawnS10Worker("dispatch-worker.ts", [path, DEFAULT_START]);
    await Promise.all([a.waitFor("ready"), b.waitFor("ready")]);
    a.send("go\n");
    await receiver.waitForRequests(ENDPOINTS); // A is sending the first delivery of every endpoint, and waits
    expect(receiver.held()).toBe(ENDPOINTS);
    b.send("go\n");
    const rb = await b.done; // before the fix B sent all 50 again (and would wait here for the receiver)
    expect(rb.code, rb.stderr).toBe(0);
    expect(reportOf(rb.stdout)).toEqual({ attempted: 0, delivered: 0, retrying: 0, dead: 0 });
    expect(receiver.held()).toBe(ENDPOINTS); // B finished while all of A's first sends were still unanswered
    receiver.release();
    const ra = await a.done;
    expect(ra.code, ra.stderr).toBe(0);
    expect(reportOf(ra.stdout)).toEqual({ attempted: 50, delivered: 50, retrying: 0, dead: 0 });
    checkOnce(path, receiver, events);
  }, 60_000);

  it("two dispatchers started at the same moment share the work: each delivery is sent once, in order per endpoint", async () => {
    const dir = useTempDir();
    const path = join(dir, "hooks.db");
    const receiver = await startReceiver(); // answers are held until both dispatchers are running, so the runs overlap
    const events = seed(path, receiver);
    const workers = [spawnS10Worker("dispatch-worker.ts", [path, DEFAULT_START]), spawnS10Worker("dispatch-worker.ts", [path, DEFAULT_START])];
    await Promise.all(workers.map((w) => w.waitFor("ready")));
    for (const w of workers) w.send("go\n");
    await Promise.all(workers.map((w) => w.waitFor("dispatching")));
    receiver.release();
    const results = await Promise.all(workers.map((w) => w.done));
    for (const r of results) expect(r.code, r.stderr).toBe(0);
    const reports = results.map((r) => reportOf(r.stdout));
    expect(reports.reduce((n, r) => n + r.attempted, 0)).toBe(50);
    expect(reports.reduce((n, r) => n + r.delivered, 0)).toBe(50);
    checkOnce(path, receiver, events);
  }, 60_000);
});
