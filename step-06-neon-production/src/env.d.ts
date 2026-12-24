// Secrets injected via .dev.vars (local) or `wrangler secret put` (production).
// Declared here so `tsc` knows about them even when .dev.vars is absent.
interface Env {
  BETTER_AUTH_SECRET: string;
  NEON_URL?: string;
  NEON_APP_URL?: string;
  HYPERDRIVE?: Hyperdrive;
}

declare module "*.sql?raw" {
  const content: string;
  export default content;
}
