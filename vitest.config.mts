import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { vscode: fileURLToPath(new URL("./test/support/vscode.ts", import.meta.url)) } },
  // Berlin has daylight saving time, which the tests of the times need.
  test: {
    env: { TZ: "Europe/Berlin" },
    include: ["test/**/*.test.ts"],
    restoreMocks: true,
  },
});
