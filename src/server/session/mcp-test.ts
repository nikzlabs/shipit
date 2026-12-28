// Callers must resolve secret placeholders before testing the connection.

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { McpServerConfig, McpTestResult, McpTool } from "../shared/types/mcp-types.js";
import {
  MCP_TEST_INITIALIZE,
  parseMcpTools,
  testMcpHttpServer,
  type JsonRpcResponse,
} from "../shared/mcp-http-test.js";
import { getErrorMessage } from "../shared/utils.js";
import { killChild } from "../shared/kill-child.js";

const TEST_TIMEOUT_MS = 30_000;
const EXIT_AFTER_CLOSED_STDIN_MS = 500;

export async function testMcpServer(config: McpServerConfig): Promise<McpTestResult> {
  try {
    const tools =
      config.type === "stdio"
        ? await testStdioServer(config.command, config.args ?? [], config.env ?? {})
        : await testMcpHttpServer(config.url, config.headers ?? {});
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
          finish(() => resolve(parseMcpTools(msg.result)));
          return;
        }
      }
    });

    send(MCP_TEST_INITIALIZE);
  });
}
