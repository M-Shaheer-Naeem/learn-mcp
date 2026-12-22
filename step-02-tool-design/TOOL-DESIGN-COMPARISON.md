# Bad vs. Good MCP Tool Design

This compares the deliberately bad example in [`src/bad-tool-example.ts`](src/bad-tool-example.ts) with the live notes toolset in [`src/index.ts`](src/index.ts).

| Area | Bad (`manage_data`) | Good (`list_notes`, `get_note`, `create_note`, `delete_note`) | Why it matters |
| --- | --- | --- | --- |
| **Tool name & granularity** | One vague tool `manage_data` for reads, creates, and deletes | Four focused tools, one per action | The model picks the right action on the first try; read and write stay separate (required for directory review). |
| **Description** | Empty (`""`) | Clear summary, return shape, and when to use sibling tools (`list_notes` before `get_note` / `delete_note`) | Descriptions are the model's only manual. Disambiguating siblings prevents wrong calls. |
| **Input schema** | `action: z.string()`, `payload: z.any()` | Tight Zod rules: `category` enum, regex ID (`/^note_[a-z0-9-]+$/`), length limits, integer `limit` (1–50), `.describe()` on every field | Invalid calls are rejected before your code runs, and the schema guides the model to send the right shape. |
| **Output shape** | Nothing / opaque string | Short human-readable `text` **plus** typed `outputSchema` + `structuredContent` | Models can reason over text immediately, and clients/widgets get validated JSON. |
| **Annotations** | None (host assumes worst case) | `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint` set accurately on every tool | Hosts can auto-allow safe reads and show a clear confirmation dialog before `delete_note`. |
| **Errors** | `throw new Error("failed")` | `{ isError: true, content: [...] }` naming what failed and the next step (`Call list_notes to see valid note IDs.`) | Recoverable errors turn a dead end into a self-correction instead of crashing the turn. |
