import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const NOTE_CATEGORIES = ["general", "customer", "followup", "order"] as const;
type NoteCategory = (typeof NOTE_CATEGORIES)[number];

const NOTE_ID_PREFIX = "note_";
const NOTE_KEY_PREFIX = "note:";
const MAX_LIST_LIMIT = 50;

const NoteIdSchema = z
  .string()
  .trim()
  .regex(/^note_[a-z0-9-]+$/, "Expected a note ID starting with 'note_'.")
  .describe("The note ID returned by create_note or list_notes (e.g. 'note_550e8400-...').");

const NoteCategorySchema = z
  .enum(NOTE_CATEGORIES)
  .describe("Category: 'general', 'customer', 'followup', or 'order'.");

interface StoredNote {
  id: string;
  title: string;
  body: string;
  category: NoteCategory;
  createdAt: string;
}

// Per-request binding container so concurrent requests never share `env`.
const envStorage = new AsyncLocalStorage<Env>();

function getNotesKv(): KVNamespace {
  const env = envStorage.getStore();
  if (!env) {
    throw new Error("Request environment is unavailable outside fetch handler.");
  }
  return env.NOTES;
}

function noteKey(id: string): string {
  return `${NOTE_KEY_PREFIX}${id}`;
}

function noteUri(id: string): string {
  return `note://${id}`;
}

function isStoredNote(value: unknown): value is StoredNote {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.title === "string" &&
    typeof candidate.body === "string" &&
    typeof candidate.category === "string" &&
    NOTE_CATEGORIES.includes(candidate.category as NoteCategory) &&
    typeof candidate.createdAt === "string"
  );
}

