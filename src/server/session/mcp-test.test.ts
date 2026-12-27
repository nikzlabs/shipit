import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { McpServerConfig } from "../shared/types/mcp-types.js";
import { testMcpServer } from "./mcp-test.js";

const stray: unknown[] = [];
const recordStray = (err: unknown): void => {
  stray.push(err);
};
beforeAll(() => { process.on("uncaughtException", recordStray); });
afterAll(() => { process.off("uncaughtException", recordStray); });
beforeEach(() => { stray.length = 0; });

/** `onMessage` handles each request in `msg` and answers with `reply(id, result)`. */
function stdioServer(onMessage: string): McpServerConfig {
  const script = `
    const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const msg = JSON.parse(line);
      ${onMessage}
    });
  `;
  return { name: "probe", type: "stdio", command: process.execPath, args: ["-e", script], enabled: true };
}

describe("testMcpServer — stdio", () => {
  it("lists the tools, with a character that two chunks hold", async () => {
    const result = await testMcpServer(stdioServer(`
      if (msg.method === "initialize") reply(1, {});
      if (msg.method !== "tools/list") return;
      const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "find", description: "検索" }] } }) + "\\n");
      const cut = bytes.indexOf(Buffer.from("検")) + 1;
      process.stdout.write(bytes.subarray(0, cut));
      setTimeout(() => process.stdout.write(bytes.subarray(cut)), 100);
    `));
    expect(result).toEqual({ ok: true, tools: [{ name: "find", description: "検索" }] });
  });

  // The input closes before the answer, so the next write always meets a closed pipe.
  it.each([
    ["exits", "exit 3", "MCP server exited (code 3)"],
    ["stays", "exec sleep 20", "MCP server closed its input before the test finished"],
  ])("reports a server that closes its input and %s, and raises nothing", async (_label, then, error) => {
    const result = await testMcpServer({
      name: "probe",
      type: "stdio",
      command: "sh",
      args: ["-c", `read -r line; exec 0<&-; echo '{"jsonrpc":"2.0","id":1,"result":{}}'; ${then}`],
      enabled: true,
    });
    // A late EPIPE must not reach the process either.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(error) as string });
    expect(stray).toEqual([]);
  });
});

describe("testMcpServer — HTTP", () => {
  let server: http.Server;
  afterEach(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));

  async function serve(handler: (msg: { method: string }, req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<McpServerConfig> {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", () => { handler(JSON.parse(body) as { method: string }, req, res); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { name: "probe", type: "http", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, enabled: true };
  }

  it.each([
    ["JSON", "application/json", (json: string) => json],
    ["event stream", "text/event-stream", (json: string) => `event: message\n${json.replace(/^/gm, "data: ")}\n\n`],
  ])("reads a %s answer that spans several lines", async (_label, type, frame) => {
    const config = await serve((msg, _req, res) => {
      const result = msg.method === "initialize" ? {} : { tools: [{ name: "find" }] };
      res.setHeader("Content-Type", type).end(frame(JSON.stringify({ jsonrpc: "2.0", id: 1, result }, null, 2)));
    });
    expect(await testMcpServer(config)).toEqual({ ok: true, tools: [{ name: "find" }] });
  });

  it("keeps the session and the protocol version of the handshake", async () => {
    let initialized = false;
    const config = await serve((msg, req, res) => {
      if (msg.method === "initialize") {
        res.setHeader("mcp-session-id", "session-1").end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } }));
        return;
      }
      if (req.headers["mcp-session-id"] !== "session-1" || req.headers["mcp-protocol-version"] !== "2025-03-26") {
        res.writeHead(400).end();
        return;
      }
      if (msg.method === "notifications/initialized") {
        initialized = true;
        res.writeHead(202).end();
        return;
      }
      res.writeHead(initialized ? 200 : 400).end(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "find" }] } }));
    });
    expect(await testMcpServer(config)).toEqual({ ok: true, tools: [{ name: "find" }] });
  });

  it.each<[string, (res: http.ServerResponse) => void]>([
    ["refuses", (res) => { res.writeHead(400).end(); }],
    ["drops", (res) => { res.destroy(); }],
    ["never answers", () => undefined],
  ])("lists the tools of a server without sessions that %s the handshake notification", async (_label, onNotification) => {
    let closed = false;
    const config = await serve((msg, req, res) => {
      if (req.headers["mcp-session-id"] !== undefined) res.writeHead(400).end();
      else if (msg.method === "initialize") res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
      else if (msg.method === "tools/list") res.end(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "find" }] } }));
      else {
        res.on("close", () => { closed = true; });
        onNotification(res);
      }
    });
    expect(await testMcpServer(config)).toEqual({ ok: true, tools: [{ name: "find" }] });
    await expect.poll(() => closed).toBe(true);
  });

  it("sends the issued session in place of one from the settings", async () => {
    const config = await serve((msg, req, res) => {
      if (msg.method === "initialize") res.setHeader("mcp-session-id", "issued").end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
      else if (req.headers["mcp-session-id"] === "issued") res.end(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [] } }));
      else res.writeHead(400).end();
    });
    expect(await testMcpServer({ ...config, headers: { "MCP-session-ID": "stale" } } as McpServerConfig)).toEqual({ ok: true, tools: [] });
  });
});
