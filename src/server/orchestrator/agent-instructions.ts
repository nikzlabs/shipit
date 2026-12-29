import type { AgentId } from "../shared/types.js";
import type { AgentCardMode } from "./agent-card-mode.js";
import { loadPrompt, fillPromptTokens } from "./load-prompt.js";
import { CLAUDE_PARALLEL_SESSIONS_SECTION } from "./agents/claude/system-prompt.js";
import { CODEX_PARALLEL_SESSIONS_SECTION } from "./agents/codex/system-prompt.js";
import { OPENCODE_PARALLEL_SESSIONS_SECTION } from "./agents/opencode/system-prompt.js";
import { OPENCODE2_PARALLEL_SESSIONS_SECTION } from "./agents/opencode2/system-prompt.js";
import { GROK_PARALLEL_SESSIONS_SECTION } from "./agents/grok/system-prompt.js";
import { ANTIGRAVITY_PARALLEL_SESSIONS_SECTION } from "./agents/antigravity/system-prompt.js";

// Settings also uses this builder without app dependency injection.
const PARALLEL_SESSIONS_SECTIONS: ReadonlyMap<AgentId, string> = new Map([
  ["claude", CLAUDE_PARALLEL_SESSIONS_SECTION],
  ["codex", CODEX_PARALLEL_SESSIONS_SECTION],
  ["opencode", OPENCODE_PARALLEL_SESSIONS_SECTION],
  ["opencode2", OPENCODE2_PARALLEL_SESSIONS_SECTION],
  ["grok", GROK_PARALLEL_SESSIONS_SECTION],
  ["antigravity", ANTIGRAVITY_PARALLEL_SESSIONS_SECTION],
]);

export interface AgentSystemInstructionOptions {
  agentId?: AgentId;
  isOps?: boolean;
  isSandbox?: boolean;
  /** docs/303-session-status-card req 21, 25, docs/359-agent-cards-per-session req 4 — which card's section, if any. Absent is "actions". */
  cardMode?: AgentCardMode;
}

const SKELETON = loadPrompt(import.meta.url, "./prompts/skeleton.md");

const OPS_SECTION = loadPrompt(import.meta.url, "./prompts/ops-session.md");
const SANDBOX_SECTION = loadPrompt(import.meta.url, "./prompts/sandbox-session.md");
const GIT_WORKFLOW_STANDARD = loadPrompt(import.meta.url, "./prompts/git-workflow.md");
const GIT_WORKFLOW_SANDBOX = loadPrompt(import.meta.url, "./prompts/git-workflow-sandbox.md");
const GIT_WORKFLOW_OPS = loadPrompt(import.meta.url, "./prompts/git-workflow-ops.md");
const PULL_REQUESTS_STANDARD = loadPrompt(import.meta.url, "./prompts/pull-requests.md");
const PULL_REQUESTS_OPS = loadPrompt(import.meta.url, "./prompts/pull-requests-ops.md");
const PULL_REQUESTS_SANDBOX = loadPrompt(import.meta.url, "./prompts/pull-requests-sandbox.md");
const RELEASES = loadPrompt(import.meta.url, "./prompts/releases.md");
const NEW_PROJECT_BEST_PRACTICE = loadPrompt(import.meta.url, "./prompts/new-project-best-practice.md");
const LIVE_PREVIEW = loadPrompt(import.meta.url, "./prompts/live-preview.md");
const COMPOSE_SERVICES_OPS = loadPrompt(import.meta.url, "./prompts/compose-services-ops.md");
const COMPOSE_SERVICES = loadPrompt(import.meta.url, "./prompts/compose-services.md");
// Static: the granted list lives in ~/.ssh/config, never in the prompt, so the
// frozen variants stay byte-stable (CLAUDE.md, Prompts).
const SSH_HOSTS = loadPrompt(import.meta.url, "./prompts/ssh-hosts.md");
const PROPOSE_ACTIONS = loadPrompt(import.meta.url, "./prompts/propose-actions.md");
const SESSION_STATUS = loadPrompt(import.meta.url, "./prompts/session-status.md");
const FOLLOW_UP_SECTIONS: Record<AgentCardMode, string> = {
  status: SESSION_STATUS,
  actions: PROPOSE_ACTIONS,
  none: "",
};
const CODEX_IMPLIED_ACTION = loadPrompt(
  import.meta.url,
  "./agents/codex/implied-action.md",
);
const IMPLIED_ACTION_SECTIONS: ReadonlyMap<AgentId, string> = new Map([
  ["codex", CODEX_IMPLIED_ACTION],
]);

