import { AsyncLocalStorage } from "node:async_hooks";
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import {
  type CallerContext,
  createAuth,
  getCanonicalResource,
  getDefaultOrgForUser,
  getMembership,
  listCompanyMembers,
} from "./auth";
import { renderConsentPage, renderHomePage, renderSignInPage } from "./pages";

const NOTE_CATEGORIES = ["general", "customer", "followup", "order"] as const;
type NoteCategory = (typeof NOTE_CATEGORIES)[number];

const NOTE_ID_PREFIX = "note_";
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
  orgId: string;
  userId: string;
  title: string;
  body: string;
  category: NoteCategory;
  createdAt: string;
}

interface RequestStore {
  env: Env;
  caller: CallerContext;
}

// Per-request binding + verified caller context so concurrent requests never share state.
const requestStorage = new AsyncLocalStorage<RequestStore>();

function getStore(): RequestStore {
  const store = requestStorage.getStore();
  if (!store) {
    throw new Error("Request context is unavailable outside protected /mcp handler.");
  }
  return store;
}

function userNotePrefix(caller: CallerContext): string {
  return `org:${caller.orgId}:user:${caller.userId}:note:`;
}

function userNoteKey(caller: CallerContext, id: string): string {
  return `${userNotePrefix(caller)}${id}`;
}

function noteUri(id: string): string {
  return `note://${id}`;
}

function isStoredNote(value: unknown): value is StoredNote {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.orgId === "string" &&
    typeof candidate.userId === "string" &&
    typeof candidate.title === "string" &&
    typeof candidate.body === "string" &&
    typeof candidate.category === "string" &&
    NOTE_CATEGORIES.includes(candidate.category as NoteCategory) &&
    typeof candidate.createdAt === "string"
  );
}

