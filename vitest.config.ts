import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/src/**/*.test.ts",
      "apps/*/src/**/*.test.{ts,tsx}",
      "scripts/**/*.test.mjs",
    ],
    exclude: ["**/node_modules/**", "**/dist/**"],
    // On a loaded machine, git-heavy tests and hooks run past Vitest's defaults of 5 s and 10 s.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
