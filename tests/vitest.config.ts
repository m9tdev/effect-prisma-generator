import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    // Transaction tests wait on real locks and timeouts.
    testTimeout: 20_000,
  },
});
