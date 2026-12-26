import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { killChild, killProcessTree } from "../../../shared/kill-child.js";
import type { ClaudeEvent, PermissionMode, ServiceRouting } from "../../../shared/types.js";
import { stripAnsi } from "../../../shared/strip-ansi.js";
import type { AgentHomeResolver } from "../../../shared/agent-home.js";
import { resolveAgentHome } from "../../../shared/agent-home.js";
import { CLAUDE_TOOLS_OFF_ARGS } from "../../../shared/agent-tools-off.js";
import { textIndicatesProviderEdgeBlock } from "../../../shared/provider-errors.js";

// The CLI's own switch; it neither reads nor writes the memory directory while set.
// Undefined leaves the inherited environment alone, so a deployment's own opt-out holds.
function applyAutoMemory(env: Record<string, string>, autoMemory: boolean | undefined): void {
  if (autoMemory === false) env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
}

// Undefined leaves the inherited environment alone, as above.
function applyAutoCompactWindow(env: Record<string, string>, window: number | undefined): void {
  if (window !== undefined) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(window);
}

// Claude 2.1.341+ stops `-p` before resuming another account's session; account failover
// resumes the turn's session on another account by design.
export function allowAccountSwitch(env: Record<string, string>): void {
  env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG = "1";
}

// Environment credentials override disk login; unscoped routes still need them.
export function scrubEnvAuthForScopedHome(env: Record<string, string>, scopedHome: string | undefined): void {
  if (!scopedHome) return;
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
}

import {
  applyServiceRouting,
  claudeModelArg,
  harnessSpawnEnv,
  hideHarnessCredentialsFromShell,
} from "../../../shared/spawn-routing.js";
import { shipitToolSpec } from "../../mcp-tool-spec.js";
import { exitCodeOf } from "../exit-code.js";

const AUTH_ERROR_PATTERNS = [
  "not authenticated",
  "not logged in",
  "authentication required",
  "please login",
  "unauthorized",
  "oauth",
  "sign in",
  "invalid authentication credentials",
  "authentication_error",
  "authentication_failed",
  "invalid api key",
  "invalid x-api-key",
];

// The CLI words a Cloudflare 403 block page "Failed to authenticate" (docs/342-transient-provider-retry).
export function textIndicatesAuthFailure(text: string): boolean {
  if (textIndicatesProviderEdgeBlock(text)) return false;
  const lc = text.toLowerCase();
  return AUTH_ERROR_PATTERNS.some((p) => lc.includes(p));
}

// API errors can have subtype "success" and is_error: true (CLI 2.1.219).
export function resultEventIsError(event: ClaudeEvent): boolean {
  if (event.type !== "result") return false;
  return event.is_error === true || event.subtype !== "success";
}

export function resultEventIndicatesAuthFailure(event: ClaudeEvent): boolean {
  if (!resultEventIsError(event) || event.type !== "result") return false;

  // Other failures can carry model prose. Older CLIs omit terminal_reason.
  if (event.subtype === "error_max_turns" || event.subtype === "error_during_execution") return false;
  if (typeof event.terminal_reason === "string" && event.terminal_reason !== "api_error") return false;

  return typeof event.result === "string" && textIndicatesAuthFailure(event.result);
}

// Require the synthetic error flag so model prose cannot trigger auth recovery.
export function assistantEventIndicatesAuthFailure(event: ClaudeEvent): boolean {
  if (event.type !== "assistant" || event.is_api_error_message !== true) return false;
  const texts = event.message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
  // The CLI codes a 403 `authentication_failed` whatever its body says.
  if (texts.some((text) => textIndicatesProviderEdgeBlock(text))) return false;
  if (typeof event.error === "string" && textIndicatesAuthFailure(event.error)) return true;
  return texts.some((text) => textIndicatesAuthFailure(text));
}

// Swallow both auth frames; the caller raises once per turn to prevent duplicate retries.
function consumeAuthFailureEvent(event: ClaudeEvent, raiseAuthRequiredOnce: () => void): boolean {
  if (!assistantEventIndicatesAuthFailure(event) && !resultEventIndicatesAuthFailure(event)) {
    return false;
  }
  raiseAuthRequiredOnce();
  return true;
}

