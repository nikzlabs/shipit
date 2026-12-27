// Callers must resolve secret placeholders before testing the connection.

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { McpServerConfig, McpTestResult, McpTool } from "../shared/types/mcp-types.js";
import { getErrorMessage } from "../shared/utils.js";
import { killChild } from "../shared/kill-child.js";

const TEST_TIMEOUT_MS = 30_000;
const EXIT_AFTER_CLOSED_STDIN_MS = 500;
const INITIALIZED_ANSWER_MS = 2_000;
const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "shipit-mcp-test", version: "1.0.0" };

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | string;
  result?: unknown;
  error?: { code: number; message: string };
}

function parseTools(result: unknown): McpTool[] {
  const tools = (result as { tools?: unknown })?.tools;
  if (!Array.isArray(tools)) return [];
  return tools
    .filter((t): t is { name: string; description?: string } =>
      !!t && typeof (t as { name?: unknown }).name === "string",
    )
    .map((t) => ({ name: t.name, description: t.description }));
}

export async function testMcpServer(config: McpServerConfig): Promise<McpTestResult> {
  try {
    const tools =
      config.type === "stdio"
        ? await testStdioServer(config.command, config.args ?? [], config.env ?? {})
        : await testHttpServer(config.url, config.headers ?? {});
    return { ok: true, tools };
  } catch (err) {
    return { ok: false, error: getErrorMessage(err) };
  }
}

function testStdioServer(
  command: string,
  args: string[],
  env: Record<string, string>,
): Promise<McpTool[]> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });

    let buffer = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      finish(() => reject(new Error("MCP server test timed out after 30s")));
    }, TEST_TIMEOUT_MS);

    function finish(action: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChild(proc, "SIGKILL");
      action();
    }

    function send(msg: unknown): void {
      try {
        proc.stdin.write(`${JSON.stringify(msg)}\n`);
      } catch (err) {
        finish(() => reject(err instanceof Error ? err : new Error(String(err))));
      }
    }

    proc.on("error", (err) => {
      finish(() => reject(new Error(`Failed to spawn "${command}": ${err.message}`)));
    });
    // A write to a closed pipe fails here, not in send(). A server that also exits says why in its exit.
    proc.stdin.on("error", (err) => {
      setTimeout(() => {
        finish(() => reject(new Error(`MCP server closed its input before the test finished: ${err.message}`)));
      }, EXIT_AFTER_CLOSED_STDIN_MS);
    });
    const stderrText = new StringDecoder("utf8");
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += stderrText.write(chunk);
    });
    proc.on("exit", (code) => {
      if (!settled) {
        finish(() =>
          reject(
            new Error(
              `MCP server exited (code ${code ?? "?"})${stderr ? `: ${stderr.trim().slice(-400)}` : ""}`,
            ),
          ),
        );
      }
    });

    const stdoutText = new StringDecoder("utf8");
    proc.stdout.on("data", (chunk: Buffer) => {
      buffer += stdoutText.write(chunk);
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg: JsonRpcResponse;
        try {
          msg = JSON.parse(line) as JsonRpcResponse;
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            finish(() => reject(new Error(`initialize failed: ${msg.error?.message}`)));
            return;
          }
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (msg.id === 2) {
          if (msg.error) {
            finish(() => reject(new Error(`tools/list failed: ${msg.error?.message}`)));
            return;
          }
          finish(() => resolve(parseTools(msg.result)));
          return;
        }
      }
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      },
    });
  });
}

async function testHttpServer(
  url: string,
  headers: Record<string, string>,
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
      fetch(url, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

    const post = async (body: unknown): Promise<JsonRpcResponse> => {
      const res = await send(body);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      // A server that keeps sessions issues this at initialize and refuses later requests without it.
      const sessionId = res.headers.get("mcp-session-id");
      if (sessionId) requestHeaders.set("mcp-session-id", sessionId);
      const text = await res.text();
      // Accept SSE-framed or plain JSON responses.
      if (text.trimStart().startsWith("{")) return JSON.parse(text) as JsonRpcResponse;
      // An event can hold its data in several lines.
      const data = text
        .split(/\r?\n\r?\n/)
        .map((event) => event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("\n").trim())
        .filter((d) => d.startsWith("{"))
        .pop();
      if (!data) throw new Error("Empty response from MCP server");
      return JSON.parse(data) as JsonRpcResponse;
    };

    const initRes = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      },
    });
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
    return parseTools(toolsRes.result);
  } finally {
    clearTimeout(timer);
    // The notification can still wait for an answer.
    controller.abort();
  }
}
