import { randomUUID } from "node:crypto";
import { provisionOpenCodeAccount, revokeOpenCodeAccount } from "./openai-account-delivery.js";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentId, ServiceRouting } from "../shared/types.js";
import { isHarnessCliPresent } from "../shared/installed-harnesses.js";
import { killProcessTree } from "../shared/kill-child.js";
import {
  SHIPIT_PROVIDER_ID,
  applyServiceRouting,
  claudeCliModelId,
  codexProviderArgs,
  scrubHarnessEnvCredentials,
} from "../shared/spawn-routing.js";
import { disjointCodexTokens } from "../shared/codex-token-usage.js";
import { ensureCodexHomeInitialized } from "./agents/codex/home-init.js";
import { CODEX_ONE_SHOT_ARGS } from "./agents/codex/one-shot-args.js";
import { disableOpenCodeSnapshots, opencode2ModelArg, opencodeModelArg, opencodeProviderConfig, isOpenCodeAccountRouting, opencodeAccountConfig, prepareOpenCodeAccountEnv } from "../shared/opencode-spawn-shaping.js";
import { isOpenCodeHarness } from "../shared/opencode-harness.js";
import { openCode2CredentialImport, readOpenCodeAccount } from "../shared/opencode-account.js";
import { parseOpencodeLine, OpencodeTurnAccumulator } from "../shared/opencode-stream.js";
import {
  ANTIGRAVITY_SPAWN_ENV,
  antigravityCliModelId,
  hasAntigravityAccountToken,
  makeAntigravitySpawnHome,
  syncAntigravityModelProvider,
} from "../shared/antigravity-home.js";
import { REDACTION_PLACEHOLDER, redactCredentials } from "../shared/credential-redaction.js";
import { fillPromptTokens, loadPrompt } from "./load-prompt.js";

/** Naming is one short sentence; the cheapest level every offered model accepts. */
const ANTIGRAVITY_NAMING_EFFORT = "low";

interface SessionName {
  slug: string;
  title: string;
}

/** Missing telemetry means unknown usage, not zero cost. */
interface SessionNameUsage {
  durationMs: number;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreateTokens?: number;
}

export interface SessionNameResult {
  /** Null keeps the placeholder title. */
  name: SessionName | null;
  usage?: SessionNameUsage;
  failure?: string;
}

interface SessionNamingTarget {
  harnessId: AgentId;
  model?: string | undefined;
  serviceRouting?: ServiceRouting | undefined;
  credentialSecret?: string | undefined;
  /** Omission uses the orchestrator home, which can select a different account. */
  credentialRoot?: string | undefined;
  /** Claude: run the CLI in a private copy of the account's credentials, not in `credentialRoot` (docs/153). */
  inCredentialCopy?: (<T>(run: (home: string) => Promise<T>) => Promise<T>) | undefined;
}

const PROMPT_TEMPLATE = loadPrompt(import.meta.url, "./session-naming-prompt.md");

export const NO_USABLE_TITLE = "The naming run returned no usable title.";

/**
 * The prompt carries the message it names and never asks the model to read the
 * repository, so it is safe to run with no tools at all — which is what a direct
 * provider call gives it (docs/299 req 2).
 */
export function buildSessionNamePrompt(userMessage: string): string {
  return fillPromptTokens(PROMPT_TEMPLATE, { MESSAGE: userMessage.slice(0, 200) });
}

// The prompt asks for slug first, but a model that answers correctly in the
// other order has still been billed, and a direct call bills per naming run.
const SLUG_FIRST = /\{[^}]*"slug"\s*:\s*"[^"]*"[^}]*"title"\s*:\s*"[^"]*"[^}]*\}/;
const TITLE_FIRST = /\{[^}]*"title"\s*:\s*"[^"]*"[^}]*"slug"\s*:\s*"[^"]*"[^}]*\}/;

