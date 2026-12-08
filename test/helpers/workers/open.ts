/**
 * Open a Store, retrying while the file is "locked". Several processes opening the same WAL file at once can fail
 * immediately (BUG-19: busy_timeout is set after PRAGMA journal_mode); the workers that test something else retry so
 * their tests stay about that something else. test/storage/concurrency.test.ts pins BUG-19 itself.
 */
import { Store } from "../../../src/storage/store.js";

export function openWithRetry(path: string): Store {
  for (let attempt = 0; ; attempt++) {
    try {
      return Store.open(path);
    } catch (e) {
      if (attempt >= 50 || !(e instanceof Error) || !/locked|busy/i.test(e.message)) throw e;
      const until = Date.now() + 20;
      while (Date.now() < until) {
        /* wait 20 ms; workers are synchronous */
      }
    }
  }
}
