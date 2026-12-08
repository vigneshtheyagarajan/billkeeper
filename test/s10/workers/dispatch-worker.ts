/**
 * One webhook dispatcher in its own process: opens the database file, prints "ready", waits for a line on stdin (so
 * the test decides when it starts), prints "dispatching", runs one dispatchDue with the real HTTP transport and prints
 * its report as one JSON line. Arguments: <db path> <clock ISO time>.
 */
import { once } from "node:events";
import { Billing } from "../../../src/billing/engine.js";
import { dispatchDue } from "../../../src/billing/dispatcher.js";
import { FakeGateway } from "../../../src/gateway/fake.js";
import { Store } from "../../../src/storage/store.js";
import { ManualClock } from "../../../src/util/clock.js";

const [path, time] = process.argv.slice(2) as [string, string];
const store = Store.open(path);
const billing = new Billing(store, new FakeGateway(), new ManualClock(time));
process.stdout.write("ready\n");
await once(process.stdin, "data"); // the go signal
process.stdin.pause();
process.stdout.write("dispatching\n");
const report = await dispatchDue(billing.ctx, { allowPrivateHosts: true, timeoutMs: 10_000 });
store.close();
process.stdout.write(`${JSON.stringify(report)}\n`);
process.stdin.destroy();
