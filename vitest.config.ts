import { defineConfig } from "vitest/config";

// Unit, contract and end to end tests live under test/. The package scripts pick a folder
// (vitest run test/unit); this config fixes the shared defaults and gives the end to end project
// longer timeouts, because those tests spawn Prism, build dist/ and start the CLI as child
// processes (test/e2e/harness.ts).
export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["test/**/*.test.ts"],
          exclude: ["test/e2e/**", "**/node_modules/**"],
          environment: "node",
          testTimeout: 15_000,
          hookTimeout: 15_000,
          restoreMocks: true,
        },
      },
      {
        extends: true,
        test: {
          name: "e2e",
          include: ["test/e2e/**/*.test.ts"],
          environment: "node",
          // A cold run builds dist/ (about 20 seconds), starts Prism (a few seconds) and spawns
          // the CLI per suite. The build lock in harness.ts keeps parallel files from rebuilding.
          testTimeout: 60_000,
          hookTimeout: 180_000,
          restoreMocks: true,
        },
      },
    ],
  },
});
