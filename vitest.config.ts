import { defineConfig } from "vitest/config";

// Billing time is UTC and must not depend on the server's zone (docs/money-and-time.md). The suite therefore runs in a
// zone far from UTC, with an odd offset and daylight saving time, so a stray local-time getter shows up as a wrong
// date. Set BILLKEEPER_TEST_TZ to try another zone. Test workers inherit this environment.
process.env.TZ = process.env.BILLKEEPER_TEST_TZ ?? "Pacific/Chatham";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    setupFiles: ["test/setup.ts"],
    testTimeout: 20000,
    // Never let a test leak mocks or spies into the next one.
    restoreMocks: true,
    // `npm run test -- --coverage`: V8 coverage of src/ only (code run in child processes is not counted).
    coverage: { provider: "v8", include: ["src/**/*.ts"], reporter: ["text", "json-summary"], reportsDirectory: "coverage" },
    // node:sqlite prints an ExperimentalWarning in every worker; it says nothing about the code under test.
    poolOptions: { forks: { execArgv: ["--disable-warning=ExperimentalWarning"] } },
  },
});
