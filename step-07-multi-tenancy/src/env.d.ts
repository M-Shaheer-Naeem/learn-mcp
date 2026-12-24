// Secrets and optional enterprise bindings.
// Declared here so `tsc` knows about them even when .dev.vars is absent.
interface Env {
  BETTER_AUTH_SECRET: string;
  NEON_URL?: string;
  NEON_APP_URL?: string;
  NEON_ENTERPRISE_URL?: string;
  HYPERDRIVE?: Hyperdrive;
  ENTERPRISE_HYPERDRIVE?: Hyperdrive;
  SETTINGS_KV: KVNamespace;
}

declare module "*.sql?raw" {
  const content: string;
  export default content;
}
