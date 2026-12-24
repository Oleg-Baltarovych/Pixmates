import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.{ts,tsx}'],
    environment: 'node',
    // The ESLint boundary test builds a type-aware TS program on first run.
    testTimeout: 30_000,
    // electron-store imports `electron` itself: inlined so the settings test's `electron` mock reaches it.
    server: { deps: { inline: ['electron-store'] } },
    coverage: {
      provider: 'v8',
      include: ['src/core/**/*.ts'],
      // SPEC §12 / rules/testing.md: core coverage ≥ 90 %.
      thresholds: { lines: 90, functions: 90, branches: 90, statements: 90 },
    },
  },
});
