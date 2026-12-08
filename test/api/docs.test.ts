import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openApiPath } from "../../src/api/openapi.js";
import { REFERENCE_END, REFERENCE_START, parseReference, renderReference } from "../../src/api/reference.js";
import { SPECS } from "../../src/api/spec.js";
import { type TestServer, startServer } from "./server.js";

/** The route table, /openapi.json and docs/api.md list the same routes, with the same query and body fields. */

let t: TestServer;
let doc: any;
const apiMd = readFileSync(new URL("../../docs/api.md", import.meta.url), "utf8");

beforeAll(async () => {
  t = await startServer();
  const r = await fetch(`${t.base}/openapi.json`);
  doc = await r.json();
});
afterAll(async () => {
  await t.close();
});

const keyOf = (method: string, pattern: string) => `${method} ${pattern}`;

describe("one list of routes", () => {
  it("every route has exactly one spec, and every spec belongs to a route", () => {
    const routes = t.routes.map((r) => keyOf(r.method, r.pattern));
    expect(new Set(routes).size).toBe(routes.length);
    expect([...routes].sort()).toEqual(Object.keys(SPECS).sort());
  });

  it("the OpenAPI document has exactly the routes of the table", () => {
    const ops: string[] = [];
    for (const [p, methods] of Object.entries(doc.paths as Record<string, object>)) for (const m of Object.keys(methods)) ops.push(`${m.toUpperCase()} ${p}`);
    // The two paths the server answers itself, without a key, are documented too.
    expect(ops.sort()).toEqual([...t.routes.map((r) => `${r.method} ${openApiPath(r)}`), "GET /healthz", "GET /openapi.json"].sort());
  });

  it("docs/api.md lists exactly the routes of the table, and its reference is the generated one", () => {
    const rows = parseReference(apiMd);
    expect(rows.map((r) => keyOf(r.method, r.pattern)).sort()).toEqual(t.routes.map((r) => keyOf(r.method, r.pattern)).sort());
    const section = apiMd.slice(apiMd.indexOf(REFERENCE_START), apiMd.indexOf(REFERENCE_END) + REFERENCE_END.length);
    expect(section, "run npm run docs:api").toBe(renderReference(t.routes));
  });

  it("every route's query and body fields are the same in the OpenAPI document and docs/api.md", () => {
    const rows = new Map(parseReference(apiMd).map((r) => [keyOf(r.method, r.pattern), r]));
    for (const r of t.routes) {
      const op = doc.paths[openApiPath(r)][r.method.toLowerCase()];
      const query = op.parameters.filter((p: any) => p.in === "query").map((p: any) => p.name);
      const bodySchema = op.requestBody?.content["application/json"].schema;
      const body = Object.keys(bodySchema?.properties ?? {});
      const row = rows.get(keyOf(r.method, r.pattern))!;
      expect({ route: keyOf(r.method, r.pattern), query: row.query, body: row.body }).toEqual({ route: keyOf(r.method, r.pattern), query, body });
      expect(Object.keys(SPECS[keyOf(r.method, r.pattern)]!.query ?? {})).toEqual(query);
    }
  });

  it("every $ref in the document resolves", () => {
    const refs = JSON.stringify(doc).match(/"\$ref":"#\/components\/schemas\/[A-Za-z]+"/g) ?? [];
    for (const ref of new Set(refs)) expect(doc.components.schemas[ref.split("/").pop()!.replace(/"$/, "")], ref).toBeDefined();
    expect(refs.length).toBeGreaterThan(100);
  });

  it("docs/api.md documents the error shape and the write rules", () => {
    expect(apiMd).toContain('{"error": {"code"');
    expect(apiMd).toContain("Idempotency-Key");
  });
});