/** Null keeps the placeholder title; the caller decides what to say about it. */
export function parseSessionName(text: string): SessionName | null {
  const jsonMatch = SLUG_FIRST.exec(text) ?? TITLE_FIRST.exec(text);
  if (!jsonMatch) {
    console.warn("[session-namer] No JSON found in response:", text.slice(0, 200));
    return null;
  }

  let parsed: { slug?: string; title?: string };
  try {
    parsed = JSON.parse(jsonMatch[0]) as { slug?: string; title?: string };
  } catch {
    console.warn("[session-namer] Unparseable JSON in response:", jsonMatch[0].slice(0, 200));
    return null;
  }
  const slug = typeof parsed.slug === "string"
    ? parsed.slug.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40)
    : null;
  const title = typeof parsed.title === "string"
    ? parsed.title.slice(0, 60)
    : null;

  if (slug && title) return { slug, title };
  console.warn("[session-namer] Invalid parsed result:", parsed);
  return null;
}

/** The harness path: a CLI run from the orchestrator, outside any container. */
export async function generateSessionName(
  userMessage: string,
  target: SessionNamingTarget,
): Promise<SessionNameResult> {
  const result = await runNaming(userMessage, target);
  return result.failure === undefined
    ? result
    : { ...result, failure: withoutCredentials(result.failure, target.credentialSecret) };
}

async function runNaming(userMessage: string, target: SessionNamingTarget): Promise<SessionNameResult> {
  const { harnessId } = target;
  // An OpenCode install's Claude-account naming runs `claude`, which it carries for the login.
  if (!isHarnessCliPresent(harnessId)) {
    console.warn(`[session-namer] ${harnessId} is not installed in this deployment; skipping naming`);
    return { name: null, failure: `${harnessId} is not installed in this deployment.` };
  }

  try {
    const run = await callAgentCli(buildSessionNamePrompt(userMessage), target);
    const usage = run.usage ? { usage: run.usage } : {};
    if (!run.text) {
      return { name: null, ...usage, failure: run.failure ?? "The naming CLI returned nothing." };
    }

    const name = parseSessionName(run.text);
    return name ? { name, ...usage } : { name: null, ...usage, failure: run.failure ?? NO_USABLE_TITLE };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn("[session-namer] Error:", message);
    return { name: null, failure: message };
  }
}

interface CliRun {
  text: string | null;
  usage?: SessionNameUsage;
  failure?: string;
}