async function loadAllNotes(kv: KVNamespace): Promise<StoredNote[]> {
  const listed = await kv.list({ prefix: NOTE_KEY_PREFIX, limit: 1000 });
  const rawNotes = await Promise.all(
    listed.keys.map((entry) => kv.get(entry.name, "json")),
  );
  return rawNotes
    .filter(isStoredNote)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function formatNoteText(note: StoredNote): string {
  return `${note.title} [${note.category}] (id: ${note.id})\nCreated: ${note.createdAt}\n\n${note.body}`;
}

// Build a fresh McpServer on every request so no request state ever leaks
// across concurrent calls. Notes live in Workers KV (NOTES).
function createServer() {
  const server = new McpServer({
    name: "stockroom-notes",
    version: "0.3.0",
  });

  // --- Tools (model-controlled) ---

  server.registerTool(
    "list_notes",
    {
      description:
        "List saved account notes (id, title, category, createdAt), newest first. " +
        "Optionally filter by category. Returns summaries only—use get_note with " +
        "a note ID to read the full body.",
      inputSchema: {
        category: NoteCategorySchema.optional().describe(
          "Optional category filter ('general', 'customer', 'followup', or 'order'). Omit to list all notes.",
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIST_LIMIT)
          .default(20)
          .describe(`Maximum number of notes to return (1 to ${MAX_LIST_LIMIT}, default 20).`),
      },
      outputSchema: {
        count: z.number().int().min(0),
        totalMatched: z.number().int().min(0),
        truncated: z.boolean(),
        notes: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            category: NoteCategorySchema,
            createdAt: z.string(),
          }),
        ),
      },
      annotations: {
        title: "List Notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ category, limit }) => {
      const kv = getNotesKv();
      const allNotes = await loadAllNotes(kv);
      const matched = allNotes.filter((note) =>
        category ? note.category === category : true,
      );

      const page = matched.slice(0, limit).map(({ id, title, category: cat, createdAt }) => ({
        id,
        title,
        category: cat,
        createdAt,
      }));
      const truncated = matched.length > page.length;

      const structured = {
        count: page.length,
        totalMatched: matched.length,
        truncated,
        notes: page,
      };

      let text: string;
      if (page.length === 0) {
        text = category
          ? `No notes found in category "${category}". Call list_notes without a filter or create one with create_note.`
          : "No notes saved yet. Use create_note to add the first account note.";
      } else {
        const lines = page.map(
          (n) => `- ${n.title} [${n.category}] (id: ${n.id}, uri: ${noteUri(n.id)}, created: ${n.createdAt})`,
        );
        const tail = truncated
          ? `\nShowing ${page.length} of ${matched.length} matching notes. Narrow by category or increase limit (max ${MAX_LIST_LIMIT}).`
          : "";
        text = `Found ${page.length} note${page.length === 1 ? "" : "s"}:\n${lines.join("\n")}${tail}`;
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: structured,
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      description:
        "Fetch the full details and body of one saved note by its ID. " +
        "If you do not know the note ID, call list_notes first.",
      inputSchema: {
        id: NoteIdSchema,
      },
      outputSchema: {
        id: z.string(),
        title: z.string(),
        body: z.string(),
        category: NoteCategorySchema,
        createdAt: z.string(),
      },
      annotations: {
        title: "Get Note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ id }) => {
      const kv = getNotesKv();
      const raw = await kv.get(noteKey(id), "json");

      if (!isStoredNote(raw)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Note "${id}" was not found. Call list_notes to see valid note IDs.`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: formatNoteText(raw) }],
        structuredContent: raw,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      description:
        "Save a new account note to Workers KV and return its generated ID and note:// URI. " +
        "Use this for recording customer calls, follow-ups, or order context. " +
        "Does not update or delete existing notes.",
      inputSchema: {
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe("Short title summarizing the note (1–120 characters)."),
        body: z
          .string()
          .trim()
          .min(1)
          .max(4000)
          .describe("Full note text (1–4000 characters), e.g. call summary and next action."),
        category: NoteCategorySchema.default("general").describe(
          "Category for filtering later: 'general', 'customer', 'followup', or 'order'. Defaults to 'general'.",
        ),
      },
      outputSchema: {
        id: z.string(),
        title: z.string(),
        body: z.string(),
        category: NoteCategorySchema,
        createdAt: z.string(),
      },
      annotations: {
        title: "Create Note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ title, body, category }) => {
      const kv = getNotesKv();
      const note: StoredNote = {
        id: `${NOTE_ID_PREFIX}${crypto.randomUUID()}`,
        title,
        body,
        category,
        createdAt: new Date().toISOString(),
      };

      await kv.put(noteKey(note.id), JSON.stringify(note));
      // Notify any client with an open subscriptions/listen stream on this handler.
      mcp.notify.resourcesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Created note "${note.title}" [${note.category}] with id ${note.id} (${noteUri(note.id)}).`,
          },
        ],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      description:
        "Permanently delete a saved note by its ID. " +
        "This cannot be undone. Confirm the note ID with list_notes or get_note before deleting.",
      inputSchema: {
        id: NoteIdSchema,
      },
      outputSchema: {
        deleted: z.boolean(),
        id: z.string(),
        title: z.string(),
      },
      annotations: {
        title: "Delete Note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ id }) => {
      const kv = getNotesKv();
      const existing = await kv.get(noteKey(id), "json");

      if (!isStoredNote(existing)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Cannot delete: note "${id}" was not found. Call list_notes to see valid note IDs.`,
            },
          ],
        };
      }

      await kv.delete(noteKey(id));
      // Notify any client with an open subscriptions/listen stream on this handler.
      mcp.notify.resourcesChanged();

      const structured = {
        deleted: true,
        id: existing.id,
        title: existing.title,
      };

      return {
        content: [
          {
            type: "text",
            text: `Deleted note "${existing.title}" (id: ${existing.id}).`,
          },
        ],
        structuredContent: structured,
      };
    },
  );

  // --- Resources (host/user-controlled) ---

  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const kv = getNotesKv();
      const notes = await loadAllNotes(kv);
      return {
        resources: notes.map((note) => ({
          uri: noteUri(note.id),
          name: note.title,
          description: `[${note.category}] Saved ${note.createdAt}`,
          mimeType: "text/plain",
        })),
      };
    },
  });

  server.registerResource(
    "note",
    noteTemplate,
    {
      title: "Account Note",
      description: "A saved Stockroom account note, addressed as note://{id}.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const id = (rawId ?? "").trim();

      if (!/^note_[a-z0-9-]+$/.test(id)) {
        throw new Error(`Invalid note resource URI "${uri.href}". Expected note://note_<id>.`);
      }

      const kv = getNotesKv();
      const note = await kv.get(noteKey(id), "json");
      if (!isStoredNote(note)) {
        throw new Error(`Note "${id}" not found. Read resources/list or call list_notes to see valid IDs.`);
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: formatNoteText(note),
          },
        ],
      };
    },
  );

  // --- Prompts (user-controlled) ---

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Notes",
      description:
        "Summarize saved Stockroom account notes and highlight follow-ups, optionally filtered by tag/category.",
      argsSchema: {
        tag: z
          .string()
          .optional()
          .describe("Optional category tag filter: 'general', 'customer', 'followup', or 'order'."),
      },
    },
    ({ tag }) => {
      const trimmed = tag?.trim();
      const validTag =
        trimmed && NOTE_CATEGORIES.includes(trimmed as NoteCategory)
          ? (trimmed as NoteCategory)
          : undefined;

      const filterClause = validTag
        ? `filtered to category "${validTag}"`
        : "across all categories";

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Please summarize my Stockroom account notes ${filterClause}. ` +
                `Use list_notes${validTag ? ` with category "${validTag}"` : ""} to find the notes, ` +
                `then read the full text using get_note or the matching note://{id} resource. ` +
                `Group key takeaways by customer, list any pending follow-ups with dates, ` +
                `and note if there are no matching notes.`,
            },
          },
        ],
      };
    },
  );

  return server;
}

// Created once at module level because the handler itself is stateless.
// Note: notify.resourcesChanged() only reaches clients with an open
// subscriptions/listen stream connected to THIS Worker isolate.
const mcp = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return envStorage.run(env, () => mcp(request, env, ctx));
  },
} satisfies ExportedHandler<Env>;
