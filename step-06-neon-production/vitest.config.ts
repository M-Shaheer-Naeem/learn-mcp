import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

// Required by Miniflare when wrangler.jsonc declares a HYPERDRIVE binding.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://test:test@127.0.0.1:5432/testdb";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET: "test-secret-at-least-32-chars-long-0123456789",
          NEON_URL: "postgresql://test:test@localhost/testdb",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