export interface ClaudeRunOptions {
  prompt: string;
  sessionId?: string;
  resumeAt?: string;
  systemPrompt?: string;
  cwd?: string;
  permissionMode?: PermissionMode;
  mcpConfigPath?: string;
  mcpServerNames?: string[];
  model?: string;
  serviceRouting?: ServiceRouting;
  homeDir?: string;
  reasoningEffort?: string;
  settingsPath?: string;
  autoCreatePr?: boolean;
  sessionStatusCard?: boolean;
  sandbox?: boolean;
  guardDestructiveGit?: boolean;
  permissionPromptTool?: string;
  toolsOff?: boolean;
  autoMemory?: boolean;
  autoCompactWindow?: number;
}

/**
 * docs/007 — a rewind point forks the stored conversation at that message, leaving the
 * stored file as it was. `--resume-session-at` is not in `--help`; verified on 2.1.300.
 */
export function resumeArgs(sessionId: string, resumeAt: string | undefined): string[] {
  return resumeAt
    ? ["--resume", sessionId, "--resume-session-at", resumeAt, "--fork-session"]
    : ["--resume", sessionId];
}

// Files avoid Linux's 128 KiB limit per argument. The caller deletes the file.
function writeSystemPromptFile(text: string): string {
  // Concurrent spawns must not share a file.
  const path = `/tmp/claude-system-prompt-${randomUUID()}.txt`;
  fs.writeFileSync(path, text, "utf-8");
  return path;
}

function removeFileQuietly(path: string | null): void {
  if (!path) return;
  try { fs.unlinkSync(path); } catch { /* already gone */ }
}

export function frameUserMessage(text: string): string {
  const msg = {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
  };
  return `${JSON.stringify(msg)}\n`;
}

// Routed providers can report per-call token usage only in message_delta.
const PARTIAL_MESSAGE_ARGS = ["--include-partial-messages"] as const;

// Exact ShipIt names, shared by both process classes so a tool cannot land in
// one path only. permission_prompt is the sole deliberate omission: the CLI
// invokes that gate itself. Every OTHER tool the shipit bridge exposes belongs
// here — one missing is routed to the gate, so the user hand-approves an
// internal ShipIt tool before its card appears (`shipit-tool-allowlist.test.ts`).
// ExitPlanMode needs headless approval; explicit skills can write even in plan mode.
const AUTO_TOOL_SPEC = "Write,Read,Edit,NotebookEdit,Bash,PowerShell,Monitor,Glob,Grep,LSP,WebFetch,WebSearch,AskUserQuestion,ExitPlanMode,Skill,ShareOnboardingGuide,Workflow,mcp__playwright__*,mcp__shipit__present,mcp__shipit__unpresent,mcp__shipit__voice_note,mcp__shipit__report_shipit_bug,mcp__shipit__propose_actions,mcp__shipit__propose_repo_session,mcp__shipit__propose_session_message";
const PLAN_TOOL_SPEC = "Read,Glob,Grep,WebFetch,WebSearch,AskUserQuestion,ExitPlanMode,Skill,mcp__playwright__browser_navigate,mcp__playwright__browser_snapshot,mcp__playwright__browser_take_screenshot,mcp__shipit__present,mcp__shipit__unpresent,mcp__shipit__voice_note,mcp__shipit__report_shipit_bug,mcp__shipit__propose_actions,mcp__shipit__propose_repo_session,mcp__shipit__propose_session_message";

export class ClaudeProcess extends EventEmitter {
  private proc: ChildProcess | null = null;
  private buffer = "";
  private stderrBuffer = "";
  private systemPromptFile: string | null = null;
  private stdinFailure: Error | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private authRaisedThisTurn = false;

  constructor(private readonly resolveHome?: AgentHomeResolver) {
    super();
  }

  private raiseAuthRequiredOnce(): void {
    if (this.authRaisedThisTurn) return;
    this.authRaisedThisTurn = true;
    this.emit("auth_required");
  }