async function callAgentCli(prompt: string, target: SessionNamingTarget): Promise<CliRun> {
  const { harnessId, model, serviceRouting } = target;
  switch (harnessId) {
    case "claude": {
      // JSON output includes usage and cost.
      const args = ["-p", prompt, "--output-format", "json", "--no-session-persistence"];
      if (model) args.push("--model", claudeCliModelId(model));
      const opts: CliOptions = { failureFrom: claudeFailure };
      const raw = target.inCredentialCopy
        ? await target.inCredentialCopy((home) => callCli("claude", args, { ...target, credentialRoot: home }, undefined, opts))
        : await callCli("claude", args, target, undefined, opts);
      if (raw.text === null) return raw;
      const parsed = parseClaudeJson(raw.text);
      if (!parsed.usage) return { ...raw, text: parsed.text };
      const durationMs = parsed.usage.durationMs || raw.usage?.durationMs || 0;
      return { text: parsed.text, usage: { ...parsed.usage, durationMs } };
    }
    case "codex": {
      // Serialize first-run initialization with turns using the same home.
      await ensureCodexHomeInitialized(path.join(namingHome(target), ".codex"));
      const args = ["exec", "--json", ...CODEX_ONE_SHOT_ARGS, ...codexProviderArgs(serviceRouting)];
      if (model) args.push("--model", model);
      args.push(prompt);
      const raw = await callCli("codex", args, target, undefined, {
        failureFrom: (stdout) => parseCodexJsonl(stdout).turnFailure,
      });
      if (raw.text === null) return raw;
      const parsed = parseCodexJsonl(raw.text);
      const failure = parsed.failure ? { failure: parsed.failure } : {};
      if (!parsed.usage) return { ...raw, text: parsed.text, ...failure };
      return {
        text: parsed.text,
        usage: { ...parsed.usage, durationMs: raw.usage?.durationMs ?? 0 },
        ...failure,
      };
    }
    case "opencode": {
      const args = ["run", "--format", "json", "--auto"];
      const extraEnv: Record<string, string> = {
        // OpenCode uses PWD before cwd to find its project.
        PWD: "/tmp",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
        OPENCODE_DISABLE_SHARE: "1",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
      };
      let cleanupConfig: (() => void) | undefined;
      if (isOpenCodeAccountRouting(serviceRouting) && model) {
        if (!target.credentialRoot) return { text: null, failure: "ChatGPT account credentials are unavailable." };
        extraEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify(opencodeAccountConfig(model));
        const configPath = path.join(os.tmpdir(), `opencode-naming-${randomUUID()}.json`);
        fs.writeFileSync(configPath, JSON.stringify(opencodeAccountConfig(model)));
        extraEnv.OPENCODE_CONFIG = configPath;
        cleanupConfig = () => fs.rmSync(configPath, { force: true });
        args.push("--model", `openai/${model}`);
      } else if (serviceRouting && model) {
        const provider = opencodeProviderConfig(serviceRouting, model);
        if (!provider) {
          return {
            text: null,
            failure: `OpenCode cannot run ${serviceRouting.serviceId} over style ${serviceRouting.style}.`,
          };
        }
        const configPath = path.join(os.tmpdir(), `opencode-naming-${randomUUID()}.json`);
        fs.writeFileSync(configPath, JSON.stringify({ $schema: "https://opencode.ai/config.json", provider }));
        extraEnv.OPENCODE_CONFIG = configPath;
        cleanupConfig = () => {
          try { fs.unlinkSync(configPath); } catch { /* ignore */ }
        };
        args.push("--model", opencodeModelArg(model));
      } else if (model) {
        args.push("--model", model);
      }
      args.push(prompt);
      // Isolate each run's SQLite store and avoid the home's dangling credential symlink.
      const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-naming-data-"));
      extraEnv.XDG_DATA_HOME = dataHome;
      try {
        if (isOpenCodeAccountRouting(serviceRouting)) provisionOpenCodeAccount(target.credentialRoot!, target.credentialRoot!, serviceRouting.credentialTarget.accountId, dataHome);
        const isolatedTarget = isOpenCodeAccountRouting(serviceRouting) ? { ...target, credentialRoot: dataHome } : target;
        if (isOpenCodeAccountRouting(serviceRouting)) {
          extraEnv.XDG_CONFIG_HOME = path.join(dataHome, "config");
          extraEnv.XDG_CACHE_HOME = path.join(dataHome, "cache");
        }
        const raw = await callCli("opencode", args, isolatedTarget, extraEnv, { failureFrom: opencodeFailure });
        if (raw.text === null) return raw;
        const parsed = parseOpencodeJsonl(raw.text);
        if (!parsed.usage) return { ...raw, text: parsed.text };
        return {
          text: parsed.text,
          usage: { ...parsed.usage, durationMs: raw.usage?.durationMs ?? 0 },
        };
      } finally {
        revokeOpenCodeAccount(target.credentialRoot ?? "", dataHome);
        cleanupConfig?.();
        try { fs.rmSync(dataHome, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
    case "opencode2": {
      // Naming starts no MCP server, so the first-step race that rules out --standalone for turns cannot occur.
      const args = ["run", "--standalone", "--format", "json", "--auto"];
      const config: Record<string, unknown> = { $schema: "https://opencode.ai/config.json", tools: { "*": false } };
      const account = isOpenCodeAccountRouting(serviceRouting);
      if (account && model) {
        if (!target.credentialRoot) return { text: null, failure: "ChatGPT account credentials are unavailable." };
        Object.assign(config, opencodeAccountConfig(model, "opencode2"));
        args.push("--model", opencode2ModelArg("openai", model));
      } else if (serviceRouting && model) {
        const provider = opencodeProviderConfig(serviceRouting, model, "opencode2");
        if (!provider) {
          return { text: null, failure: `OpenCode 2 cannot run ${serviceRouting.serviceId} over style ${serviceRouting.style}.` };
        }
        config.provider = provider;
        args.push("--model", opencode2ModelArg(SHIPIT_PROVIDER_ID, model));
      } else if (model) {
        args.push("--model", model);
      }
      args.push(prompt);
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode2-naming-"));
      const extraEnv: Record<string, string> = {
        PWD: "/tmp",
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_STATE_HOME: path.join(root, "state"),
        OPENCODE_CONFIG_DIR: path.join(root, "config"),
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
      };
      const configPath = path.join(root, "opencode.json");
      extraEnv.OPENCODE_CONFIG = configPath;
      const accountHome = path.join(root, "account");
      const isolated = { ...target, credentialRoot: root };
      try {
        fs.writeFileSync(configPath, JSON.stringify(config));
        if (account) {
          provisionOpenCodeAccount(target.credentialRoot!, target.credentialRoot!, serviceRouting.credentialTarget.accountId, accountHome, "opencode2");
          const { id, json } = openCode2CredentialImport(readOpenCodeAccount(accountHome, serviceRouting.credentialTarget.accountId));
          const importFile = path.join(root, "credential.json");
          fs.writeFileSync(importFile, json, { mode: 0o600 });
          for (const authArgs of [["import", importFile], ["switch", "openai", id]]) {
            const imported = await callCli("opencode2", ["auth", ...authArgs, "--standalone"], isolated, extraEnv, { quiet: true, killTree: true });
            if (imported.text === null) return { text: null, failure: "ChatGPT credentials could not be delivered to OpenCode 2." };
          }
        }
        const raw = await callCli("opencode2", args, account ? isolated : target, extraEnv, { killTree: true, failureFrom: opencodeFailure });
        if (raw.text === null) return raw;
        const parsed = parseOpencodeJsonl(raw.text);
        if (!parsed.usage) return { ...raw, text: parsed.text };
        return { text: parsed.text, usage: { ...parsed.usage, durationMs: raw.usage?.durationMs ?? 0 } };
      } finally {
        if (account) revokeOpenCodeAccount(target.credentialRoot ?? "", accountHome, "opencode2");
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
    case "grok": {
      const args = ["-p", prompt, "--output-format", "json", "--always-approve", "--no-auto-update"];
      if (model) args.push("-m", model);
      // Avoid the home's potentially dangling credential symlink; auth comes from env.
      const grokHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "grok-naming-home-"));
      const extraEnv: Record<string, string> = {
        GROK_HOME: grokHomeDir,
        GROK_DISABLE_AUTOUPDATER: "1",
        GROK_TELEMETRY_ENABLED: "0",
        DISABLE_TELEMETRY: "1",
        GROK_ERROR_REPORTING: "0",
        DISABLE_ERROR_REPORTING: "1",
      };
      if (serviceRouting) extraEnv.GROK_XAI_API_BASE_URL = serviceRouting.baseUrl;
      try {
        const raw = await callCli("grok", args, target, extraEnv);
        if (raw.text === null) return raw;
        const parsed = parseGrokJson(raw.text);
        if (!parsed.usage) return { ...raw, text: parsed.text };
        return {
          text: parsed.text,
          usage: { ...parsed.usage, durationMs: raw.usage?.durationMs ?? 0 },
        };
      } finally {
        try { fs.rmSync(grokHomeDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
    case "antigravity": {
      // The naming run takes the same throwaway home as a turn: its config/ must
      // not collide with a session's, and the durable directory carries the token.
      const credentialHome = namingHome(target);
      const usingKey = !hasAntigravityAccountToken(credentialHome);
      syncAntigravityModelProvider(credentialHome, usingKey);
      const spawnHome = makeAntigravitySpawnHome({ credentialHome, label: "antigravity-naming" });
      if (!spawnHome) return { text: null, failure: "Could not create a home for the Antigravity naming run." };
      const args = ["-p", prompt, "--output-format", "json", "--dangerously-skip-permissions"];
      if (model) {
        args.push("--model", antigravityCliModelId(model));
        // The CLI refuses a base model id without a level.
        args.push("--effort", ANTIGRAVITY_NAMING_EFFORT);
      }
      const extraEnv: Record<string, string> = { ...ANTIGRAVITY_SPAWN_ENV, HOME: spawnHome.home };
      if (serviceRouting) extraEnv.GOOGLE_GEMINI_BASE_URL = serviceRouting.baseUrl;
      try {
        const raw = await callCli("antigravity", args, target, extraEnv);
        if (raw.text === null) return raw;
        const parsed = parseAntigravityJson(raw.text);
        if (!parsed.usage) return { ...raw, text: parsed.text };
        return { text: parsed.text, usage: { ...parsed.usage, durationMs: raw.usage?.durationMs ?? 0 } };
      } finally {
        spawnHome.cleanup();
      }
    }
  }
}

/** `--output-format json` is the bare result object: `response`, `usage`, `status`. */
function parseAntigravityJson(stdout: string): { text: string | null; usage?: SessionNameUsage } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { text: stdout };
  }
  if (typeof parsed !== "object" || parsed === null) return { text: stdout };
  const envelope = parsed as {
    response?: unknown;
    usage?: { input_tokens?: unknown; output_tokens?: unknown; cache_read_tokens?: unknown };
  };
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const input = num(envelope.usage?.input_tokens);
  const output = num(envelope.usage?.output_tokens);
  const cacheRead = num(envelope.usage?.cache_read_tokens);
  const text = typeof envelope.response === "string" ? envelope.response : null;
  if (text === null) return { text: stdout };
  if (input === undefined && output === undefined) return { text };
  return {
    text,
    usage: {
      durationMs: 0,
      ...(input !== undefined ? { inputTokens: input } : {}),
      ...(output !== undefined ? { outputTokens: output } : {}),
      ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    },
  };
}

// Grok returns text; Claude returns result. Their JSON envelopes are not interchangeable.
function parseGrokJson(stdout: string): { text: string | null; usage?: SessionNameUsage } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { text: stdout };
  }
  if (typeof parsed !== "object" || parsed === null) return { text: stdout };
  const envelope = parsed as {
    text?: unknown;
    total_cost_usd?: unknown;
    usage?: {
      input_tokens?: unknown;
      output_tokens?: unknown;
      cache_read_input_tokens?: unknown;
      cache_creation_input_tokens?: unknown;
    };
  };
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const usage: SessionNameUsage = {
    durationMs: 0,
    ...(num(envelope.total_cost_usd) !== undefined ? { costUsd: num(envelope.total_cost_usd) } : {}),
    ...(num(envelope.usage?.input_tokens) !== undefined ? { inputTokens: num(envelope.usage?.input_tokens) } : {}),
    ...(num(envelope.usage?.output_tokens) !== undefined ? { outputTokens: num(envelope.usage?.output_tokens) } : {}),
    ...(num(envelope.usage?.cache_read_input_tokens) !== undefined
      ? { cacheReadTokens: num(envelope.usage?.cache_read_input_tokens) }
      : {}),
    ...(num(envelope.usage?.cache_creation_input_tokens) !== undefined
      ? { cacheCreateTokens: num(envelope.usage?.cache_creation_input_tokens) }
      : {}),
  };
  const text = typeof envelope.text === "string" ? envelope.text : null;
  const hasTelemetry =
    usage.costUsd !== undefined
    || usage.inputTokens !== undefined
    || usage.outputTokens !== undefined;
  if (text === null) return { text: stdout };
  return hasTelemetry ? { text, usage } : { text };
}

function accumulateOpencode(stdout: string): OpencodeTurnAccumulator {
  const acc = new OpencodeTurnAccumulator();
  for (const line of stdout.split("\n")) {
    const event = parseOpencodeLine(line);
    if (event) acc.observe(event);
  }
  return acc;
}

function parseOpencodeJsonl(stdout: string): { text: string | null; usage?: SessionNameUsage } {
  const acc = accumulateOpencode(stdout);
  const text = acc.finalText.length > 0 ? acc.finalText : null;
  if (!acc.sawStepFinish) return { text };
  return {
    text,
    usage: {
      durationMs: 0,
      ...(acc.costUsd > 0 ? { costUsd: acc.costUsd } : {}),
      inputTokens: acc.input,
      outputTokens: acc.output,
      cacheReadTokens: acc.cacheRead,
      cacheCreateTokens: acc.cacheWrite,
    },
  };
}

function opencodeFailure(stdout: string): string | undefined {
  const reason: unknown = accumulateOpencode(stdout).errorMessage;
  return typeof reason === "string" ? reason : undefined;
}

function parseClaudeJson(stdout: string): { text: string | null; usage?: SessionNameUsage } {
  try {
    const parsed = JSON.parse(stdout) as {
      result?: unknown;
      total_cost_usd?: unknown;
      duration_ms?: unknown;
      usage?: {
        input_tokens?: unknown;
        output_tokens?: unknown;
        cache_read_input_tokens?: unknown;
        cache_creation_input_tokens?: unknown;
      };
    };
    if (typeof parsed !== "object" || parsed === null) return { text: stdout };
    const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    const usage: SessionNameUsage = {
      durationMs: num(parsed.duration_ms) ?? 0,
      ...(num(parsed.total_cost_usd) !== undefined ? { costUsd: num(parsed.total_cost_usd) } : {}),
      ...(num(parsed.usage?.input_tokens) !== undefined ? { inputTokens: num(parsed.usage?.input_tokens) } : {}),
      ...(num(parsed.usage?.output_tokens) !== undefined ? { outputTokens: num(parsed.usage?.output_tokens) } : {}),
      ...(num(parsed.usage?.cache_read_input_tokens) !== undefined
        ? { cacheReadTokens: num(parsed.usage?.cache_read_input_tokens) }
        : {}),
      ...(num(parsed.usage?.cache_creation_input_tokens) !== undefined
        ? { cacheCreateTokens: num(parsed.usage?.cache_creation_input_tokens) }
        : {}),
    };
    const hasTelemetry =
      usage.costUsd !== undefined
      || usage.inputTokens !== undefined
      || usage.outputTokens !== undefined;
    return {
      text: typeof parsed.result === "string" ? parsed.result : stdout,
      ...(hasTelemetry ? { usage } : {}),
    };
  } catch {
    return { text: stdout };
  }
}

function claudeFailure(stdout: string): string | undefined {
  const { text } = parseClaudeJson(stdout);
  return text && text !== stdout ? text : undefined;
}

// Codex input includes cached tokens, and output includes reasoning tokens.
// Error items can precede a successful answer; only report them when no answer arrives.
function parseCodexJsonl(stdout: string): {
  text: string | null;
  usage?: SessionNameUsage;
  failure?: string;
  /** Unlike `failure`, never a warning that Codex reported as an error item. */
  turnFailure?: string;
} {
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  let text: string | null = null;
  let errorMessage: string | undefined;
  let turnFailure: string | undefined;
  let usage: SessionNameUsage | undefined;

  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: { type?: unknown; item?: unknown; usage?: unknown; error?: unknown };
    try {
      event = JSON.parse(trimmed) as typeof event;
    } catch {
      continue;
    }
    if (typeof event.type !== "string") continue;

    if (event.type === "item.completed") {
      const item = event.item as { type?: unknown; text?: unknown; message?: unknown } | undefined;
      if (item?.type === "agent_message" && typeof item.text === "string") text = item.text;
      if (item?.type === "error" && typeof item.message === "string") errorMessage = item.message;
      continue;
    }
    if (event.type === "turn.completed") {
      const reported = event.usage as Record<string, unknown> | undefined;
      if (!reported) continue;
      const tokens = disjointCodexTokens({
        inputTokens: num(reported.input_tokens),
        outputTokens: num(reported.output_tokens),
        cachedInputTokens: num(reported.cached_input_tokens),
        cacheWriteInputTokens: num(reported.cache_write_input_tokens),
      });
      if (!tokens) continue;
      usage = {
        durationMs: 0,
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        ...(tokens.cacheRead !== undefined ? { cacheReadTokens: tokens.cacheRead } : {}),
        ...(tokens.cacheWrite !== undefined ? { cacheCreateTokens: tokens.cacheWrite } : {}),
      };
      continue;
    }
    if (event.type === "turn.failed") {
      const err = event.error as { message?: unknown } | undefined;
      if (typeof err?.message === "string") turnFailure = err.message;
    }
  }

  const failure = turnFailure ?? (text === null ? errorMessage : undefined);
  // Preserve titles in plain or mixed output when no failure was reported.
  if (text === null && !failure) return { text: stdout, ...(usage ? { usage } : {}) };
  return {
    text,
    ...(usage ? { usage } : {}),
    ...(failure ? { failure } : {}),
    ...(turnFailure ? { turnFailure } : {}),
  };
}

// Use the orchestrator home; agentHome() defaults to a session-only path.
// Initialization and spawn must resolve the same root.
function namingHome(target: SessionNamingTarget): string {
  return target.credentialRoot ?? process.env.HOME ?? "/root";
}

interface CliOptions {
  /** Report only the exit: the command's output can echo a credential. */
  quiet?: boolean;
  /** The CLI starts a child server; a timeout must stop the whole tree (docs/289). */
  killTree?: boolean;
  failureFrom?: (stdout: string) => string | undefined;
}

const CLI_TIMEOUT_MS = 15_000;

/** The reason is stored in the transcript, and a provider can echo the key it refused. */
function withoutCredentials(reason: string, secret: string | undefined): string {
  return redactCredentials(secret ? reason.replaceAll(secret, REDACTION_PLACEHOLDER) : reason).text;
}

function callCli(
  binary: string,
  args: string[],
  target: SessionNamingTarget,
  extraEnv?: Record<string, string>,
  opts: CliOptions = {},
): Promise<CliRun> {
  const { harnessId, serviceRouting, credentialSecret, credentialRoot } = target;
  const timedOut = `${binary} timed out after ${String(CLI_TIMEOUT_MS / 1000)}s.`;
  return new Promise((resolve) => {
    let settled = false;
    const startedAt = Date.now();
    const finish = (value: CliRun): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    env.HOME = namingHome(target);
    if (extraEnv) Object.assign(env, extraEnv);
    // Ambient API keys can override the selected subscription's login.
    if (credentialRoot) scrubHarnessEnvCredentials(env, harnessId);
    // With this set, the Claude CLI ignores HOME and so the private copy.
    if (target.inCredentialCopy && harnessId === "claude") delete env.CLAUDE_CONFIG_DIR;
    if (serviceRouting && !isOpenCodeAccountRouting(serviceRouting)) {
      // Routing reads the storage variable and writes the harness variable.
      if (credentialSecret && serviceRouting.credentialSourceEnv) env[serviceRouting.credentialSourceEnv] = credentialSecret;
      const shaped = applyServiceRouting(env, serviceRouting);
      if (!shaped.credentialDelivered) {
        console.warn(
          `[session-namer] no credential for ${serviceRouting.serviceId}/${serviceRouting.billingMode}`
          + ` (expected ${serviceRouting.credentialSourceEnv})`,
        );
        finish({ text: null, failure: `No credential for ${serviceRouting.serviceName}.` });
        return;
      }
    }

    if (isOpenCodeAccountRouting(serviceRouting)) prepareOpenCodeAccountEnv(env);
    if (isOpenCodeHarness(harnessId)) disableOpenCodeSnapshots(env);
    try {
      let treeTimer: NodeJS.Timeout | undefined;
      const child = execFile(
        binary,
        args,
        // In tree mode the tree timer bounds the run: execFile's own timeout or buffer
        // kill would signal the CLI alone and orphan its child server.
        opts.killTree
          ? { cwd: "/tmp", env, maxBuffer: Infinity }
          : { timeout: CLI_TIMEOUT_MS, cwd: "/tmp", env, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          if (treeTimer) clearTimeout(treeTimer);
          if (error) {
            if (opts.quiet) {
              console.warn(`[session-namer] ${harnessId} ${args.slice(0, 2).join(" ")} failed (exit ${String(error.code ?? "unknown")})`);
              finish({ text: null, failure: `${binary} ${args.slice(0, 2).join(" ")} failed.` });
              return;
            }
            const stderrTail = typeof stderr === "string"
              ? withoutCredentials(stderr, credentialSecret).slice(-200).trim()
              : "";
            const failureReason = (): string => {
              // Node's own errors, such as a buffer overflow, carry a string code; stdout is then partial.
              if (typeof error.code === "string") return error.message;
              if (error.killed) return timedOut;
              return opts.failureFrom?.(typeof stdout === "string" ? stdout : "") || stderrTail || error.message;
            };
            console.warn(
              `[session-namer] ${harnessId} CLI failed:`,
              error.message,
              stderrTail ? `stderr=${stderrTail}` : "",
            );
            finish({ text: null, failure: failureReason() });
            return;
          }
          finish({
            text: typeof stdout === "string" ? stdout : null,
            usage: { durationMs: Date.now() - startedAt },
          });
        },
      );

      // Close stdin so the CLI does not wait for piped input.
      child.stdin?.end();
      if (opts.killTree) {
        treeTimer = setTimeout(() => {
          killProcessTree(child, "SIGTERM", { label: `${harnessId}-naming` });
          finish({ text: null, failure: timedOut });
        }, CLI_TIMEOUT_MS);
      }

      child.on("error", (err) => {
        console.warn(`[session-namer] ${harnessId} CLI spawn error:`, err.message);
        finish({ text: null, failure: err.message });
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[session-namer] ${harnessId} CLI exception:`, message);
      finish({ text: null, failure: message });
    }
  });
}
