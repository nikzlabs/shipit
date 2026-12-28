import type { McpTool } from "./types/mcp-types.js";

const TEST_TIMEOUT_MS = 30_000;
const INITIALIZED_ANSWER_MS = 2_000;
export const MCP_TEST_INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "shipit-mcp-test", version: "1.0.0" },
  },
};

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | string;
  result?: unknown;
  error?: { code: number; message: string };
}

export function parseMcpTools(result: unknown): McpTool[] {
  const tools = (result as { tools?: unknown })?.tools;
  if (!Array.isArray(tools)) return [];
  return tools
    .filter((t): t is { name: string; description?: string } =>
      !!t && typeof (t as { name?: unknown }).name === "string",
    )
    .map((t) => ({ name: t.name, description: t.description }));
}

/** An event can hold its data in several lines. */
function messagesIn(events: string[]): string[] {
  return events
    .map((event) => event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("\n").trim())
    .filter((data) => data.startsWith("{"));
}

/** Accepts SSE-framed or plain JSON. Does not wait for the end: a server can leave its event stream open. */
async function readAnswer(res: Response, id: number): Promise<JsonRpcResponse> {
  let text = "";
  if (!res.body) throw new Error("Empty response from MCP server");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    text += decoder.decode(value, { stream: !done });
    if (done) break;
    const complete = text.split(/\r?\n\r?\n/).slice(0, -1);
    const answer = messagesIn(complete).map((data) => JSON.parse(data) as JsonRpcResponse).find((m) => m.id === id);
    if (answer) {
      void reader.cancel().catch(() => undefined);
      return answer;
    }
  }
  if (text.trimStart().startsWith("{")) return JSON.parse(text) as JsonRpcResponse;
  const last = messagesIn(text.split(/\r?\n\r?\n/)).pop();
  if (!last) throw new Error("Empty response from MCP server");
  return JSON.parse(last) as JsonRpcResponse;
}

export async function testMcpHttpServer(
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<McpTool[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
  try {
    const requestHeaders = new Headers({
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
    });
    for (const [name, value] of Object.entries(headers)) requestHeaders.set(name, value);

    const send = (body: unknown): Promise<Response> =>
      fetchImpl(url, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

    const post = async (body: { id: number } & Record<string, unknown>): Promise<JsonRpcResponse> => {
      const res = await send(body);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      // A server that keeps sessions issues this at initialize and refuses later requests without it.
      const sessionId = res.headers.get("mcp-session-id");
      if (sessionId) requestHeaders.set("mcp-session-id", sessionId);
      return readAnswer(res, body.id);
    };

    const initRes = await post(MCP_TEST_INITIALIZE);
    if (initRes.error) throw new Error(`initialize failed: ${initRes.error.message}`);
    const version = (initRes.result as { protocolVersion?: unknown } | undefined)?.protocolVersion;
    if (typeof version === "string") requestHeaders.set("mcp-protocol-version", version);

    // Sent before the list, but no condition for it: a server without a handshake can still list its tools.
    const notify = async (): Promise<void> => {
      try {
        const res = await send({ jsonrpc: "2.0", method: "notifications/initialized" });
        await res.body?.cancel();
      } catch { /* the list reports a server that is gone */ }
    };
    await Promise.race([
      notify(),
      new Promise((resolve) => { setTimeout(resolve, INITIALIZED_ANSWER_MS).unref(); }),
    ]);

    const toolsRes = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    if (toolsRes.error) throw new Error(`tools/list failed: ${toolsRes.error.message}`);
    return parseMcpTools(toolsRes.result);
  } finally {
    clearTimeout(timer);
    // The notification can still wait for an answer.
    controller.abort();
  }
}
