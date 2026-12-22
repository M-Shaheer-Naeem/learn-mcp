import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * DELIBERATELY BAD TOOL EXAMPLE — DO NOT REGISTER ON THE LIVE SERVER.
 *
 * Kept only for the Step 02 before/after comparison in TOOL-DESIGN-COMPARISON.md.
 * Problems baked into this definition:
 *  - Vague name (`manage_data`) hides whether it reads, creates, or deletes.
 *  - Empty description gives the model zero guidance on when to call it.
 *  - Loose schema (`action: z.string()`, `payload: z.any()`) lets invalid calls through.
 *  - No annotations, so hosts assume worst-case permissions and cannot warn properly.
 *  - No structured output or recoverable error message.
 *  - Mixes read and write/delete operations in one tool (rejected by directory review).
 */
export function registerBadToolExample(server: McpServer) {
  server.registerTool(
    "manage_data",
    {
      description: "",
      inputSchema: {
        action: z.string(),
        // Intentionally loose `any` to demonstrate a bad schema.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        payload: z.any().optional(),
      },
    },
    async () => {
      throw new Error("failed");
    },
  );
}
