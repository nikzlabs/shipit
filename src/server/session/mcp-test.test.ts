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
    ["exits", "echo no licence >&2; exit 3", "MCP server exited (code 3): no licence"],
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
  afterEach(() => new Promise((resolve) => server.close(resolve)));

  async function serve(handler: (msg: { method: string }, req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<McpServerConfig> {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", () => { handler(JSON.parse(body) as { method: string }, req, res); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { name: "probe", type: "http", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, enabled: true };
  }

  it("keeps the session a server issues, and completes the handshake in it", async () => {
    let initialized = false;
    const config = await serve((msg, req, res) => {
      if (msg.method === "initialize") {
        res.setHeader("mcp-session-id", "session-1").end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
        return;
      }
      if (req.headers["mcp-session-id"] !== "session-1") {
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

  it("lists the tools of a server without sessions that refuses the handshake notification", async () => {
    const config = await serve((msg, req, res) => {
      if (req.headers["mcp-session-id"] !== undefined || msg.method === "notifications/initialized") {
        res.writeHead(400).end();
        return;
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "find" }] } }));
    });
    expect(await testMcpServer(config)).toEqual({ ok: true, tools: [{ name: "find" }] });
  });
});
