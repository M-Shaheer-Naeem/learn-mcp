import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

export default defineConfig({
  plugins: [
    // Run tests inside the real Workers runtime so fetch, D1, KV and
    // crypto behave exactly as they do on Cloudflare.
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET: "test-secret-at-least-32-chars-long-0123456789",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
