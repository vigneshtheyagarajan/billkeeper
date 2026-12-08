/**
 * Runs in every test worker before any test file.
 *
 * 1. Refuses to run in UTC: the whole point of the zone set in vitest.config.ts is to catch local-time mistakes.
 * 2. Configures fast-check. Runs are reproducible by default (a fixed seed), so a red build is red on every machine.
 *    FC_SEED=<n> replays a reported failure, FC_SEED=random explores new cases, FC_RUNS=<n> changes the case count.
 * 3. Stubs name lookups, so no test makes a real DNS query (below).
 * 4. Makes every test assert something: a test that ends without a single expect() fails (expect.hasAssertions).
 */
import { isIP } from "node:net";
import fc from "fast-check";
import { beforeEach, expect, vi } from "vitest";

const offsetJan = new Date(Date.UTC(2026, 0, 15)).getTimezoneOffset();
const offsetJul = new Date(Date.UTC(2026, 6, 15)).getTimezoneOffset();
if (offsetJan === 0 && offsetJul === 0) {
  throw new Error(`the test suite must run in a non-UTC time zone (TZ is ${process.env.TZ ?? "unset"}); see vitest.config.ts`);
}

export const DEFAULT_SEED = 20260115;

declare global {
  // eslint-disable-next-line no-var
  var __dnsLookups: string[];
}
globalThis.__dnsLookups = [];

/** What node:dns/promises lookup answers during tests (see 3. below). */
async function stubLookup(host: string): Promise<Array<{ address: string; family: number }>> {
  globalThis.__dnsLookups.push(host);
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare) !== 0) return [{ address: bare, family: isIP(bare) }];
  if (bare === "localhost") return [{ address: "127.0.0.1", family: 4 }];
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host} (real DNS is stubbed in test/setup.ts)`), { code: "ENOTFOUND", hostname: host });
}

function seedFromEnv(): number | undefined {
  const raw = process.env.FC_SEED;
  if (raw === undefined || raw === "") return DEFAULT_SEED;
  if (raw === "random") return undefined; // let fast-check pick and print it on failure
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`FC_SEED must be an integer or "random", got ${raw}`);
  return n;
}

function runsFromEnv(): number {
  const raw = process.env.FC_RUNS;
  if (raw === undefined || raw === "") return 300;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`FC_RUNS must be a positive integer, got ${raw}`);
  return n;
}

const seed = seedFromEnv();
fc.configureGlobal({
  numRuns: runsFromEnv(),
  ...(seed === undefined ? {} : { seed }),
  // Shrinking can take long on big inputs; a failure report is still printed with seed and path when it is cut short.
  interruptAfterTimeLimit: 15_000,
  markInterruptAsFailure: true,
});

// 3. No test makes a real DNS query. The webhook dispatcher resolves host names at delivery (D63); here every name
//    answers "not found", the way an offline machine does, so results never depend on the network or on what a
//    public name resolves to today. IP literals and "localhost" are answered without a query, as the real lookup
//    does. A test that needs answers mocks the module itself (its own vi.mock wins over this one) or injects a
//    `resolver`. Every name asked for is recorded on globalThis.__dnsLookups, so a test can prove nothing got through.
vi.mock("node:dns/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns/promises")>();
  const lookup = stubLookup;
  return { ...real, default: { ...real, lookup }, lookup };
});
vi.mock("node:dns", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns")>();
  const lookup = (host: string, ...rest: unknown[]): void => {
    const cb = rest.at(-1) as (e: Error | null, address?: unknown, family?: number) => void;
    const opts = (rest.length > 1 ? rest[0] : {}) as { all?: boolean } | number;
    stubLookup(host).then(
      (list) => (typeof opts === "object" && opts?.all ? cb(null, list) : cb(null, list[0]?.address, list[0]?.family)),
      (e: Error) => cb(e),
    );
  };
  const promises = { ...real.promises, lookup: stubLookup };
  return { ...real, default: { ...real, lookup, promises }, lookup, promises };
});

// 4. No test passes without an assertion (a test whose only check sits in a branch it did not take, for example).
beforeEach(() => {
  expect.hasAssertions();
});
