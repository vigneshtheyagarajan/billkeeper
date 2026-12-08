/** Regenerate the route reference in docs/api.md from the route table: npm run docs:api */
import { readFileSync, writeFileSync } from "node:fs";
import { buildRoutes } from "../src/api/routes.js";
import { REFERENCE_END, REFERENCE_START, renderReference } from "../src/api/reference.js";
import { Billing } from "../src/billing/engine.js";
import { FakeGateway } from "../src/gateway/fake.js";
import { Store } from "../src/storage/store.js";

const file = new URL("../docs/api.md", import.meta.url);
const doc = readFileSync(file, "utf8");
const table = renderReference(buildRoutes(new Billing(Store.open(), new FakeGateway()), { apiKey: "x".repeat(16) }));
const start = doc.indexOf(REFERENCE_START);
const end = doc.indexOf(REFERENCE_END);
const next = start >= 0 && end > start ? doc.slice(0, start) + table + doc.slice(end + REFERENCE_END.length) : `${doc.trimEnd()}\n\n## Route reference\n\n${table}\n`;
writeFileSync(file, next);
console.log(`docs/api.md: ${table.split("\n").filter((l) => /^\| (GET|POST|PUT|PATCH|DELETE) \|/.test(l)).length} routes`);
