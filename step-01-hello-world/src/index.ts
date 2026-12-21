import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// Build a fresh server for this one request and register the tools on it.
// createMcpHandler calls this factory for every request, so nothing about
// one request ever leaks into another request.
function createServer() {
  const server = new McpServer({
    name: "stockroom-hello",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      description:
        "Return a friendly, one-line greeting for the named person. Use it when the user asks to be greeted by name.",
      inputSchema: {
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The person to greet, e.g. 'Stockroom'"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { name, greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current date and time in the given IANA time zone. Use it when the user asks what time it is. If no time zone is given, UTC is used.",
      inputSchema: {
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe("IANA time zone, e.g. 'Asia/Karachi' or 'America/New_York'"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();
      let formatted: string;
      try {
        formatted = new Intl.DateTimeFormat("en-CA", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // Return a clear, recoverable error when the caller passes an unknown IANA zone.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown time zone "${zone}". Use a valid IANA time zone like "UTC", "Asia/Karachi", or "America/New_York".`,
            },
          ],
        };
      }

      const text = timezone
        ? `The current time in ${zone} is ${formatted}.`
        : `The current server time (UTC) is ${formatted}.`;
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          timezone: zone,
          iso: now.toISOString(),
          formatted,
        },
      };
    },
  );

  return server;
}

// The handler is created once at module level (safe because it is stateless).
// The *server* is never created here — the factory runs per request.
const mcp = createMcpHandler(createServer);

// Object-style export: the handler's default route is /mcp, and every other
// path gets a 404. ExportedHandler and Env come from worker-configuration.d.ts.
export default {
  fetch(request, env, ctx) {
    return mcp(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
