/**
 * Try `count` optimistic updates of one subscription: read it, then write version + 1 inside a transaction through
 * Store.updateSubscription. Prints {"ok": n, "conflicts": m}. Several of these run at once against one file.
 */
import { openWithRetry } from "./open.js";
import { ConflictError } from "../../../src/util/errors.js";

const [path, id, count] = [process.argv[2] as string, process.argv[3] as string, Number(process.argv[4])];
const store = openWithRetry(path);
let ok = 0;
let conflicts = 0;
for (let i = 0; i < count; i++) {
  const prev = store.requireSubscription(id); // read outside the transaction, as a caller with a stale copy would
  for (let spin = 0; spin < 2000; spin++) Math.sqrt(spin); // widen the window between read and write a little
  try {
    store.tx(() => store.updateSubscription(prev, { ...prev, quantity: prev.quantity + 1, version: prev.version + 1 }));
    ok += 1;
  } catch (e) {
    if (e instanceof ConflictError) conflicts += 1;
    else throw e;
  }
}
store.close();
process.stdout.write(JSON.stringify({ ok, conflicts }));
