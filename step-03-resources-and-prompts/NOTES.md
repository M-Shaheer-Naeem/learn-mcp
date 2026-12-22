Live URL: https://learn-mcp-step-03.lean-mcp-shaheer.workers.dev/mcp

# Step 03: Resources and Prompts — NOTES

Extends the Step 02 KV-backed Stockroom notes server with **resources** (`note://{id}` template, `resources/list`, `resources/read`, and `mcp.notify.resourcesChanged()` on create/delete) and one **prompt** (`summarize_notes` with optional `tag` argument).

## The three MCP primitives & who controls each

| Primitive | Controlled by | What it's for |
| --- | --- | --- |
| **Tools** (`list_notes`, `get_note`, `create_note`, `delete_note`) | **Model** | Actions and queries the model chooses to call at runtime |
| **Resources** (`note://{id}`) | **Host app / user** | Read-only data at a fixed URI that the app or user attaches as context |
| **Prompts** (`summarize_notes`) | **User** | Named message templates a person picks from a menu/slash list |

## Why `resourcesChanged()` only reaches clients on the same handler

In `createMcpHandler`, `mcp.notify.resourcesChanged()` publishes `notifications/resources/list_changed` to the handler's in-process event bus. On Cloudflare Workers, that notification only reaches clients that currently hold an open `subscriptions/listen` stream connected to **that exact Worker isolate**. Clients on other isolates (or without an open stream) won't see the push — they see the updated list the next time they call `resources/list`. That is fine for Step 03; multi-isolate live events are handled later (Step 15).

## Why MCP prompts are rarely used today (vs. Skills over MCP in Step 10)

MCP prompts are still in the spec, but **users have to manually discover and invoke them** from a client menu, and client support across chat apps is uneven. By contrast, **skills over MCP** (Step 10) are served as `skill://` resources with clear descriptions:
- **Who picks it:** Prompts are picked manually by the user; skills are loaded by the model automatically when the task matches (or by the user).
- **When it loads:** Prompts dump a fixed message template upfront; skills load progressively only when relevant, keeping context small.
- **Portability:** Skills work anywhere `resources/read` and tool calls work, making them much more reliable across Claude and ChatGPT.

## Feature review: Tool, Resource, or Prompt?

| Feature | Primitive | Why | Should it move? |
| --- | --- | --- | --- |
| `create_note`, `delete_note` | Tool | Side effects (mutating KV) | Stay tools |
| `list_notes`, `get_note` | Tool | Lets the model search/fetch notes on demand across all clients | Stay tools (keep alongside resources) |
| `note://{id}` | Resource template | Lets users/hosts attach a specific account note directly as context | Stay a resource |
| `summarize_notes` | Prompt | Ready-made weekly summary request for managers | Keep small here; in production move to a Skill (Step 10) |

## Shared KV note

This step reuses the `NOTES` Workers KV namespace (`98e459b609034c72be1607d2276c2883`) created in Step 02 so existing notes stay visible.

## Client support status (tested 2026-12-23)

- **claude.ai (`claude.png`):** Tools (`create_note`, `list_notes`, `get_note`) worked properly. In the `+` menu, no resource attachment picker or `summarize_notes` prompt menu item appeared during testing.
- **ChatGPT (`chatgpt.png`):** Tools worked properly (`Stockroom Notes-Step-03`). No resource or prompt UI menu appeared during testing.
- **MCP Inspector / automated tests / live smoke test:** All three primitives (`tools/list`, `resources/templates/list` for `note://{id}`, `resources/list`, `resources/read`, `prompts/list`, and `prompts/get` for `summarize_notes`) were verified working end to end against both the Workers test pool and the deployed `/mcp` URL. This matches the Step 03 takeaway: keep tools available for cross-client reliability and use Skills over MCP (Step 10) for reusable procedures.

## How to run and test

```powershell
npm.cmd install
npm.cmd run typecheck
npm.cmd test
npm.cmd run dev
```

To inspect resources and prompts manually:
```powershell
npx.cmd @modelcontextprotocol/inspector@latest
```
Connect to `http://localhost:8787/mcp` (or the live `/mcp` URL) using **Streamable HTTP**, then check the **Resources** and **Prompts** tabs.