async function loadCallerNotes(
  kv: KVNamespace,
  caller: CallerContext,
): Promise<StoredNote[]> {
  const prefix = userNotePrefix(caller);
  const listed = await kv.list({ prefix, limit: 1000 });
  const rawNotes = await Promise.all(
    listed.keys.map((entry) => kv.get(entry.name, "json")),
  );
  return rawNotes
    .filter(isStoredNote)
    .filter((n) => n.orgId === caller.orgId && n.userId === caller.userId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function formatNoteText(note: StoredNote): string {
  return `${note.title} [${note.category}] (id: ${note.id})\nCreated: ${note.createdAt}\n\n${note.body}`;
}

// Build a fresh McpServer on every request. No tool ever accepts orgId or userId
// as input — identity comes strictly from the verified OAuth token + live D1 membership check.
function createServer() {
  const server = new McpServer({
    name: "stockroom-notes",
    version: "0.4.0",
  });

  // --- Tools (model-controlled) ---

  server.registerTool(
    "list_notes",
    {
      description:
        "List your own saved account notes (id, title, category, createdAt), newest first. " +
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
      const { env, caller } = getStore();
      const allNotes = await loadCallerNotes(env.NOTES, caller);
      const matched = allNotes.filter((note) =>
        category ? note.category === category : true,
      );

      const page = matched
        .slice(0, limit)
        .map(({ id, title, category: cat, createdAt }) => ({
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
          : "No notes saved yet. Use create_note to add your first account note.";
      } else {
        const lines = page.map(
          (n) =>
            `- ${n.title} [${n.category}] (id: ${n.id}, uri: ${noteUri(n.id)}, created: ${n.createdAt})`,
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
        "Fetch the full details and body of one of your saved notes by its ID. " +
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
      const { env, caller } = getStore();
      const raw = await env.NOTES.get(userNoteKey(caller, id), "json");

      if (!isStoredNote(raw) || raw.orgId !== caller.orgId || raw.userId !== caller.userId) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Note "${id}" was not found. Call list_notes to see your valid note IDs.`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: formatNoteText(raw) }],
        structuredContent: {
          id: raw.id,
          title: raw.title,
          body: raw.body,
          category: raw.category,
          createdAt: raw.createdAt,
        },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      description:
        "Save a new private account note for the signed-in user and return its generated ID and note:// URI. " +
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
      const { env, caller } = getStore();
      const note: StoredNote = {
        id: `${NOTE_ID_PREFIX}${crypto.randomUUID()}`,
        orgId: caller.orgId,
        userId: caller.userId,
        title,
        body,
        category,
        createdAt: new Date().toISOString(),
      };

      await env.NOTES.put(userNoteKey(caller, note.id), JSON.stringify(note));
      mcp.notify.resourcesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Created note "${note.title}" [${note.category}] with id ${note.id} (${noteUri(note.id)}).`,
          },
        ],
        structuredContent: {
          id: note.id,
          title: note.title,
          body: note.body,
          category: note.category,
          createdAt: note.createdAt,
        },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      description:
        "Permanently delete one of your saved notes by its ID. " +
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
      const { env, caller } = getStore();
      const key = userNoteKey(caller, id);
      const existing = await env.NOTES.get(key, "json");

      if (
        !isStoredNote(existing) ||
        existing.orgId !== caller.orgId ||
        existing.userId !== caller.userId
      ) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Cannot delete: note "${id}" was not found. Call list_notes to see your valid note IDs.`,
            },
          ],
        };
      }

      await env.NOTES.delete(key);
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

  server.registerTool(
    "list_company_members",
    {
      description:
        "Admin-only tool that lists the members and roles in the signed-in user's company (tenant). " +
        "Members without the 'admin' or 'owner' role receive a 403 forbidden error.",
      inputSchema: {},
      outputSchema: {
        organizationId: z.string(),
        count: z.number().int().min(0),
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.enum(["owner", "admin", "member"]),
            joinedAt: z.string(),
          }),
        ),
      },
      annotations: {
        title: "List Company Members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const { env, caller } = getStore();
      if (caller.role !== "admin" && caller.role !== "owner") {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: `403 Forbidden: list_company_members requires the 'admin' or 'owner' role. Your current role is '${caller.role}'.`,
            },
          ],
        };
      }

      const members = await listCompanyMembers(env.AUTH_DB, caller.orgId);
      const lines = members.map((m) => `- ${m.name} <${m.email}> [${m.role}]`);
      return {
        content: [
          {
            type: "text" as const,
            text: `Company members (${members.length}):\n${lines.join("\n")}`,
          },
        ],
        structuredContent: {
          organizationId: caller.orgId,
          count: members.length,
          members,
        },
      };
    },
  );

  // --- Resources (host/user-controlled, strictly scoped to caller) ---

  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const { env, caller } = getStore();
      const notes = await loadCallerNotes(env.NOTES, caller);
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
      description: "A private Stockroom account note owned by the signed-in user.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const id = (rawId ?? "").trim();

      if (!/^note_[a-z0-9-]+$/.test(id)) {
        throw new Error(`Invalid note resource URI "${uri.href}". Expected note://note_<id>.`);
      }

      const { env, caller } = getStore();
      const note = await env.NOTES.get(userNoteKey(caller, id), "json");
      if (!isStoredNote(note) || note.orgId !== caller.orgId || note.userId !== caller.userId) {
        throw new Error(
          `Note "${id}" not found. Read resources/list or call list_notes to see your valid IDs.`,
        );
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
        "Summarize your saved Stockroom account notes and highlight follow-ups, optionally filtered by tag/category.",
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

const mcp = createMcpHandler(createServer);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = url.origin;
    const path = url.pathname;

    if (path === "/") {
      return renderHomePage(origin);
    }
    if (path === "/sign-in") {
      return renderSignInPage();
    }
    if (path === "/consent") {
      return renderConsentPage(url.searchParams);
    }

    const auth = createAuth(env, origin);

    // Some MCP clients probe /.well-known/oauth-authorization-server at the root
    // even when Better Auth mounts its OAuth endpoints under /api/auth.
    if (path === "/.well-known/oauth-authorization-server") {
      const rewritten = new URL("/api/auth/.well-known/oauth-authorization-server", origin);
      return auth.handler(new Request(rewritten.toString(), request));
    }

    // OAuth discovery metadata, JWKS, DCR, sign-in/sign-up, authorize, token, consent.
    if (
      path.startsWith("/api/auth/") ||
      path.startsWith("/.well-known/") ||
      path === "/jwks"
    ) {
      return auth.handler(request);
    }

    // Protected MCP endpoint: verifies bearer JWT signature, issuer, RFC 8707 audience,
    // and expiry; returns 401 with RFC 9728 WWW-Authenticate discovery header if invalid.
    if (path === "/mcp") {
      const resource = getCanonicalResource(origin);
      const protectedHandler = requireMcpAuth(
        auth,
        async (req, claims) => {
          const userId = typeof claims.sub === "string" ? claims.sub : "";
          if (!userId) {
            return new Response(
              JSON.stringify({ error: "invalid_token", error_description: "Missing subject claim." }),
              { status: 401, headers: { "content-type": "application/json" } },
            );
          }

          const tokenOrgId =
            typeof claims.org_id === "string" && claims.org_id.length > 0
              ? claims.org_id
              : await getDefaultOrgForUser(env.AUTH_DB, userId);

          if (!tokenOrgId) {
            return new Response(
              JSON.stringify({
                error: "forbidden",
                error_description: "User does not belong to any company workspace.",
              }),
              { status: 403, headers: { "content-type": "application/json" } },
            );
          }

          // Re-check membership and role against D1 on EVERY request so removal
          // or demotion takes effect immediately.
          const membership = await getMembership(env.AUTH_DB, userId, tokenOrgId);
          if (!membership) {
            return new Response(
              JSON.stringify({
                error: "forbidden",
                error_description: "Membership in this company workspace has been revoked.",
              }),
              { status: 403, headers: { "content-type": "application/json" } },
            );
          }

          const caller: CallerContext = {
            userId,
            orgId: tokenOrgId,
            role: membership.role,
            email: typeof claims.email === "string" ? claims.email : undefined,
          };

          return requestStorage.run({ env, caller }, () => mcp(req, env, ctx));
        },
        {
          resource,
          issuer: `${origin}/api/auth`,
        },
      );

      return protectedHandler(request);
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
