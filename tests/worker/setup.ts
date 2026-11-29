import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll } from "vitest";

// Applies the real migrations to the test D1 once per worker, using wrangler's own migration
// applier. Isolated storage rolls each test back afterwards, so tests still start clean.
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

/*
 * The two constants vite injects at build time, for tests that call the Worker itself
 * (tests/worker/routes.test.ts). The pool bundles the Worker without vite's `define`, so they are
 * supplied as globals, which is what a bare identifier resolves to. The migration is the real newest
 * one, so the schema guard sees a database that is up to date — which, after the line above, it is.
 */
Object.assign(globalThis, {
  __APP_VERSION__: "0.0.0",
  __EXPECTED_MIGRATION__: env.TEST_MIGRATIONS.at(-1)?.name ?? "",
});