  // Stdin avoids the per-argument size limit; EOF makes this process one-shot.
  run(opts: ClaudeRunOptions): void {
    const { prompt, sessionId, systemPrompt, cwd, permissionMode, mcpConfigPath, mcpServerNames, model, reasoningEffort, settingsPath, autoCreatePr, sessionStatusCard, sandbox, guardDestructiveGit, permissionPromptTool, serviceRouting, homeDir } = opts;
    this.authRaisedThisTurn = false;

    const AUTO_TOOLS = shipitToolSpec(AUTO_TOOL_SPEC, { sessionStatusCard });
    const PLAN_TOOLS = shipitToolSpec(PLAN_TOOL_SPEC, { sessionStatusCard });

    // Third-party MCP tools cannot be assumed read-only in plan mode.
    const userMcpGlobs = (mcpServerNames ?? [])
      .map((name) => `mcp__${name}__*`)
      .join(",");
    const withUserMcp = (base: string): string =>
      userMcpGlobs ? `${base},${userMcpGlobs}` : base;

    const tools = permissionMode === "plan"
      ? PLAN_TOOLS
      : withUserMcp(AUTO_TOOLS);

    const args = [
      "--print",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      ...(opts.toolsOff ? CLAUDE_TOOLS_OFF_ARGS : ["--allowedTools", tools]),
    ];

    // CLI auto applies the classifier even with the Bash allowlist entry.
    if (permissionMode === "plan") {
      args.push("--permission-mode", "plan");
    } else if (permissionMode === "guarded") {
      args.push("--permission-mode", "auto");
    }

    if (serviceRouting) {
      args.push(...PARTIAL_MESSAGE_ARGS);
    }

    if (sessionId) {
      args.push(...resumeArgs(sessionId, opts.resumeAt));
    }

    if (mcpConfigPath) {
      args.push("--mcp-config", mcpConfigPath);
    }

    if (permissionPromptTool) {
      args.push("--permission-prompt-tool", permissionPromptTool);
    }

    if (model) {
      args.push("--model", claudeModelArg(model));
    }

    if (reasoningEffort) {
      args.push("--effort", reasoningEffort);
    }

    if (settingsPath) {
      args.push("--settings", settingsPath);
    }

    const effectiveSystemPrompt = systemPrompt;

    if (effectiveSystemPrompt) {
      // Append preserves the cached CLI preamble; exclusion is a no-op with replacement.
      this.systemPromptFile = writeSystemPromptFile(effectiveSystemPrompt);
      args.push("--append-system-prompt-file", this.systemPromptFile);
      args.push("--exclude-dynamic-system-prompt-sections");
    }

    console.log(
      "[claude] spawning:", "claude", args.join(" ").slice(0, 200),
      `| promptBytes=${Buffer.byteLength(prompt)} | cwd:`, cwd,
    );

    const scopedHome = homeDir ?? this.resolveHome?.();
    const spawnEnv: Record<string, string> = {
      ...harnessSpawnEnv("claude"),
      HOME: resolveAgentHome(scopedHome),
      NODE_ENV: "development",
    };
    scrubEnvAuthForScopedHome(spawnEnv, scopedHome);
    // Apply routing after the scrub, which deletes these credentials.
    const shaped = applyServiceRouting(spawnEnv, serviceRouting);
    if (serviceRouting) {
      console.log(
        `[claude] service routing: ${serviceRouting.serviceId}/${serviceRouting.billingMode}`
        + ` -> ${serviceRouting.baseUrl}`,
      );
      if (!shaped.credentialDelivered) {
        console.warn(
          `[claude] no credential in the environment for ${serviceRouting.serviceId}`
          + `/${serviceRouting.billingMode} (expected ${serviceRouting.credentialSourceEnv})`,
        );
        this.raiseAuthRequiredOnce();
        return;
      }
    }
    if (autoCreatePr) {
      spawnEnv.SHIPIT_AUTO_CREATE_PR = "1";
    } else {
      delete spawnEnv.SHIPIT_AUTO_CREATE_PR;
    }
    if (sessionStatusCard) {
      spawnEnv.SHIPIT_SESSION_STATUS_CARD = "1";
    } else {
      delete spawnEnv.SHIPIT_SESSION_STATUS_CARD;
    }
    if (sandbox) {
      spawnEnv.SHIPIT_SANDBOX = "1";
    } else {
      delete spawnEnv.SHIPIT_SANDBOX;
    }
    if (guardDestructiveGit) {
      spawnEnv.SHIPIT_GUARD_DESTRUCTIVE_GIT = "1";
    } else {
      delete spawnEnv.SHIPIT_GUARD_DESTRUCTIVE_GIT;
    }
    applyAutoMemory(spawnEnv, opts.autoMemory);
    applyAutoCompactWindow(spawnEnv, opts.autoCompactWindow);
    allowAccountSwitch(spawnEnv);
    hideHarnessCredentialsFromShell(spawnEnv, "claude", serviceRouting);

    try {
      this.proc = spawn("claude", args, {
        cwd,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      removeFileQuietly(this.systemPromptFile);
      this.systemPromptFile = null;
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
      this.proc = null;
      return;
    }

    this.buffer = "";
    this.stderrBuffer = "";
    this.stdinFailure = null;

    this.watchdog = setTimeout(() => {
      console.warn("[claude] No output received within 30 seconds — process may be stuck");
      this.emit("log", "server", "Warning: No output from Claude CLI after 30 seconds. The process may be stuck.");
      this.watchdog = null;
    }, 30_000);

    const stdoutText = new StringDecoder("utf8");
    this.proc.stdout?.on("data", (chunk: Buffer) => {
      this.clearWatchdog();
      this.buffer += stripAnsi(stdoutText.write(chunk));
      this.drainLines();
    });

    // Buffer lines: an auth phrase can span pipe chunks.
    const stderrText = new StringDecoder("utf8");
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      this.clearWatchdog();
      this.stderrBuffer += stripAnsi(stderrText.write(chunk));
      this.drainStderrLines();
    });

    this.proc.on("error", (err) => {
      this.clearWatchdog();
      this.emit("error", err);
    });

    // Mid-write EPIPE reaches stdin, not the child's error handler.
    this.proc.stdin?.on("error", (err: NodeJS.ErrnoException) => {
      this.clearWatchdog();
      console.warn(`[claude] stdin error (${err.code ?? "unknown"}): the prompt did not reach the CLI`);
      // Wait for stderr to drain so EPIPE cannot hide an auth failure.
      this.stdinFailure = err;
    });

    this.proc.on("close", (exitCode, signal) => {
      this.clearWatchdog();
      this.drainLines(true);
      this.drainStderrLines(true);
      if (this.stdinFailure && !this.authRaisedThisTurn) {
        this.emit("error", this.stdinFailure);
      }
      removeFileQuietly(this.systemPromptFile);
      this.systemPromptFile = null;
      this.emit("done", exitCodeOf(exitCode, signal));
      this.proc = null;
    });

    this.writeStdin(frameUserMessage(prompt));
    this.proc.stdin?.end();
  }

