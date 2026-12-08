import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { ROOT, codeBlocks, read, tempDir } from "./kit.js";

/**
 * Item 13: the library as the README presents it. Its two TypeScript examples are compiled (strict, against
 * src/index.ts as the "billkeeper" package) and run in a scratch folder; every export of src/index.ts has a doc
 * comment and is in the "Public API" list of docs/architecture.md, which lists nothing else; and every name the docs
 * tell library users to import is exported.
 *
 * Found while writing this: the README told library users to implement PaymentGateway, but the types of its
 * arguments and results (ChargeRequest, ChargeResult, RefundRequest, RefundResult) were not exported, so the example
 * could not be written against the package; nor were the logger, the server or the Billing options that the docs
 * describe.
 */

const tmp = tempDir();
afterAll(() => tmp.remove());
const INDEX = join(ROOT, "src/index.ts");

// The scratch folder is a project that depends on "billkeeper": the name maps to src/index.ts, for tsc and for tsx.
const compilerOptions = {
  target: "ES2023", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true, skipLibCheck: true,
  types: ["node"], typeRoots: [join(ROOT, "node_modules/@types")], baseUrl: tmp.dir, paths: { billkeeper: [INDEX] },
};
writeFileSync(tmp.path("tsconfig.json"), JSON.stringify({ compilerOptions }));
writeFileSync(tmp.path("package.json"), JSON.stringify({ type: "module" }));

const examples = codeBlocks("README.md").filter((b) => b.lang === "ts");

function run(file: string): { code: number | null; out: string; err: string } {
  const r = spawnSync(join(ROOT, "node_modules/.bin/tsx"), [file], { cwd: tmp.dir, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** The README's examples, each with a few lines after it that show what it did. */
const files = [
  {
    name: "readme-library.ts",
    source: () => `${examples[0]!.content}\nconsole.log(JSON.stringify({ plan: plan.name, customer: customer.email, status: subscription.status, invoice: invoice?.status }));\n`,
    expected: { plan: "Pro", customer: "dev@example.com", status: "active", invoice: "paid" },
  },
  {
    name: "readme-gateway.ts",
    source: () =>
      `${examples[1]!.content}\nimport { Billing, Store } from "billkeeper";\nconst billing = new Billing(Store.open(), new MyGateway());\n` +
      `const plan = billing.createPlan({ name: "Pro", currency: "USD", interval: { unit: "month", count: 1 }, pricing: { model: "flat", amount: 4900 } });\n` +
      `const customer = billing.createCustomer({ email: "dev@example.com", name: "Dev" });\n` +
      `const { invoice, collection } = await billing.createSubscription({ customerId: customer.id, planId: plan.id });\n` +
      `console.log(JSON.stringify({ invoice: invoice?.status, ref: collection?.outcome === "paid" ? billing.store.listPaymentsForInvoice(invoice!.id)[0]!.gatewayRef.slice(0, 10) : null }));\n`,
    expected: { invoice: "paid", ref: "my-charge-" },
  },
];

describe("the README's library examples", () => {
  it("there are two: the basic use and a payment gateway of your own", () => {
    expect(examples).toHaveLength(2);
    expect(examples[0]!.content).toContain('from "billkeeper"');
    expect(examples[1]!.content).toContain("implements PaymentGateway");
  });

  it("compile against the package, strict, with no errors", () => {
    for (const f of files) writeFileSync(tmp.path(f.name), f.source());
    const parsed = ts.convertCompilerOptionsFromJson(compilerOptions, tmp.dir);
    const program = ts.createProgram(files.map((f) => tmp.path(f.name)), parsed.options);
    const errors = ts.getPreEmitDiagnostics(program).map((d) => `${d.file ? `${d.file.fileName.replace(tmp.dir, "")}: ` : ""}${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
    expect(errors).toEqual([]);
  }, 60_000);

  it("run, and do what they say", () => {
    for (const f of files) {
      writeFileSync(tmp.path(f.name), f.source());
      const r = run(f.name);
      expect(r.err, f.name).toBe("");
      expect(r.code, f.name).toBe(0);
      expect(JSON.parse(r.out), f.name).toEqual(f.expected);
    }
    // The basic example opens (and creates) billing.db in the folder it runs in.
    expect(existsSync(tmp.path("billing.db"))).toBe(true);
  }, 60_000);
});

describe("the exports of src/index.ts", () => {
  const program = ts.createProgram([INDEX], { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ES2022 });
  const checker = program.getTypeChecker();
  const exports = checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(INDEX)!)!).map((e) => {
    const s = e.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(e) : e;
    const decl = s.declarations![0]!;
    const documented = ts.getJSDocCommentsAndTags(decl).length > 0 || (ts.isVariableDeclaration(decl) && ts.getJSDocCommentsAndTags(decl.parent.parent).length > 0);
    return { name: e.name, documented, file: decl.getSourceFile().fileName.replace(ROOT, "") };
  });

  it("each has a doc comment", () => {
    expect(exports.length).toBeGreaterThan(70);
    expect(exports.filter((e) => !e.documented).map((e) => `${e.name} (${e.file})`)).toEqual([]);
  });

  it("are exactly the names listed under Public API in docs/architecture.md", () => {
    const doc = read("docs/architecture.md");
    const section = doc.slice(doc.indexOf("## Public API"));
    const listed = new Set([...section.slice(section.indexOf("\n- ")).matchAll(/`([A-Za-z_]\w*)`/g)].map((m) => m[1] as string));
    expect([...listed].sort()).toEqual(exports.map((e) => e.name).sort());
  });

  it("include every name the docs tell library users to use", () => {
    const told: Record<string, string[]> = {
      "README.md": ["Billing", "FakeGateway", "Store", "SystemClock", "PaymentGateway", "ChargeRequest", "ChargeResult", "RefundRequest", "RefundResult"],
      "docs/upgrading.md": ["MigrationError", "SchemaTooNewError", "BusyError", "BillingError"],
      "docs/operations.md": ["Billing", "jsonLogger", "ServerOptions", "listen", "createApp"],
      "docs/architecture.md": ["BusyError"],
    };
    const names = new Set(exports.map((e) => e.name));
    for (const [file, list] of Object.entries(told)) {
      const text = read(file);
      for (const n of list) {
        expect(text, `${file} mentions ${n}`).toContain(`${n}`);
        expect(names.has(n), `${n} (from ${file}) is exported`).toBe(true);
      }
    }
  });
});
