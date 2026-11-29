import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 30000,
    // PGlite boot + 50 migrations in openTestDb() takes well over Vitest's
    // 10s default hook timeout when several files run in parallel on a
    // small (1.5-CPU) VM, so every beforeAll flakes. 180s matches the
    // --hookTimeout the PR #222 verification run used to pass, with ample
    // headroom over the ~40s a contended parallel boot takes.
    hookTimeout: 180000,
    // Each Vitest worker owns its own Postgres schema (when TEST_DATABASE_URL
    // is set) or its own reused PGlite instance (via test/testDb.ts), so files
    // run in parallel in both modes without booting a fresh DB per file.
    fileParallelism: true,
    isolate: false,
  },
});
