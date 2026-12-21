Live URL: https://learn-mcp-step-01.lean-mcp-shaheer.workers.dev/mcp

# Step 01: Hello World — NOTES

Minimal stateless remote MCP server on Cloudflare Workers (`learn-mcp-step-01`) exposing `greet` and `get_time` at `/mcp` using `createMcpHandler` (`agents/mcp/server`) and MCP SDK v2 (`@modelcontextprotocol/server`).

## How to run locally

From `step-01-hello-world/`:

```powershell
npm.cmd install
npm.cmd run dev
```

*(In Command Prompt or Git Bash you can use `npm` / `npx` directly. On Windows PowerShell, `npm.cmd` / `npx.cmd` bypasses the `.ps1` execution-policy block.)*

## How to test

1. **Type-check:** `npm.cmd run typecheck` (runs `wrangler types && tsc`).
2. **Automated Workers runtime tests:** `npm.cmd test` (runs 20 concurrent `greet` calls plus `tools/list` and `get_time` checks inside the real Workers runtime via `@cloudflare/vitest-pool-workers`).
3. **MCP Inspector (manual):** While `npm.cmd run dev` is running, open another terminal and run:
   ```powershell
   npx.cmd @modelcontextprotocol/inspector@latest
   ```
   Choose **Streamable HTTP**, enter `http://localhost:8787/mcp`, connect, list tools, and call `greet` and `get_time`.

## Why the `McpServer` is created inside the factory

`createMcpHandler(createServer)` is created once at module level because the handler itself is stateless. The `createServer()` factory runs **per request**, building a fresh `McpServer` every time. If a single `McpServer` were created at module scope and shared across concurrent requests, request-scoped state, transports, auth context, or tool registrations added in later steps could collide or leak between users and tenants.

## How to deploy

```powershell
npx.cmd wrangler login
npm.cmd run deploy
```

Wrangler prints your live Worker URL:

```text
https://learn-mcp-step-01.<your-subdomain>.workers.dev
```

Your MCP endpoint URL for Claude and ChatGPT is that URL with `/mcp` at the end:

```text
https://learn-mcp-step-01.<your-subdomain>.workers.dev/mcp
```