  private drainStderrLines(flush = false): void {
    const lines = this.stderrBuffer.split("\n");
    this.stderrBuffer = flush ? "" : (lines.pop() ?? "");

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (textIndicatesAuthFailure(trimmed)) {
        this.raiseAuthRequiredOnce();
      }
      console.warn("[claude] stderr:", trimmed.slice(0, 200));
      this.emit("log", "stderr", trimmed);
    }
  }

  writeStdin(data: string): void {
    if (!this.proc?.stdin?.writable) {
      console.warn(`[claude] writeStdin: stdin not writable — ${data.length} bytes dropped`);
      return;
    }
    this.proc.stdin.write(data);
  }

  // Stdin is closed. Signal the CLI first so it can flush before tree-wide teardown.
  interrupt(): void {
    if (!this.proc) return;

    killChild(this.proc, "SIGINT");

    const forceKillTimer = setTimeout(() => {
      if (this.proc) {
        console.warn("[claude] Force killing process after interrupt timeout");
        this.kill();
      }
    }, 5000);

    this.proc.once("close", () => {
      clearTimeout(forceKillTimer);
    });
  }

  kill(): void {
    this.clearWatchdog();
    if (this.proc) {
      killProcessTree(this.proc, "SIGTERM", { label: "claude" });
      this.proc = null;
    }
    removeFileQuietly(this.systemPromptFile);
    this.systemPromptFile = null;
  }

  private clearWatchdog(): void {
    if (this.watchdog) {
      clearTimeout(this.watchdog);
      this.watchdog = null;
    }
  }

  private drainLines(flush = false): void {
    const lines = this.buffer.split("\n");
    if (!flush) {
      this.buffer = lines.pop() ?? "";
    } else {
      this.buffer = "";
    }

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const event = JSON.parse(trimmed) as ClaudeEvent;
        if (consumeAuthFailureEvent(event, () => this.raiseAuthRequiredOnce())) continue;
        this.emit("event", event);
      } catch {
        if (textIndicatesAuthFailure(trimmed)) {
          this.raiseAuthRequiredOnce();
        }
        console.warn("[claude] non-JSON line:", trimmed.slice(0, 120));
        this.emit("log", "stdout", trimmed);
      }
    }
  }
}