type SessionMode = "std" | "ops" | "sandbox";

function sessionMode(isOps: boolean, isSandbox: boolean): SessionMode {
  if (isOps) return "ops";
  if (isSandbox) return "sandbox";
  return "std";
}

function renderInstructions(
  agentId: AgentId | undefined,
  mode: SessionMode,
  cardMode: AgentCardMode,
): string {
  const isOps = mode === "ops";
  const isSandbox = mode === "sandbox";

  const parallelSessionsSection = agentId
    ? PARALLEL_SESSIONS_SECTIONS.get(agentId) ?? ""
    : "";

  return fillPromptTokens(SKELETON, {
    OPS_SECTION: isOps ? OPS_SECTION : isSandbox ? SANDBOX_SECTION : "",
    GIT_WORKFLOW: isOps ? GIT_WORKFLOW_OPS : isSandbox ? GIT_WORKFLOW_SANDBOX : GIT_WORKFLOW_STANDARD,
    LIVE_PREVIEW: isOps ? COMPOSE_SERVICES_OPS : isSandbox ? "" : LIVE_PREVIEW,
    COMPOSE_SERVICES: isOps ? "" : COMPOSE_SERVICES,
    SSH_HOSTS,
    PULL_REQUESTS: isOps ? PULL_REQUESTS_OPS : isSandbox ? PULL_REQUESTS_SANDBOX : PULL_REQUESTS_STANDARD,
    RELEASES: isOps || isSandbox ? "" : RELEASES,
    PARALLEL_SESSIONS: parallelSessionsSection,
    IMPLIED_ACTION: agentId ? IMPLIED_ACTION_SECTIONS.get(agentId) ?? "" : "",
    NEW_PROJECT_BEST_PRACTICE: isOps || isSandbox ? "" : NEW_PROJECT_BEST_PRACTICE,
    FOLLOW_UP_ACTIONS: FOLLOW_UP_SECTIONS[cardMode],
  });
}

function variantKey(
  agentId: AgentId | undefined,
  mode: SessionMode,
  cardMode: AgentCardMode,
): string {
  const idPart = agentId && PARALLEL_SESSIONS_SECTIONS.has(agentId) ? agentId : "";
  return `${idPart}|${mode}|${cardMode}`;
}

// Precompute session-fixed variants to keep system prompts byte-stable across turns.
const PRECOMPUTED_INSTRUCTIONS: ReadonlyMap<string, string> = (() => {
  const agentIds: readonly (AgentId | undefined)[] = [
    undefined,
    ...PARALLEL_SESSIONS_SECTIONS.keys(),
  ];
  const modes: readonly SessionMode[] = ["std", "ops", "sandbox"];
  const map = new Map<string, string>();
  for (const id of agentIds) {
    for (const mode of modes) {
      for (const cardMode of Object.keys(FOLLOW_UP_SECTIONS) as AgentCardMode[]) {
        map.set(variantKey(id, mode, cardMode), renderInstructions(id, mode, cardMode));
      }
    }
  }
  return map;
})();

export function buildAgentSystemInstructions(
  options: AgentSystemInstructionOptions = {},
): string {
  return PRECOMPUTED_INSTRUCTIONS.get(
    variantKey(
      options.agentId,
      sessionMode(options.isOps ?? false, options.isSandbox ?? false),
      options.cardMode ?? "actions",
    ),
  )!;
}
