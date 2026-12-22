Live URL: https://learn-mcp-step-04.lean-mcp-shaheer.workers.dev/mcp
Defence Video: https://youtu.be/BBfziOAzq7w

# Step 04: Adding Authorization with Better Auth and D1 — NOTES

Protects the Stockroom notes MCP server with **OAuth 2.1** via **Better Auth (`1.7.31`)**, **`@better-auth/mcp`**, the **`organization` plugin** (companies & roles), and **Cloudflare D1 (`AUTH_DB`)**.

## How auth & tenant isolation work

- **Authentication & discovery:** Unauthenticated requests to `/mcp` return `401 Unauthorized` with an RFC 9728 `WWW-Authenticate: Bearer resource_metadata=...` header pointing to `/.well-known/oauth-protected-resource/mcp`. Clients discover OAuth endpoints at `/.well-known/oauth-authorization-server`.
- **Signing & verification:** Better Auth's `jwt` plugin signs access tokens bound to the canonical `/mcp` resource (RFC 8707 audience) and publishes public keys at `/jwks`. `requireMcpAuth` checks signature, issuer, audience, and expiry on every `/mcp` request.
- **Personal company on first sign-up:** A Better Auth `databaseHooks.user.create.after` hook creates a personal workspace in `organization` and adds the user to `member` with role `owner` (admin-level).
- **Live membership & role checks:** On every `/mcp` request, the Worker reads `userId` (`claims.sub`) and `orgId` (`claims.org_id` or default org) from the verified token — **never from tool input** — and re-queries D1's `member` table. Removal or demotion takes effect on the very next call.
- **Per-user & per-company KV scoping:** Every note key is prefixed with `org:<orgId>:user:<userId>:note:<noteId>`. `list_notes`, `get_note`, `delete_note`, and `note://{id}` only touch that exact prefix.
- **Role-gated tool:** `list_company_members` checks `caller.role` and returns a clear `403 Forbidden` recoverable error for `member` users.

## Client registration: CIMD vs. DCR

- The MCP `2026-07-28` spec prefers **Client ID Metadata Documents (CIMD)** over Dynamic Client Registration (DCR).
- This Worker enables **DCR** (`allowDynamicClientRegistration: true`, `allowUnauthenticatedClientRegistration: true`), which the spec still allows as a fallback, because `@better-auth/cimd` requires a Node-socket DNS-pinning transport to defend against SSRF/redirects that standard Workers `fetch` does not expose.
- Both Claude.ai and ChatGPT support DCR when connecting to this server.

## Security review summary

- **Secrets:** `BETTER_AUTH_SECRET` lives in `.dev.vars` locally (git-ignored) and is set with `npx.cmd wrangler secret put BETTER_AUTH_SECRET` in production. Only `.dev.vars.example` is committed.
- **Token audience:** `requireMcpAuth` enforces RFC 8707 audience (`resource: <origin>/mcp`), rejecting tokens minted for any other service.
- **No client-supplied tenant IDs:** No tool, resource, or prompt accepts `orgId` or `userId`.
- **HTML escaping:** `/sign-in`, `/consent`, and `/` escape all dynamic values before rendering.

## Optional: SSO (`@better-auth/sso`) & Enterprise-Managed Authorization (ID-JAG)

- **SSO (`@better-auth/sso`):** Lets a customer company register its own OIDC or SAML identity provider (Okta, Microsoft Entra ID, etc.). SSO proves *who* the person is; this server's `member` table and role checks still decide *what* they may do.
- **Enterprise-Managed Authorization (EMA):** An official MCP extension built around **ID-JAG (Identity Assertion JWT Authorization Grant)**. Instead of each employee clicking a consent screen, the company's IdP evaluates central access policy and hands the AI client a signed ID-JAG, which our auth server verifies (against the IdP's published JWKS, issuer, audience, and expiry), maps to an existing user and company, and exchanges for our own access token.

## Manual setup before deploy

1. Create the D1 database:
   ```powershell
   npx.cmd wrangler d1 create learn-mcp-step-04-auth
   ```
   Copy its `database_id` into `step-04-auth/wrangler.jsonc`.
2. Apply the migration to remote D1:
   ```powershell
   npx.cmd wrangler d1 migrations apply learn-mcp-step-04-auth --remote
   ```
3. Set a strong random secret:
   ```powershell
   npx.cmd wrangler secret put BETTER_AUTH_SECRET
   ```
4. Deploy:
   ```powershell
   npm.cmd run deploy
   ```

## Local dev & testing

```powershell
Copy-Item .dev.vars.example .dev.vars   # set a random 32+ char BETTER_AUTH_SECRET
npm.cmd run typecheck
npm.cmd test
npm.cmd run dev
```

## Milestone Project Defence (required for Step 04)

Record a short screen video (up to 5 minutes, unlisted YouTube / Loom / Google Drive) covering:
1. Live demo signing in and using your own notes in Claude or ChatGPT.
2. One tool end to end (`create_note` or `list_company_members`) from schema → token check → D1 membership check → KV key → response.
3. One tenant-isolation decision (`org:<orgId>:user:<userId>:note:<noteId>` + live D1 membership re-check, proven by `test/auth.test.ts`).
4. One change or fix you made during building.