const SET_MCP_SERVERS_TIMEOUT_MS = 15_000;

interface McpSetServersResponse {
  subtype?: string;
  request_id?: string;
  response?: { errors?: Record<string, unknown> };
}

// Open stdin keeps the CLI alive across turns; result ends a turn, done ends the process.
export class StreamingClaudeProcess extends EventEmitter {
  private proc: ChildProcess | null = null;

  /** docs/297 — a resident CLI owns the goal state; a second process cannot change it. */
  get alive(): boolean {
    return this.proc?.stdin?.writable === true;
  }
  private buffer = "";
  private systemPromptFile: string | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private requestIdCounter = 0;

  constructor(private readonly resolveHome?: AgentHomeResolver) {
    super();
  }
  private authRaisedThisTurn = false;

  private raiseAuthRequiredOnce(): void {
    if (this.authRaisedThisTurn) return;
    this.authRaisedThisTurn = true;
    this.emit("auth_required");
  }

  run(opts: ClaudeRunOptions): void {
    const { prompt, sessionId, systemPrompt, cwd, permissionMode, mcpConfigPath, mcpServerNames, model, reasoningEffort, settingsPath, autoCreatePr, sessionStatusCard, sandbox, guardDestructiveGit, permissionPromptTool, serviceRouting, homeDir } = opts;

    const AUTO_TOOLS = shipitToolSpec(AUTO_TOOL_SPEC, { sessionStatusCard });
    const PLAN_TOOLS = shipitToolSpec(PLAN_TOOL_SPEC, { sessionStatusCard });

    const userMcpGlobs = (mcpServerNames ?? []).map((name) => `mcp__${name}__*`).join(",");
    const withUserMcp = (base: string): string => userMcpGlobs ? `${base},${userMcpGlobs}` : base;
    const tools = permissionMode === "plan" ? PLAN_TOOLS : withUserMcp(AUTO_TOOLS);

    const args = [
      "--print",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--replay-user-messages",
      "--verbose",
      ...(opts.toolsOff ? CLAUDE_TOOLS_OFF_ARGS : ["--allowedTools", tools]),
    ];

    if (permissionMode === "plan") {
      args.push("--permission-mode", "plan");
    } else if (permissionMode === "guarded") {
      args.push("--permission-mode", "auto");
    }

    if (serviceRouting) args.push(...PARTIAL_MESSAGE_ARGS);
    if (sessionId) args.push(...resumeArgs(sessionId, opts.resumeAt));
    if (mcpConfigPath) args.push("--mcp-config", mcpConfigPath);
    if (permissionPromptTool) args.push("--permission-prompt-tool", permissionPromptTool);
    if (model) args.push("--model", claudeModelArg(model));
    if (reasoningEffort) args.push("--effort", reasoningEffort);
    if (settingsPath) args.push("--settings", settingsPath);
    if (systemPrompt) {
      this.systemPromptFile = writeSystemPromptFile(systemPrompt);
      args.push("--append-system-prompt-file", this.systemPromptFile);
      args.push("--exclude-dynamic-system-prompt-sections");
    }

    const scopedHome = homeDir ?? this.resolveHome?.();
    const spawnEnv: Record<string, string> = {
      ...harnessSpawnEnv("claude"),
      HOME: resolveAgentHome(scopedHome),
      NODE_ENV: "development",
    };
    scrubEnvAuthForScopedHome(spawnEnv, scopedHome);
    const shaped = applyServiceRouting(spawnEnv, serviceRouting);
    if (serviceRouting) {
      console.log(
        `[claude] service routing: ${serviceRouting.serviceId}/${serviceRouting.billingMode}`
        + ` -> ${serviceRouting.baseUrl}`,
      );
      if (!shaped.credentialDelivered) {
        console.warn(
          `[claude] no credential in the environment for ${serviceRouting.serviceId}`
          + `/${serviceRouting.billingMode} (expected ${serviceRouting.credentialSourceEnv})`,
        );
        this.raiseAuthRequiredOnce();
        return;
      }
    }
    if (autoCreatePr) {
      spawnEnv.SHIPIT_AUTO_CREATE_PR = "1";
    } else {
      delete spawnEnv.SHIPIT_AUTO_CREATE_PR;
    }
    if (sessionStatusCard) {
      spawnEnv.SHIPIT_SESSION_STATUS_CARD = "1";
    } else {
      delete spawnEnv.SHIPIT_SESSION_STATUS_CARD;
    }
    if (sandbox) {
      spawnEnv.SHIPIT_SANDBOX = "1";
    } else {
      delete spawnEnv.SHIPIT_SANDBOX;
    }
    // Only the hook's fallback: this process outlives the merged state it started in, so
    // the hook asks ShipIt at each call (docs/130-block-branch-ops).
    if (guardDestructiveGit) {
      spawnEnv.SHIPIT_GUARD_DESTRUCTIVE_GIT = "1";
    } else {
      delete spawnEnv.SHIPIT_GUARD_DESTRUCTIVE_GIT;
    }
    applyAutoMemory(spawnEnv, opts.autoMemory);
    applyAutoCompactWindow(spawnEnv, opts.autoCompactWindow);
    allowAccountSwitch(spawnEnv);
    hideHarnessCredentialsFromShell(spawnEnv, "claude", serviceRouting);

    console.log("[streaming-claude] spawning:", "claude", args.slice(0, 8).join(" "), "| cwd:", cwd);

    try {
      this.proc = spawn("claude", args, {
        cwd,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      removeFileQuietly(this.systemPromptFile);
      this.systemPromptFile = null;
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
      return;
    }

    this.buffer = "";

    const stdoutText = new StringDecoder("utf8");
    this.proc.stdout?.on("data", (chunk: Buffer) => {
      this.clearWatchdog();
      this.buffer += stdoutText.write(chunk);
      this.drainLines();
    });

    const stderrText = new StringDecoder("utf8");
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      const text = stderrText.write(chunk);
      const trimmed = text.trim();
      if (!trimmed) return;
      this.checkAuthMessages(trimmed);
      console.warn("[streaming-claude] stderr:", trimmed.slice(0, 200));
      this.emit("log", "stderr", trimmed);
    });

    this.proc.on("error", (err) => {
      this.clearWatchdog();
      this.emit("error", err);
    });

    // Log dropped writes without ending the resident session.
    this.proc.stdin?.on("error", (err: NodeJS.ErrnoException) => {
      console.warn(`[streaming-claude] stdin error (${err.code ?? "unknown"}) — message DROPPED`);
      this.emit("log", "server", `Write to the Claude CLI failed (${err.code ?? "unknown"}). The message was not delivered.`);
    });

    this.proc.on("close", (exitCode, signal) => {
      this.clearWatchdog();
      this.drainLines(true);
      removeFileQuietly(this.systemPromptFile);
      this.systemPromptFile = null;
      this.emit("done", exitCodeOf(exitCode, signal));
      this.proc = null;
    });

    this.sendUserMessage(prompt);
  }

