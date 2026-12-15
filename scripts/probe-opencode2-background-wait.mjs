// Checks the OpenCode 2 behaviour behind the @opencode/cli hold in docker/agent-cli/package.json.
// Since 2.3.1, a shell command that reaches its timeout moves to the background, and
// `opencode2 run` keeps waiting for it instead of exiting when the turn ends. ShipIt's turn then
// never finishes. This runs one turn the way the adapter does (`run --format json --auto`)
// against a local fake model that asks for `sleep 300` with a 2 s timeout, and checks that
// `run` exits soon after the model's last reply. Measured on 2026-12-15: 2.3.0 exits in ~3.5 s;
// 2.4.3 and 2.4.6 emit background_wait and are still running at 75 s.
// Run: node --import tsx scripts/probe-opencode2-background-wait.mjs   [OPENCODE2_BIN=/path/to/opencode2]
// The fake model is the only provider configured, and nothing here holds a real credential.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { killProcessTree } from "../src/server/shared/kill-child.ts";

const bin = process.env.OPENCODE2_BIN ?? "opencode2";
// Generous next to the ~3.5 s a working CLI needs; a hung one never exits on its own.
const EXIT_WITHIN_MS = 30_000;
const SHELL_TIMEOUT_MS = 2_000;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode2-bg-probe-"));
let failed = 0;
let checks = 0;

function check(ok, label, detail = "") {
  checks++;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${label}${!ok && detail ? ` — ${detail}` : ""}`);
}

// An OpenAI-compatible endpoint. A request that offers tools is the turn: with no tool result
// yet, it asks for a long shell command; after the result, it ends the turn. Any other request
// (the session title) gets plain text.
function startFakeModel() {
  const seen = { turnRequests: 0, toolResult: null };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const request = JSON.parse(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const base = { id: `probe-${Date.now()}`, object: "chat.completion.chunk", created: 1, model: request.model };
      const send = (delta, finish) => {
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
        res.end("data: [DONE]\n\n");
      };
      const toolMessage = request.messages.findLast?.((m) => m.role === "tool");
      if (!request.tools?.length) {
        send({ role: "assistant", content: "probe" }, "stop");
      } else if (!toolMessage) {
        seen.turnRequests++;
        const args = JSON.stringify({ command: "sleep 300", timeout: SHELL_TIMEOUT_MS });
        send({ role: "assistant", tool_calls: [{ index: 0, id: "call_probe", type: "function", function: { name: "shell", arguments: args } }] }, "tool_calls");
      } else {
        seen.turnRequests++;
        seen.toolResult ??= typeof toolMessage.content === "string" ? toolMessage.content : JSON.stringify(toolMessage.content);
        send({ role: "assistant", content: "done" }, "stop");
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, seen, port: server.address().port }));
  });
}

async function main() {
  const { server, seen, port } = await startFakeModel();
  try {
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    const configPath = path.join(root, "opencode.json");
    fs.writeFileSync(configPath, JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      enabled_providers: ["probe"],
      model: "probe/m1",
      small_model: "probe/m1",
      provider: {
        probe: {
          npm: "@ai-sdk/openai-compatible",
          name: "probe",
          options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "probe" },
          models: { m1: { name: "m1", limit: { context: 100_000, output: 4_000 } } },
        },
      },
    }));

    const env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      PWD: work,
      XDG_DATA_HOME: path.join(home, "data"),
      XDG_STATE_HOME: path.join(home, "state"),
      OPENCODE_CONFIG: configPath,
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
    };
    const started = Date.now();
    const child = spawn(bin, ["run", "--format", "json", "--auto", "--model", "probe/m1", "Run the command."], {
      cwd: work,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const exit = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), EXIT_WITHIN_MS);
      child.on("exit", (code) => { clearTimeout(timer); resolve(code); });
      child.on("error", (error) => { clearTimeout(timer); stderr += String(error); resolve(-1); });
    });
    const elapsedMs = Date.now() - started;
    if (exit === null) killProcessTree(child, "SIGKILL", { label: "opencode2 probe" });

    const events = stdout.split("\n").flatMap((line) => {
      try { return [JSON.parse(line).type]; } catch { return []; }
    });
    console.log(`info  ${bin} ${elapsedMs} ms, exit=${exit ?? "still running"}, events=${events.join(",")}`);
    check(
      seen.toolResult !== null && /background|timed out/i.test(seen.toolResult),
      "the shell call ran and reached its timeout (the model saw its result)",
      `tool result=${JSON.stringify(seen.toolResult)?.slice(0, 200)} stderr=${stderr.slice(-400)}`,
    );
    check(
      exit === 0,
      `\`run\` exits within ${EXIT_WITHIN_MS / 1000} s once the turn has ended, without waiting for the timed-out command`,
      exit === null
        ? `still running after ${EXIT_WITHIN_MS} ms${events.includes("background_wait") ? " (background_wait)" : ""}`
        : `exit=${exit} stderr=${stderr.slice(-400)}`,
    );
  } finally {
    server.close();
  }
  console.log(`${checks} checks, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

try {
  await main();
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
