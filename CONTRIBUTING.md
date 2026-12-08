# Contributing

1. `npm install`, then `npm run typecheck`.
2. Keep `src/core` free of I/O and clocks: pass the time in.
3. Every change to billing state happens in a transaction and records an event with `emit`.
4. Money is integers. If you need to divide, use `divRound` or `allocate`.
5. New columns and tables go in a new migration in `src/storage/migrations.ts`; never edit an applied one.
6. Add the route to `src/api/routes.ts`; the OpenAPI document and the docs table follow from it.
7. Run `npm test`, `npm run demo` and `npx tsx src/cli/index.ts verify` before you open a pull request. See
   [docs/testing.md](docs/testing.md) for how the suite is organised and what to do when a test finds a bug.
