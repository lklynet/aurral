import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: [".tests/setup-env.ts"],
    include: [".tests/**/*.oracle.ts"],
    testTimeout: 60_000,
  },
});