  sendUserMessage(text: string): void {
    this.authRaisedThisTurn = false;
    const line = frameUserMessage(text);
    console.log(
      `[streaming-claude] sendUserMessage NDJSON bytes=${line.length} text=${JSON.stringify(text.slice(0, 80))}`,
    );
    this.writeToStdin(line);
    this.armWatchdog();
  }

  writeStdin(data: string): void {
    this.writeToStdin(data);
  }

  interrupt(): void {
    const requestId = `ctrl-${++this.requestIdCounter}-${Date.now()}`;
    const msg = {
      type: "control_request",
      request_id: requestId,
      request: { subtype: "interrupt" },
    };
    this.writeToStdin(`${JSON.stringify(msg)}\n`);

    // Interrupt ends the turn, not the process. A force-kill timer would kill later turns.
  }

  setPermissionMode(cliMode: string): void {
    const requestId = `set-mode-${++this.requestIdCounter}-${Date.now()}`;
    const msg = {
      type: "control_request",
      request_id: requestId,
      request: { subtype: "set_permission_mode", mode: cliMode },
    };
    console.log(`[streaming-claude] setPermissionMode → ${cliMode}`);
    this.writeToStdin(`${JSON.stringify(msg)}\n`);
  }

  /**
   * docs/327 — adds MCP servers to the running CLI, and resolves true only when
   * the CLI confirms them. Verified on CLI 2.1.284: a server sent again with the
   * same config is not restarted, and the servers of `--mcp-config` that a
   * request leaves out stay connected.
   */
  setMcpServers(servers: Record<string, unknown>, timeoutMs = SET_MCP_SERVERS_TIMEOUT_MS): Promise<boolean> {
    if (!this.alive) return Promise.resolve(false);
    const requestId = `set-mcp-${++this.requestIdCounter}-${Date.now()}`;
    return new Promise((resolve) => {
      const settle = (confirmed: boolean): void => {
        clearTimeout(timer);
        this.off("event", onEvent);
        this.off("done", onDone);
        resolve(confirmed);
      };
      const onEvent = (raw: { type?: string; response?: McpSetServersResponse }): void => {
        if (raw.type !== "control_response" || raw.response?.request_id !== requestId) return;
        const errors = raw.response.response?.errors ?? {};
        settle(raw.response.subtype === "success" && Object.keys(errors).length === 0);
      };
      const onDone = (): void => settle(false);
      // A CLI that does not know the request must not leave the caller waiting.
      const timer = setTimeout(() => settle(false), timeoutMs);
      timer.unref();
      this.on("event", onEvent);
      this.on("done", onDone);
      console.log(`[streaming-claude] setMcpServers → ${Object.keys(servers).join(", ") || "(none)"}`);
      this.writeToStdin(`${JSON.stringify({
        type: "control_request",
        request_id: requestId,
        request: { subtype: "mcp_set_servers", servers },
      })}\n`);
    });
  }

