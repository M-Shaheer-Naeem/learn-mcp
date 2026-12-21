import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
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
    // Parse the last JSON-RPC data line from an SSE response.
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

describe("learn-mcp-step-01 stateless MCP server", () => {
  it("lists greet and get_time tools", async () => {
    const { status, payload } = await callMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });

    expect(status).toBe(200);
    expect(payload.error).toBeUndefined();
    const tools = (payload.result as { tools?: Array<{ name: string }> })?.tools ?? [];
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(["get_time", "greet"]);
  });

  it("handles 20 concurrent greet calls without leaking state between requests", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User-${i + 1}`);

    const responses = await Promise.all(
      names.map((name, i) =>
        callMcp({
          jsonrpc: "2.0",
          id: i + 100,
          method: "tools/call",
          params: {
            name: "greet",
            arguments: { name },
          },
        }),
      ),
    );

    responses.forEach(({ status, payload }, i) => {
      const expectedName = names[i];
      expect(status).toBe(200);
      expect(payload.id).toBe(i + 100);
      expect(payload.error).toBeUndefined();
      expect(payload.result?.isError).not.toBe(true);
      expect(payload.result?.content?.[0]?.text).toBe(
        `Hello, ${expectedName}! Welcome to Stockroom.`,
      );
      expect(payload.result?.structuredContent).toEqual({
        name: expectedName,
        greeting: `Hello, ${expectedName}! Welcome to Stockroom.`,
      });
    });
  });

  it("returns current time for UTC and a valid timezone, and a recoverable error for an invalid one", async () => {
    const utc = await callMcp({
      jsonrpc: "2.0",
      id: 200,
      method: "tools/call",
      params: { name: "get_time", arguments: {} },
    });
    expect(utc.status).toBe(200);
    expect(utc.payload.result?.isError).not.toBe(true);
    expect(utc.payload.result?.structuredContent?.timezone).toBe("UTC");

    const karachi = await callMcp({
      jsonrpc: "2.0",
      id: 201,
      method: "tools/call",
      params: { name: "get_time", arguments: { timezone: "Asia/Karachi" } },
    });
    expect(karachi.status).toBe(200);
    expect(karachi.payload.result?.isError).not.toBe(true);
    expect(karachi.payload.result?.structuredContent?.timezone).toBe("Asia/Karachi");

    const invalid = await callMcp({
      jsonrpc: "2.0",
      id: 202,
      method: "tools/call",
      params: { name: "get_time", arguments: { timezone: "Not/A_Zone" } },
    });
    expect(invalid.status).toBe(200);
    expect(invalid.payload.result?.isError).toBe(true);
    expect(invalid.payload.result?.content?.[0]?.text).toContain("Unknown time zone");
  });
});
