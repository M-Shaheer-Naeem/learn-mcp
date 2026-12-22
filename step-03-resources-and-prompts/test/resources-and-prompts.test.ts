import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: Record<string, unknown>;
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

describe("learn-mcp-step-03 resources and prompts", () => {
  it("lists all four tools, the note resource template, and the summarize_notes prompt", async () => {
    const toolsRes = await callMcp({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const tools = (toolsRes.payload.result?.tools as Array<{ name: string }>) ?? [];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);

    const templatesRes = await callMcp({
      jsonrpc: "2.0",
      id: 2,
      method: "resources/templates/list",
      params: {},
    });
    const templates =
      (templatesRes.payload.result?.resourceTemplates as Array<{ uriTemplate: string }>) ?? [];
    expect(templates.some((t) => t.uriTemplate === "note://{id}")).toBe(true);

    const promptsRes = await callMcp({
      jsonrpc: "2.0",
      id: 3,
      method: "prompts/list",
      params: {},
    });
    const prompts = (promptsRes.payload.result?.prompts as Array<{ name: string }>) ?? [];
    expect(prompts.map((p) => p.name)).toContain("summarize_notes");
  });

  it("publishes created notes as note://{id} resources and removes them on delete", async () => {
    const created = await callMcp({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          title: "Lahore Traders quote",
          body: "Sent revised wholesale quote for Q1.",
          category: "customer",
        },
      },
    });
    const structured = (created.payload.result?.structuredContent ?? {}) as { id: string };
    const id = structured.id;
    const expectedUri = `note://${id}`;

    const listed = await callMcp({ jsonrpc: "2.0", id: 11, method: "resources/list", params: {} });
    const resources = (listed.payload.result?.resources as Array<{ uri: string; name: string }>) ?? [];
    expect(resources.some((r) => r.uri === expectedUri && r.name === "Lahore Traders quote")).toBe(
      true,
    );

    const read = await callMcp({
      jsonrpc: "2.0",
      id: 12,
      method: "resources/read",
      params: { uri: expectedUri },
    });
    const contents = (read.payload.result?.contents as Array<{ uri: string; text: string }>) ?? [];
    expect(contents[0]?.uri).toBe(expectedUri);
    expect(contents[0]?.text).toContain("Sent revised wholesale quote for Q1.");

    await callMcp({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "delete_note", arguments: { id } },
    });

    const listedAfter = await callMcp({
      jsonrpc: "2.0",
      id: 14,
      method: "resources/list",
      params: {},
    });
    const resourcesAfter = (listedAfter.payload.result?.resources as Array<{ uri: string }>) ?? [];
    expect(resourcesAfter.some((r) => r.uri === expectedUri)).toBe(false);
  });

  it("returns an error when reading a missing note resource", async () => {
    const missing = await callMcp({
      jsonrpc: "2.0",
      id: 20,
      method: "resources/read",
      params: { uri: "note://note_does-not-exist" },
    });
    expect(missing.payload.error).toBeDefined();
    expect(missing.payload.error?.message).toContain("not found");
  });

  it("builds summarize_notes prompt messages with and without a tag filter", async () => {
    const allNotes = await callMcp({
      jsonrpc: "2.0",
      id: 30,
      method: "prompts/get",
      params: { name: "summarize_notes", arguments: {} },
    });
    const allMsgs =
      (allNotes.payload.result?.messages as Array<{ role: string; content: { text: string } }>) ??
      [];
    expect(allMsgs[0]?.role).toBe("user");
    expect(allMsgs[0]?.content.text).toContain("across all categories");

    const filtered = await callMcp({
      jsonrpc: "2.0",
      id: 31,
      method: "prompts/get",
      params: { name: "summarize_notes", arguments: { tag: "followup" } },
    });
    const filteredMsgs =
      (filtered.payload.result?.messages as Array<{ role: string; content: { text: string } }>) ??
      [];
    expect(filteredMsgs[0]?.content.text).toContain('category "followup"');
  });
});