  kill(): void {
    this.clearWatchdog();
    if (this.proc) {
      killProcessTree(this.proc, "SIGTERM", { label: "streaming-claude" });
      this.proc = null;
    }
    removeFileQuietly(this.systemPromptFile);
    this.systemPromptFile = null;
  }

  private writeToStdin(data: string): void {
    if (!this.proc) {
      console.warn(
        `[streaming-claude] writeToStdin: no process — message DROPPED (bytes=${data.length})`,
      );
      this.emit(
        "log",
        "server",
        "Live steering write failed: the streaming process is not running. Message dropped.",
      );
      return;
    }
    if (!this.proc.stdin?.writable) {
      console.warn(
        `[streaming-claude] writeToStdin: stdin not writable (destroyed=${this.proc.stdin?.destroyed ?? "?"}, ended=${this.proc.stdin?.writableEnded ?? "?"}) — message DROPPED (bytes=${data.length})`,
      );
      this.emit(
        "log",
        "server",
        "Live steering write failed: stdin is not writable. Message dropped.",
      );
      return;
    }
    const ok = this.proc.stdin.write(data);
    if (!ok) {
      console.warn(
        `[streaming-claude] writeToStdin: write returned false (backpressure, bytes=${data.length})`,
      );
    }
  }

  private armWatchdog(): void {
    this.clearWatchdog();
    this.watchdog = setTimeout(() => {
      console.warn("[streaming-claude] No output within 30s — process may be stuck");
      this.emit("log", "server", "Warning: No output from Claude CLI after 30 seconds. The process may be stuck.");
      this.watchdog = null;
    }, 30_000);
  }

  private clearWatchdog(): void {
    if (this.watchdog) {
      clearTimeout(this.watchdog);
      this.watchdog = null;
    }
  }

  private checkAuthMessages(text: string): void {
    if (textIndicatesProviderEdgeBlock(text)) return;
    const lc = text.toLowerCase();
    if (
      lc.includes("not authenticated") ||
      lc.includes("not logged in") ||
      lc.includes("authentication required") ||
      lc.includes("please login") ||
      lc.includes("unauthorized") ||
      lc.includes("oauth") ||
      lc.includes("sign in")
    ) {
      this.raiseAuthRequiredOnce();
    }
  }

  private drainLines(flush = false): void {
    const lines = this.buffer.split("\n");
    if (!flush) {
      this.buffer = lines.pop() ?? "";
    } else {
      this.buffer = "";
    }

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const event = JSON.parse(trimmed) as ClaudeEvent;
        if (event.type === "result") {
          this.clearWatchdog();
        }
        if (consumeAuthFailureEvent(event, () => this.raiseAuthRequiredOnce())) continue;
        this.emit("event", event);
      } catch {
        if (textIndicatesAuthFailure(trimmed)) {
          this.raiseAuthRequiredOnce();
        }
        console.warn("[streaming-claude] non-JSON line:", trimmed.slice(0, 120));
        this.emit("log", "stdout", trimmed);
      }
    }
  }
}
