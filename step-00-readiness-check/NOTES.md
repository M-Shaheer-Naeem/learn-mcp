# Step 00: Readiness Check — NOTES

My results for the step 00 readiness check. Tool versions below; one row per check in
`step-00-readiness-check/README.md`.

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | v24.19.0 |
| npm | 12.2.2 |
| git | 2.56.0.windows.4 |
| wrangler (via `npx`) | 4.169.1 |

Node.js is version 24 or later, so it meets the bootcamp minimum.

## Checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Passed | — |
| 2. The terminal | Passed | — |
| 3. Reading TypeScript | Passed | — |
| 4. HTTP, JSON and APIs | Passed | — |
| 5. SQL basics | Passed | — |
| 6. Keeping secrets safe | Passed | — |
| 7. Working with Claude in a Claude project | Passed | — |

## Local verification (2026-12-22)

- **Check 2 (Terminal & env vars):** Setting `$env:STOCKROOM_ENV = "dev"` prints `dev` in the same PowerShell session, and prints nothing in a new shell because environment variables set this way live only in that shell process.
- **Check 3 (Reading TypeScript):**
  1. `checkStock({ sku: "A-1", quantity: 2.5 }, url)` returns `{ ok: false, message: "sku and a positive whole quantity are required" }` because `z.number().int().positive()` rejects `2.5` before `fetch` runs.
  2. `await` waits for the `Promise` returned by `fetch` to resolve to a `Response` before checking `res.ok`.
  3. On HTTP `404`, `res.ok` is `false`, so it returns `{ ok: false, message: "Stock service answered 404" }`.
- **Check 4 (HTTP, JSON & APIs):** `curl.exe -sS -i https://api.github.com/repos/panaversity/learn-mcp` returned `HTTP/1.1 200 OK`, `Content-Type: application/json; charset=utf-8`, and `"default_branch": "main"`. A missing repo returns `404 Not Found`.
- **Check 5 (SQL basics):** The query returns one row: `Karachi Foods | 500`. `WHERE o.total > 100` filters out Lahore Traders' order (`50`) before `GROUP BY`; `orders.customer_id` is a foreign key referencing `customers.id`.
- **Check 6 (Keeping secrets safe):** Root `.gitignore` excludes `.dev.vars`, `.dev.vars.*` (except `!.dev.vars.example`), `.env`, and `.env.*` (except `!.env.example`). Locally, a Worker reads `NEON_URL` from `.dev.vars`; in production, it is set with `wrangler secret put NEON_URL`. If a real key is pushed to a public fork, **rotate it first** (create a new key and revoke the old one).
- **Check 7 (Skills in repo):** Three vendored skills are present in `.claude/skills/`:
  - `build-mcp-server`: Entry point for deployment model (remote HTTP, MCPB, local stdio), tool design, auth, and references (note: use `createMcpHandler`, not the deprecated `McpAgent` in its Cloudflare reference).
  - `build-mcp-app`: Builds interactive `ui://` widgets (`@modelcontextprotocol/ext-apps`) rendered in host iframes.
  - `build-mcpb`: Packages local stdio MCP servers with their runtime as `.mcpb` bundles (rarely used here).

> Note on Windows PowerShell: `npm.ps1` / `npx.ps1` are blocked by the system execution policy, so use `npm.cmd` / `npx.cmd` in PowerShell (or run them from Command Prompt / Git Bash).

## What I learned from the linked readings

From [The AI Agent Factory](https://agentfactory.panaversity.org/) (chapters 12–19 and Field Guide F0, F1, F6):

1. **Git through the agent (Ch. 15.1–15.2):** Git only protects what is *committed*; uncommitted edits and untracked files can be lost. Read diffs with scope first (`git diff --stat main...HEAD`, three-dot diff compares against where the branch started). Always pause before destructive commands that rewrite history or discard work: `git reset --hard`, `git checkout -- .` / `git restore .`, `git clean`, and `git push --force`.
2. **From chat to coding agent, permissions, and sessions (Ch. 12.1–12.8):** A coding agent runs a loop (*task → read → plan → act → observe → repeat*) scoped to a workspace folder. Less human supervision requires tighter permission rules. Multi-session work splits into **subagents** (isolated helper returning a summary), **threads** (full child sessions with a brief), and **side chats** (read-only context questions). Across AI vendors (Claude vs. ChatGPT), UI labels differ but the underlying jobs (context, execution, files, history) are the same.
3. **You read, the agent writes (Ch. 13–14):** The developer's job is to predict, read types/signatures, review diffs, and catch mistakes before running. Runtime schemas (like Zod's `safeParse`) validate untrusted external inputs (tool args, API responses) before code runs. `async`/`await` matters because agent servers spend most of their time waiting on network/DB/API calls.
4. **JSON, REST APIs & Bearer auth (Ch. 14.7):** Requests have a method, URL, headers, and body; responses return status codes (`200`/`201` ok, `401` missing/invalid auth, `404` not found, `403`/`429`/`503` retry or fail safely). `Authorization: Bearer <TOKEN>` identifies the caller in the header—never hardcode keys in source or prompts.
5. **SQL & tenant isolation (Ch. 19.2–19.3):** Relational data lives in tables of rows with primary keys and foreign keys. Multi-tenant systems pair `org_id` / `tenant_id` with Postgres **Row-Level Security (RLS)** so the database itself blocks cross-tenant reads/writes even if application code forgets a filter.
6. **Secrets & securing remote servers (Ch. 17.8, Field Guide F0/F1/F6):** Keep local keys in git-ignored files (`.dev.vars`, `.secrets/`), trim ambient environment variables passed to agents, validate `Origin` and bearer tokens on remote MCP servers, and keep separate dev/staging/production secrets via platform secret managers (`wrangler secret put`).
7. **Skills & human-in-the-loop (Ch. 16.1):** A skill can be started automatically by the agent or manually by the user (`/name`). Read-only/reporting skills may be auto-invoked; **acting skills** (spending money, sending messages, modifying external state) should require manual user invocation (`disable-model-invocation: true`) so a human stays in control.

### Outside-the-book docs linked in Step 00

- **[GitHub Desktop docs](https://docs.github.com/en/desktop/adding-and-cloning-repositories/cloning-and-forking-repositories-from-github-desktop) (cloning, reviewing, tags):** Forking creates a server-side copy under your account; cloning brings it to your machine. In GitHub Desktop, inspect line-by-line diffs in **Changes** before committing, and create/push tags (like `step-00-done`) from the **History** tab.
- **[GitHub: Removing sensitive data](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository):** Deleting a leaked secret in a new commit isn't enough because it stays in Git history. **Always revoke/rotate the secret first.** If history must also be scrubbed, use `git-filter-repo` (note that rewriting history changes commit hashes and breaks collaborators' clones).
- **[Cloudflare: Install and update Wrangler](https://developers.cloudflare.com/workers/wrangler/install-and-update/):** Install Wrangler locally per project (`npm i -D wrangler@latest`) rather than globally, and check the version with `npx wrangler --version` (or `npx.cmd` in Windows PowerShell).
- **[Anthropic: Projects redesigned](https://claude.com/resources/articles/projects-redesigned):** Projects now have a **coordinator** (main ongoing conversation that plans, delegates, and reviews) and parallel **threads** (isolated worker sessions sharing the project's instructions, files, and memory).
- **[Anthropic: Use skills in Claude](https://support.claude.com/en/articles/12512180-use-skills-in-claude):** Enable code execution/file creation under **Settings → Capabilities** (or org settings on Team/Enterprise), then add custom skills (a folder with `SKILL.md` zipped) or install plugins under **Customize → Skills / Plugins**.
