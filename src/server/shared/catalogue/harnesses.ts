// Keep installer rows in docker/agent-cli/install-agent-clis.sh in sync.
import { ANTIGRAVITY_PERMISSION_MODES, CLAUDE_PERMISSION_MODES, GROK_PERMISSION_MODES } from "../types/agent-types.js";
import {
  ANTIGRAVITY_TOOL_NAMES,
  CLAUDE_TOOL_NAMES,
  CODEX_TOOL_NAMES,
  GROK_TOOL_NAMES,
  OPENCODE_TOOL_NAMES,
  OPENCODE2_TOOL_NAMES,
} from "../agent-tool-names.js";
import type { HarnessDef } from "./types.js";

export const HARNESSES = [
  {
    id: "claude",
    name: "Claude Code",
    binary: "claude",
    nativeService: "anthropic",
    // Claude Code 2.1.354 still defaults to Opus 5.5 behind an Opus 5.6 first row (docs/252-custom-models).
    pinsCatalogueDefault: true,
    // Claude appends /v1/messages; catalogue base URLs omit /v1.
    styles: ["anthropic-messages"],
    spawn: {
      credential: {
        // API_KEY sends x-api-key; AUTH_TOKEN sends Bearer. Services may override this.
        string: { kind: "env", name: "ANTHROPIC_API_KEY" },
        account: { kind: "scoped-home" },
      },
      // The CLI consumes [1m]; the service receives the ID without it.
      model: { kind: "flag", flag: "--model" },
      endpoint: { kind: "env", name: "ANTHROPIC_BASE_URL" },
    },
    capabilities: {
      supportsResume: true,
      supportsImages: true,
      supportsSystemPrompt: true,
      supportsPermissionModes: true,
      supportedPermissionModes: CLAUDE_PERMISSION_MODES,
      toolNames: [...CLAUDE_TOOL_NAMES],
      reasoning: {
        label: "Reasoning",
        options: [
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
          { value: "xhigh", label: "Extra high" },
          { value: "max", label: "Max" },
        ],
      },
      supportsReview: true,
      supportsSteering: true,
      startsOwnTurns: true,
      // `--replay-user-messages`, on every spawn (`claude/process.ts`).
      echoesPrompt: true,
      supportsCompaction: true,
      forksAtMessage: true,
      // Measured on 2.1.321: killed at its init, the CLI's file already held the prompt.
      savesPromptAtInit: true,
      codeModePerConversation: true,
      // docs/297 — the CLI's own `/goal`: no pause, no resume, and a set that
      // starts work at once, so it has to ride the turn.
      supportsGoals: true,
      goalActions: { get: "control", clear: "control", set: "turn" },
      // Measured: the CLI records a `/goal` it answers in the thread, so every
      // later resume replays it as a message the user never sent.
      goalReadEntersContext: true,
      skillsDirName: ".claude",
      skillInvocationPrefix: "/",
    },
  },
  {
    id: "codex",
    name: "Codex",
    binary: "codex",
    nativeService: "openai",
    styles: ["openai-responses"],
    spawn: {
      credential: {
        string: { kind: "env", name: "OPENAI_API_KEY" },
        account: { kind: "scoped-home" },
      },
      model: { kind: "turn-payload", field: "model" },
      // Field within a named provider block. Codex appends /responses, so the URL includes /v1.
      endpoint: { kind: "config", key: "base_url" },
    },
    capabilities: {
      supportsResume: true,
      // app-server uses attached image paths, not CLI -i arguments.
      supportsImages: true,
      supportsSystemPrompt: true,
      supportsPermissionModes: false,
      supportedPermissionModes: [],
      toolNames: [...CODEX_TOOL_NAMES],
      reasoning: {
        label: "Reasoning effort",
        options: [
          { value: "none", label: "None" },
          { value: "minimal", label: "Minimal" },
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
          { value: "xhigh", label: "Extra high" },
          { value: "max", label: "Max" },
        ],
      },
      supportsReview: true,
      supportsSteering: true,
      // Late assistant events after turn/completed belong to the finished turn.
      startsOwnTurns: false,
      supportsCompaction: true,
      supportsGoals: true,
      skillsDirName: ".codex",
      skillInvocationPrefix: "$",
    },
  },
  // Before `opencode`: list order is the tie-break for a model both offer (docs/269 req 5).
  {
    id: "opencode2",
    name: "OpenCode 2",
    // `@opencode/cli` also installs an `opencode` bin; the installer points that name at v1.
    binary: "opencode2",
    nativeService: "opencode",
    styles: ["openai-chat-completions", "anthropic-messages", "openai-responses"],
    spawn: {
      credential: {
        string: { kind: "env", name: "OPENCODE_PROVIDER_API_KEY", styles: ["openai-chat-completions", "anthropic-messages", "openai-responses"] },
        // ChatGPT through a Codex projection; Claude through the session's `claude` CLI (docs/340).
        account: { kind: "scoped-home", styles: ["openai-responses", "anthropic-messages"] },
      },
      // shipit/<modelId>#<variant>; accounts use openai/ (ChatGPT) or claude-agent/ (Claude).
      model: { kind: "flag", flag: "--model" },
      endpoint: { kind: "config-file", path: "opencode.json", pointer: "/provider/shipit/options/baseURL" },
    },
    capabilities: {
      supportsResume: true,
      // probed on 2.1.1 — a PNG read by `read` reached a mock provider as image content.
      supportsImages: true,
      supportsSystemPrompt: true,
      supportsPermissionModes: false,
      supportedPermissionModes: [],
      toolNames: [...OPENCODE2_TOOL_NAMES],
      reasoning: {
        label: "Reasoning variant",
        options: [
          { value: "none", label: "None" },
          { value: "minimal", label: "Minimal" },
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
          { value: "xhigh", label: "Extra high" },
          { value: "max", label: "Max" },
        ],
      },
      // structural on 2.1.1 — `shell` takes a `timeout` (0 disables) and `subagent` starts a
      // fresh context; the depth-0 review probe needs a live model (docs/269 checklist).
      supportsReview: true,
      // probed on 2.2.5 — a `delivery: "steer"` prompt on the turn's server is read at the
      // next step boundary and `run --server` ends normally; planning#707.
      supportsSteering: true,
      // structural — the server lives for one turn.
      startsOwnTurns: false,
      // probed on 2.1.1 — POST /api/session/{id}/compact on the turn's server.
      supportsCompaction: true,
      skillsDirName: ".opencode",
      skillInvocationPrefix: "/",
    },
  },
  {
    id: "opencode",
    name: "OpenCode",
    binary: "opencode",
    // Native service does not imply account login support; unshaped spawns cannot authenticate.
    nativeService: "opencode",
    // OpenCode appends /messages; its adapter adds /v1 to Anthropic catalogue URLs.
    styles: ["openai-chat-completions", "anthropic-messages", "openai-responses"],
    spawn: {
      credential: {
        string: { kind: "env", name: "OPENCODE_PROVIDER_API_KEY", styles: ["openai-chat-completions", "anthropic-messages", "openai-responses"] },
        account: { kind: "scoped-home", styles: ["openai-responses"] },
      },
      // String routes use shipit/<modelId>; ChatGPT accounts use openai/<modelId>.
      model: { kind: "flag", flag: "--model" },
      endpoint: { kind: "config-file", path: "opencode.json", pointer: "/provider/shipit/options/baseURL" },
    },
    capabilities: {
      supportsResume: true,
      // Requires image input modalities in the adapter's provider block.
      supportsImages: true,
      supportsSystemPrompt: true,
      supportsPermissionModes: false,
      supportedPermissionModes: [],
      toolNames: [...OPENCODE_TOOL_NAMES],
      // Unknown variants are silently ignored; the adapter must declare this map.
      reasoning: {
        label: "Reasoning variant",
        options: [
          { value: "none", label: "None" },
          { value: "minimal", label: "Minimal" },
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
          { value: "xhigh", label: "Extra high" },
          { value: "max", label: "Max" },
        ],
      },
      supportsReview: true,
      supportsSteering: false,
      startsOwnTurns: false,
      // Uses POST /session/{id}/summarize; /compact and --command compact do not work.
      supportsCompaction: true,
      skillsDirName: ".opencode",
      skillInvocationPrefix: "/",
    },
  },
  {
    id: "grok",
    name: "Grok Build",
    binary: "grok",
    nativeService: "xai",
    // Turns use chat/completions; title side-calls use responses. Base URLs include /v1.
    styles: ["openai-chat-completions", "openai-responses"],
    spawn: {
      credential: {
        string: { kind: "env", name: "XAI_API_KEY" },
        // Scrub XAI_API_KEY: it overrides the account's auth.json.
        account: { kind: "scoped-home" },
      },
      model: { kind: "flag", flag: "-m" },
      endpoint: { kind: "env", name: "GROK_XAI_API_BASE_URL" },
    },
    capabilities: {
      supportsResume: true,
      // Image blocks were accepted but not delivered as vision in the controlled probe.
      supportsImages: false,
      supportsSystemPrompt: true,
      supportsPermissionModes: true,
      supportedPermissionModes: GROK_PERMISSION_MODES,
      toolNames: [...GROK_TOOL_NAMES],
      // Key-billed turns drop effort; use reasoningOptionsFor to apply this gate.
      reasoning: {
        label: "Reasoning",
        options: [
          { value: "xhigh", label: "Extra high" },
          { value: "high", label: "High" },
          { value: "medium", label: "Medium" },
          { value: "low", label: "Low" },
        ],
        billingModes: ["sub"],
      },
      supportsReview: true,
      supportsSteering: false,
      startsOwnTurns: false,
      // /compact is intercepted. Wire metadata says "auto" even for manual requests.
      supportsCompaction: true,
      supportsGoals: true,
      // docs/298 — measured: get/pause/clear answer locally at zero cost, while set
      // and resume run the planner, implementer and verifier, so they need a turn.
      goalActions: { get: "control", pause: "control", clear: "control", set: "turn", resume: "turn" },
      skillsDirName: ".grok",
      skillInvocationPrefix: "/",
    },
  },
  {
    id: "antigravity",
    name: "Antigravity",
    binary: "antigravity",
    nativeService: "google",
    // The CLI appends /v1beta/models/<id>:streamGenerateContent; the catalogue
    // base URL is the bare host (docs/302).
    styles: ["gemini-generate-content"],
    spawn: {
      credential: {
        // The key alone is not enough: the adapter also writes
        // {"modelProvider":"gemini"} into the spawn home's settings.json.
        string: { kind: "env", name: "GEMINI_API_KEY" },
        // A plain token file under the linked .gemini root.
        account: { kind: "scoped-home" },
      },
      model: { kind: "flag", flag: "--model" },
      endpoint: { kind: "env", name: "GOOGLE_GEMINI_BASE_URL" },
    },
    capabilities: {
      supportsResume: true,
      // not-wired — no image flag and the <attached_images> block is untested;
      // planning#543 tracks the negative-control probe.
      supportsImages: false,
      // Standing instructions ride the per-spawn plugin's rules/AGENTS.md.
      supportsSystemPrompt: true,
      supportsPermissionModes: true,
      supportedPermissionModes: ANTIGRAVITY_PERMISSION_MODES,
      toolNames: [...ANTIGRAVITY_TOOL_NAMES],
      reasoning: {
        label: "Reasoning",
        options: [
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
          { value: "xhigh", label: "Extra high" },
        ],
      },
      // probed on 1.1.27 — the docs/266 item-15 depth-0 probe ran the verbatim
      // composeReviewMessage in a real session container: the CLI composed the
      // heredoc, ran `shipit agent run --role reviewer` twice, polled it with
      // `manage_task {Action: "status"}` while it was backgrounded, read the
      // reviewer's markdown off stdout and applied the fixes — one 419 s turn,
      // no MCP tool (docs/301 probes/review.ndjson).
      supportsReview: true,
      // structural — one process per turn, so there is no channel to steer.
      supportsSteering: false,
      // structural — the process exits at turn end.
      startsOwnTurns: false,
      // probed on 1.2.2 — /compact reaches the model as plain user text and no
      // summary step runs (docs/301 probes/compact-b.ndjson).
      supportsCompaction: false,
      // not-wired — the CLI has a /goal command; planning#543 tracks the docs/297 shape.
      supportsGoals: false,
      // The CLI reads no workspace skills; disclosure runs through the plugin.
      skillsDirName: ".claude",
      skillInvocationPrefix: "/",
    },
  },
] as const satisfies readonly HarnessDef[];
