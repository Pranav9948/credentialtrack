import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // `server-only` throws outside Next.js on purpose; tests run on the server anyway.
      "server-only": fileURLToPath(new URL("./tests/stubs/server-only.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    // Default is one worker per CPU core (15 here); each loads Next.js, Drizzle and pg.
    // 4 keeps memory use reasonable on laptops and matches GitHub's 4-core CI runners.
    maxWorkers: 4,
    include: ["tests/**/*.test.ts"],
    setupFiles: ["./tests/setup.ts"],
    // Migrates + seeds the local/CI test database (skipped if not configured).
    globalSetup: ["./tests/db/global-setup.ts"],
    restoreMocks: true,
    coverage: {
      provider: "v8",
      include: ["src/server/**", "src/proxy.ts", "src/app/auth/**", "src/app/profile/actions.ts"],
      reporter: ["text-summary", "text"],
    },
  },
});
