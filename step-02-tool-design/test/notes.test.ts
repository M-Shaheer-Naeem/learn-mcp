import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
    tools?: Array<{
      name: string;
      annotations?: {
        title?: string;
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
      };
    }>;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: {
    code: number;
    message: string;
  };
}

async function callMcp(body: Record<string, unknown>): Promise<{
  status: number;
  payload: JsonRpcResponse;
}> {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });

  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from /mcp: ${raw}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  let payload: JsonRpcResponse;

  if (contentType.includes("text/event-stream")) {
    const dataLine = raw
      .split(/\r?\n/)
      .filter((line: string) => line.startsWith("data:"))
      .map((line: string) => line.slice(5).trim())
      .filter(Boolean)
      .at(-1);
    if (!dataLine) {
      throw new Error(`No data line in SSE response: ${raw}`);
    }
    payload = JSON.parse(dataLine) as JsonRpcResponse;
  } else {
    payload = JSON.parse(raw) as JsonRpcResponse;
  }

  return { status: response.status, payload };
}

describe("learn-mcp-step-02 notes toolset", () => {
  it("lists the four notes tools with correct annotations", async () => {
    const { status, payload } = await callMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });

    expect(status).toBe(200);
    const tools = payload.result?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));

    expect([...byName.keys()].sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);
    expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
  });

  it("creates, lists, filters, reads, and deletes a note in KV", async () => {
    const created = await callMcp({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          title: "Karachi Foods call",
          body: "Called Ali; wants a price list on Friday.",
          category: "followup",
        },
      },
    });
    expect(created.payload.result?.isError).not.toBe(true);
    const noteId = created.payload.result?.structuredContent?.id as string;
    expect(noteId).toMatch(/^note_/);

    const listedFollowup = await callMcp({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "list_notes",
        arguments: { category: "followup" },
      },
    });
    const notes = listedFollowup.payload.result?.structuredContent?.notes as Array<{
      id: string;
      title: string;
    }>;
    expect(notes.some((n) => n.id === noteId)).toBe(true);

    const fetched = await callMcp({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "get_note", arguments: { id: noteId } },
    });
    expect(fetched.payload.result?.structuredContent?.body).toBe(
      "Called Ali; wants a price list on Friday.",
    );

    const deleted = await callMcp({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "delete_note", arguments: { id: noteId } },
    });
    expect(deleted.payload.result?.structuredContent?.deleted).toBe(true);

    const missing = await callMcp({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "get_note", arguments: { id: noteId } },
    });
    expect(missing.payload.result?.isError).toBe(true);
    expect(missing.payload.result?.content?.[0]?.text).toContain("list_notes");
  });

  it("handles 20 concurrent create_note calls with isolated IDs", async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        callMcp({
          jsonrpc: "2.0",
          id: 100 + i,
          method: "tools/call",
          params: {
            name: "create_note",
            arguments: {
              title: `Note ${i + 1}`,
              body: `Concurrent body ${i + 1}`,
              category: "general",
            },
          },
        }),
      ),
    );

    const ids = new Set<string>();
    results.forEach(({ status, payload }, i) => {
      expect(status).toBe(200);
      expect(payload.id).toBe(100 + i);
      expect(payload.result?.isError).not.toBe(true);
      expect(payload.result?.structuredContent?.title).toBe(`Note ${i + 1}`);
      ids.add(payload.result?.structuredContent?.id as string);
    });
    expect(ids.size).toBe(20);
  });

  it("returns a recoverable error when deleting a missing note", async () => {
    const res = await callMcp({
      jsonrpc: "2.0",
      id: 200,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: "note_does-not-exist" },
      },
    });
    expect(res.payload.result?.isError).toBe(true);
    expect(res.payload.result?.content?.[0]?.text).toContain("list_notes");
  });
});
