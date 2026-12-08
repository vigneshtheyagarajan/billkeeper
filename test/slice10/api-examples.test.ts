import { describe, expect, it, vi } from "vitest";

/**
 * Item 4: docs/api.md has a request and the real response for every route. This runs the same requests against a
 * real server (scripts/api-examples.ts, with ids made reproducible the same way `npm run docs:api` makes them) and
 * fails if the document differs from the answers, or if a route has no example.
 */

let counter = 0;
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomBytes: (n: number) => {
      const chunks: Buffer[] = [];
      for (let k = 0; chunks.length * 32 < n; k++) chunks.push(actual.createHash("sha256").update(`api-example:${counter}:${k}`).digest());
      counter += 1;
      return Buffer.concat(chunks).subarray(0, n);
    },
  };
});

const { EXAMPLES_END, EXAMPLES_START, renderApiExamples } = await import("../../scripts/api-examples.js");
const { buildRoutes } = await import("../../src/api/routes.js");
const { Billing } = await import("../../src/billing/engine.js");
const { FakeGateway } = await import("../../src/gateway/fake.js");
const { Store } = await import("../../src/storage/store.js");
const { read } = await import("./kit.js");

describe("the examples in docs/api.md", () => {
  it("are exactly what the server answers, one per route", async () => {
    const doc = read("docs/api.md");
    const section = doc.slice(doc.indexOf(EXAMPLES_START) + EXAMPLES_START.length, doc.indexOf(EXAMPLES_END));
    const now = await renderApiExamples(() => (counter = 0));
    expect(section, "run npm run docs:api").toBe(`\n\n${now}\n`);
    const routes = buildRoutes(new Billing(Store.open(), new FakeGateway()), { apiKey: "x".repeat(16) });
    const shown = [...section.matchAll(/^#### `([A-Z]+ [^`]+)`$/gm)].map((m) => m[1]);
    expect(shown).toEqual(routes.map((r) => `${r.method} ${r.pattern}`));
    // Every example shows a success: a 2xx status line.
    const statuses = [...section.matchAll(/^HTTP\/1\.1 (\d{3}) /gm)].map((m) => Number(m[1]));
    expect(statuses).toHaveLength(routes.length);
    expect(statuses.every((s) => s >= 200 && s < 300)).toBe(true);
  }, 30_000);
});
