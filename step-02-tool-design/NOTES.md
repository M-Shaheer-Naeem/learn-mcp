Live URL: https://learn-mcp-step-02.lean-mcp-shaheer.workers.dev/mcp

# Step 02: Designing Good Tools — NOTES

Refactored the Step 01 demo into a stateless Stockroom **notes toolset** (`list_notes`, `get_note`, `create_note`, `delete_note`) backed by Cloudflare Workers KV (`NOTES`).

## Why Workers KV instead of memory?

Cloudflare Workers run across many global isolates and may restart or scale down at any time. A `Map` or array in module memory disappears on restart and differs between isolates, so a note created in one call could be missing in the next. Workers KV gives every copy of the Worker the same shared key-value store (eventually consistent, fine for notes; business records move to Neon Postgres in Step 05).

## Bad vs. good tool design

See [`TOOL-DESIGN-COMPARISON.md`](TOOL-DESIGN-COMPARISON.md) and the unregistered [`src/bad-tool-example.ts`](src/bad-tool-example.ts).

## How to run and test locally

From `step-02-tool-design/`:

```powershell
npm.cmd install
npm.cmd run typecheck
npm.cmd test
npm.cmd run dev
```

*(Local dev and tests use Miniflare's simulated KV automatically—no real KV ID required until you deploy.)*

## Manual Cloudflare KV setup (required before deploy)

1. Inside `step-02-tool-design/`, create the namespace:
   ```powershell
   npx.cmd wrangler kv namespace create NOTES
   ```
2. Copy the `id` Wrangler prints into `step-02-tool-design/wrangler.jsonc` under `kv_namespaces[0].id` (replacing `"00000000000000000000000000000000"`).
3. Deploy:
   ```powershell
   npm.cmd run deploy
   ```

## Five prompts to test tool selection in Claude and ChatGPT

1. *"Save a follow-up note titled 'Karachi Foods price list': called Ali, wants updated prices on Friday."* → expects **`create_note`** (`category: "followup"`)
2. *"List all my follow-up notes."* → expects **`list_notes`** (`category: "followup"`)
3. *"Open the full text of that Karachi Foods note."* → expects **`get_note`**
4. *"Show me the note with ID `note_does-not-exist`."* → expects **`get_note`** returning a recoverable error pointing to `list_notes`
5. *"Delete the Karachi Foods price list note."* → expects **`delete_note`** (host should prompt for confirmation because `destructiveHint: true`)
