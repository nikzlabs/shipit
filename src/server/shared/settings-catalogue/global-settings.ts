import type { VoiceDeliveryMode } from "../types/voice-note-types.js";
import { DEFAULT_VOICE_DELIVERY_MODE } from "../types/voice-note-types.js";
import { bool, enumOf, gitIdentity, modelSelection, numeric, text } from "./value-types.js";
import { defineSetting, isPayloadDeclaration, plain, userText } from "./types.js";
import { VOICE_NOTES_ORDER } from "./voice-settings.js";
import { CONNECTED_SERVICES } from "./integrations-settings.js";
import { DEFAULT_AGENT_COMMENT_PREFIX } from "../agent-comment-prefix.js";
import { DEFAULT_COMPACTION_MIN_CONTEXT_TOKENS } from "../compaction-threshold.js";
import { DEFAULT_ISSUE_CHECK_MINUTES } from "../issue-check.js";
import type {
  AnyPayloadDeclaration,
  AnySettingDeclaration,
  NonPayloadStore,
  SettingValue,
} from "./types.js";

/**
 * Every global setting stored as a single value. Labels and descriptions are the
 * words the dialog shows, so the agent and the user read the same thing (req 7).
 *
 * Only the settings stored ONCE are here, because only those derive the payload.
 * A setting a panel of its own owns — a collection, a per-service routing map,
 * a project or a browser value — is declared beside its panel
 * (`services-settings.ts` and its siblings) and reaches the agent through
 * `registry.ts`.
 */
export const GLOBAL_SETTINGS = {
  /*
    First on the Advanced tab because its section is: the update panel's own
    chrome — the running version, Check for Updates, the changelog — belongs
    beside the channel it acts on, and a group's place is where its first
    declaration is (docs/308-data-driven-settings req 11).
  */
  "advanced.releaseChannel": defineSetting({
    key: "advanced.releaseChannel",
    tab: "advanced",
    section: "Software Updates",
    scope: "global",
    label: "Release channel",
    description: "Which ShipIt releases this install follows.",
    type: enumOf({
      default: "stable",
      options: [
        // "Recommended" rides in the option's own words: the dialog renders
        // these, so a badge beside them would be copy with no declaration.
        { value: "stable", label: "Stable", description: "Vetted releases, fewer updates. Recommended." },
        { value: "edge", label: "Edge", description: "Latest changes from main, updated continuously." },
      ],
    }),
    store: { kind: "own-route", method: "POST", path: "/api/updates/channel", bodyField: "channel" },
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "advanced.enableSubAgents": defineSetting({
    key: "advanced.enableSubAgents",
    tab: "advanced",
    section: "Agent",
    scope: "global",
    label: "Allow spawning another agent for a sub-task",
    description:
      "Lets the agent in a session spawn another agent for a one-shot sub-task (e.g. a "
      + "second-opinion review from a different model). The spawned agent runs with full tool "
      + "access and its work is committed under your session's agent. Enabling this means a "
      + "session container can briefly hold credentials for both agents.",
    type: bool({ default: true }),
    store: { kind: "credential-store", field: "enableSubAgents" },
    wire: "enableSubAgents",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  // docs/324-agent-requested-compaction req 11.
  "advanced.agentCompaction": defineSetting({
    key: "advanced.agentCompaction",
    tab: "advanced",
    section: "Agent",
    scope: "global",
    label: "Let the agent compact its own context",
    description:
      "Lets the agent compact its context itself with the shipit compact command, at a point it chooses — "
      + "for example between two features — keeping the instructions it names. The compaction "
      + "runs after the agent's turn, and only on a context of at least \"Minimum context for "
      + "ShipIt's compactions\" (200K tokens by default), except when you ask the agent to "
      + "compact. The harness's automatic compaction and your own /compact work either way.",
    type: bool({ default: false }),
    store: { kind: "credential-store", field: "agentCompaction" },
    wire: "agentCompaction",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  // docs/333-idle-compaction req 5.
  "advanced.idleCompaction": defineSetting({
    key: "advanced.idleCompaction",
    tab: "advanced",
    section: "Agent",
    scope: "global",
    label: "Compact idle sessions before the prompt cache expires",
    description:
      "When a session's context is at least \"Minimum context for ShipIt's compactions\" "
      + "(200K tokens by default) and nobody has used it for most of its prompt cache's lifetime, ShipIt compacts the context shortly before the cache expires, "
      + "so the next message does not read the whole conversation again at full price. The "
      + "transcript shows each compaction. Only caches that live 30 minutes or more qualify; "
      + "Grok sessions are not compacted.",
    type: bool({ default: false }),
    store: { kind: "credential-store", field: "idleCompaction" },
    wire: "idleCompaction",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  // docs/345-compaction-settings req 1.
  "advanced.compactionMinContextTokens": defineSetting({
    key: "advanced.compactionMinContextTokens",
    tab: "advanced",
    section: "Agent",
    scope: "global",
    label: "Minimum context for ShipIt's compactions",
    description:
      "ShipIt compacts a session's context by itself — after a merge, when the agent asks with "
      + "shipit compact, and when a session is idle — only when the context is at least this "
      + "many tokens. Your own /compact, and a compaction you ask the agent for, run at any "
      + "size. The harness's own automatic compaction is not affected.",
    type: numeric({ default: DEFAULT_COMPACTION_MIN_CONTEXT_TOKENS, min: 0, integer: true, unit: "tokens" }),
    store: { kind: "credential-store", field: "compactionMinContextTokens" },
    wire: "compactionMinContextTokens",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  // docs/345-compaction-settings req 2. Claude Code reads a smaller value as its 100K minimum.
  "advanced.claudeAutoCompactWindow": defineSetting({
    key: "advanced.claudeAutoCompactWindow",
    tab: "advanced",
    section: "Agent",
    scope: "global",
    label: "Claude Code auto-compact window",
    description:
      "The context size, in tokens, at which Claude Code compacts the conversation by itself. "
      + "Empty keeps Claude Code's own window for the model. At least 100,000; when the model's "
      + "context window is smaller, Claude Code uses that. A session picks up a change at its "
      + "next turn. Other agents are not affected.",
    type: numeric({ default: null, nullable: true, min: 100_000, integer: true, unit: "tokens" }),
    store: { kind: "credential-store", field: "claudeAutoCompactWindow" },
    wire: "claudeAutoCompactWindow",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  // docs/342-transient-provider-retry req 1.
  "advanced.retryTransientProviderErrors": defineSetting({
    key: "advanced.retryTransientProviderErrors",
    tab: "advanced",
    section: "Agent",
    scope: "global",
    label: "Continue automatically after a temporary provider error",
    description:
      "When a model call fails with a temporary provider error — a Cloudflare block page, an "
      + "overloaded model, or a 5xx server error — and that stops the agent, ShipIt asks the agent "
      + "to continue where it stopped, in the same conversation, after 30 seconds, 2 minutes and "
      + "5 minutes, then gives up. The transcript shows each attempt, and a waiting attempt shows "
      + "above the message box with a Cancel button; your next message cancels it too, and Stop "
      + "ends the retries. The message you sent is never sent again.",
    type: bool({ default: false }),
    store: { kind: "credential-store", field: "retryTransientProviderErrors" },
    wire: "retryTransientProviderErrors",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "advanced.claudeMemory": defineSetting({
    key: "advanced.claudeMemory",
    tab: "advanced",
    section: "Agent",
    scope: "global",
    label: "Claude Code memory",
    description:
      "Lets Claude Code keep its own memory: notes it writes about you and the project and "
      + "reads again in later conversations. Off, Claude Code neither reads nor writes that "
      + "memory; the notes already written stay on disk. A session picks up the change at its "
      + "next turn, and every Claude Code run ShipIt starts for it follows the setting. Other "
      + "agents are not affected.",
    type: bool({ default: true }),
    store: { kind: "credential-store", field: "claudeMemory" },
    wire: "claudeMemory",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "advanced.liveSteering": defineSetting({
    key: "advanced.liveSteering",
    tab: "advanced",
    section: "Agent",
    scope: "global",
    label: "Inject messages mid-turn",
    description:
      "Send a message while the agent is running to steer it without waiting for the turn to "
      + "finish. On by default — it also keeps the agent process alive across interrupts so "
      + "answering an AskUserQuestion or continuing after a stop works cleanly. Toggle off to "
      + "return to the queue-based mode (one process per turn).",
    type: bool({ default: true }),
    store: { kind: "credential-store", field: "liveSteering" },
    wire: "liveSteering",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  // docs/341-code-mode-setting reqs 2, 4-6: one per harness whose Code Mode runs in ShipIt.
  "advanced.codeMode.opencode2": defineSetting({
    key: "advanced.codeMode.opencode2",
    tab: "advanced",
    section: "Code Mode",
    scope: "global",
    label: "Code Mode for OpenCode 2",
    description:
      "The agent calls MCP tools, such as the browser and ShipIt's own, from short JavaScript "
      + "programs instead of one call at a time, which saves model round-trips. The chat shows "
      + "one Code card with the program and its result, not a card per tool call. "
      + "Applies from each session's next turn.",
    type: bool({ default: true }),
    store: { kind: "credential-store", field: "codeModeOpencode2" },
    wire: "codeModeOpencode2",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "advanced.codeMode.claude": defineSetting({
    key: "advanced.codeMode.claude",
    tab: "advanced",
    section: "Code Mode",
    scope: "global",
    label: "Code Mode for Claude Code",
    description:
      "Turns on Claude Code's experimental Code Mode, in which the agent runs its tools from "
      + "short JavaScript programs. Needs Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.2 or later, "
      + "directly on Anthropic; other models and services keep the ordinary tools. Each "
      + "conversation keeps the value it started with. A Code Mode conversation cannot "
      + "continue on a model or service without Code Mode.",
    type: bool({ default: false }),
    store: { kind: "credential-store", field: "codeModeClaude" },
    wire: "codeModeClaude",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "advanced.codeMode.codex": defineSetting({
    key: "advanced.codeMode.codex",
    tab: "advanced",
    section: "Code Mode",
    scope: "global",
    label: "Code Mode for Codex",
    description:
      "Turns on Codex's Code Mode, in which the agent runs its tools from short JavaScript "
      + "programs. Codex marks it as still under development. Applies from each session's "
      + "next turn.",
    type: bool({ default: false }),
    store: { kind: "credential-store", field: "codeModeCodex" },
    wire: "codeModeCodex",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "advanced.codeMode.opencode": defineSetting({
    key: "advanced.codeMode.opencode",
    tab: "advanced",
    section: "Code Mode",
    scope: "global",
    label: "Code Mode for OpenCode 1",
    description:
      "Turns on OpenCode 1's experimental Code Mode, in which the agent calls MCP tools from "
      + "short JavaScript programs. Applies from each session's next turn.",
    type: bool({ default: false }),
    store: { kind: "credential-store", field: "codeModeOpencode" },
    wire: "codeModeOpencode",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  /*
    Inside Automation, and leading it: every row in that group is ShipIt acting
    on a pull request without being asked, and the group reads in the order a PR
    lives — opened, checks fixed, conflicts resolved, branch reset after merge.

    The key keeps its `integrations.` prefix, which is the name the agent
    addresses the setting by; req 8 holds the agent's view still.
  */
  "integrations.autoCreatePr": defineSetting({
    key: "integrations.autoCreatePr",
    tab: "advanced",
    section: "Automation",
    scope: "global",
    label: "Auto-create PR after every meaningful turn",
    description:
      "When the agent finishes a turn that changes files, ShipIt opens a pull request "
      + "automatically.",
    type: bool({ default: false }),
    store: { kind: "credential-store", field: "autoCreatePr" },
    wire: "autoCreatePr",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  // docs/346-agent-comment-prefix req 3.
  "integrations.agentCommentPrefix": defineSetting({
    key: "integrations.agentCommentPrefix",
    tab: "integrations",
    section: CONNECTED_SERVICES,
    // Below GitHub and Linear, whose comments it is about.
    order: 1,
    scope: "global",
    label: "Agent comment prefix",
    description:
      "ShipIt puts this text at the start of every comment an agent writes on an issue, on GitHub "
      + "and Linear, or on a pull request, so nobody takes it for a comment you wrote yourself. The "
      + "comments ShipIt posts on an issue when a session starts or stops and when a pull request "
      + "merges get it too. It is used exactly as typed, spaces and line breaks included. Leave it "
      + "empty for no prefix. Comments you write in ShipIt yourself never get one.",
    type: text({ maxLength: 500, default: DEFAULT_AGENT_COMMENT_PREFIX }),
    store: { kind: "credential-store", field: "agentCommentPrefix" },
    wire: "agentCommentPrefix",
    emits: userText("The user's own words, which every agent comment already carries."),
    propose: { kind: "yes" },
  }),

  // docs/350-issue-event-triggers req 28.
  "integrations.issueCheckMinutes": defineSetting({
    key: "integrations.issueCheckMinutes",
    tab: "integrations",
    section: "Issue rules",
    order: 2,
    scope: "global",
    label: "Time between issue checks",
    description:
      "How often ShipIt looks for new comments, labels and statuses on the trackers that your issue "
      + "rules read. A rule acts at the next check, so a shorter time answers sooner. It applies to "
      + "every rule.",
    type: numeric({ default: DEFAULT_ISSUE_CHECK_MINUTES, min: 1, max: 60, integer: true, unit: "minutes" }),
    store: { kind: "credential-store", field: "issueCheckMinutes" },
    wire: "issueCheckMinutes",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "advanced.autoFixCi": defineSetting({
    key: "advanced.autoFixCi",
    tab: "advanced",
    section: "Automation",
    scope: "global",
    label: "Auto-fix CI when checks fail",
    description:
      "When a PR's checks fail and the agent isn't busy, fetches the failing logs and asks the "
      + "agent to fix them. Retries up to three times per commit.",
    type: bool({ default: false }),
    store: { kind: "credential-store", field: "autoFixCi" },
    wire: "autoFixCi",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  // docs/349-start-session-assigns-issue req 6.
  "advanced.assignIssueOnStart": defineSetting({
    key: "advanced.assignIssueOnStart",
    tab: "advanced",
    section: "Automation",
    scope: "global",
    label: "Assign the issue when a session starts from it",
    description:
      "Shows everybody on the tracker who has an issue. When you start a session from an issue, "
      + "ShipIt assigns it to you if nobody has it, asks first if somebody else has it, and comments on it "
      + "with the session's branch and repository. When you archive the session before a "
      + "pull request merged, ShipIt offers to give the issue back.",
    type: bool({ default: true }),
    store: { kind: "credential-store", field: "assignIssueOnStart" },
    wire: "assignIssueOnStart",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "advanced.sessionStatusCard": defineSetting({
    key: "advanced.sessionStatusCard",
    tab: "advanced",
    section: "Agent",
    scope: "global",
    label: "Session status card",
    description:
      "Shows an agent-written card just above the composer with what the session is about, "
      + "what needs you, and the follow-up actions the agent offers. While it is on, the agent "
      + "offers actions through that card instead of the follow-up-actions card.",
    type: bool({ default: false }),
    store: { kind: "credential-store", field: "sessionStatusCard" },
    wire: "sessionStatusCard",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "advanced.autoResolveConflicts": defineSetting({
    key: "advanced.autoResolveConflicts",
    tab: "advanced",
    section: "Automation",
    scope: "global",
    label: "Auto-resolve conflicts when the base branch moves",
    description:
      "Detects when the PR can no longer merge cleanly. When the agent isn't busy, runs a rebase "
      + "and asks the agent to fix any conflicts. Force-pushes the result.",
    type: bool({ default: false }),
    store: { kind: "credential-store", field: "autoResolveConflicts" },
    wire: "autoResolveConflicts",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "advanced.autoResetMergedBranch": defineSetting({
    key: "advanced.autoResetMergedBranch",
    tab: "advanced",
    section: "Automation",
    scope: "global",
    label: "Start from the latest base after a merge",
    description:
      "When you continue a session whose PR already merged and the branch hasn't moved since, "
      + "this does two things before the next turn: resets the branch to the latest base, so the "
      + "agent builds on current code, and compacts the agent's context when it is at least "
      + "\"Minimum context for ShipIt's compactions\" (200K tokens by default), so the shipped "
      + "work stops filling it. A checkbox in the composer skips the reset for "
      + "one message, and another "
      + "turns the compaction off for that session until you turn it on again.",
    type: bool({ default: true }),
    store: { kind: "credential-store", field: "autoResetMergedBranch" },
    wire: "autoResetMergedBranch",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  // docs/325-session-gpu-access req 5.
  "advanced.sessionGpu": defineSetting({
    key: "advanced.sessionGpu",
    tab: "advanced",
    // Beside the memory budget: the two rows about the install, not a session's agent.
    order: 1,
    scope: "global",
    label: "GPU access",
    description:
      "Gives this machine's NVIDIA GPU to every new session: the agent's container, Compose "
      + "services that declare a GPU, and containers the agent starts through Docker. Docker on "
      + "this machine must support GPUs — Docker Desktop with the WSL 2 backend, or Docker Engine "
      + "with the NVIDIA Container Toolkit. When Docker cannot give the GPU, the session starts "
      + "without it and says why. On WSL2 the agent's built-in browser then draws WebGL on the GPU, "
      + "so its screenshots of WebGL content are not pixel-identical to software-drawn ones. "
      + "A running session gets the change when its container next starts.",
    type: bool({ default: false }),
    store: { kind: "credential-store", field: "sessionGpu" },
    wire: "sessionGpu",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "advanced.memoryBudgetMb": defineSetting({
    key: "advanced.memoryBudgetMb",
    tab: "advanced",
    // Last on the tab, before the hand-placed Reset Container: with GPU access,
    // one of the two rows about the install rather than about a session's agent.
    order: 1,
    // Stored in MB and shown in GB, with an explicit Save (inventory.md P4).
    component: "memory-budget",
    scope: "global",
    label: "Memory budget",
    description:
      "Memory ShipIt may use in total, in MB — sessions, previews and all. Inside the budget "
      + "nothing is stopped for being idle, so an idle session keeps its preview running. Over it, "
      + "the longest-idle session gives up its agent container first, its preview only if that was "
      + "not enough. Null follows this install's default — half the machine on a local install, "
      + "the whole machine on a server. The dialog shows the same value in GB.",
    // No minimum: a value under 1 MB has always meant "unset", not a refusal.
    type: numeric({ default: null, nullable: true, unsetBelow: 1, integer: true, unit: "MB" }),
    store: { kind: "credential-store", field: "memoryBudgetMb" },
    wire: "memoryBudgetMb",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "git.identity": defineSetting({
    key: "git.identity",
    tab: "git",
    scope: "global",
    label: "Git identity",
    description: "Git identity used for automatic commits in all sessions.",
    type: gitIdentity(),
    store: { kind: "git-config" },
    wire: "gitIdentity",
    emits: userText("The name and email the user chose for their own commits."),
    propose: { kind: "yes" },
  }),

  /*
    Leads the Instructions tab, above the two boxes. Its own disclosure — the
    built-in text, which is not a setting — is a `rowNote` and so renders
    beneath it wherever it sits; slice 3 put the toggle last only because
    `rowNotes` did not exist yet and a section note renders above its rows.
  */
  "instructions.agentInstructionsEnabled": defineSetting({
    key: "instructions.agentInstructionsEnabled",
    tab: "instructions",
    scope: "global",
    label: "ShipIt Agent Instructions",
    description:
      "Built-in context sent with every message to help the agent understand the ShipIt "
      + "environment.",
    type: bool({ default: true }),
    store: { kind: "credential-store", field: "agentSystemInstructionsEnabled" },
    wire: "agentSystemInstructionsEnabled",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "instructions.userInstructions": defineSetting({
    key: "instructions.userInstructions",
    tab: "instructions",
    scope: "global",
    label: "Your Instructions",
    description:
      "Custom instructions sent to the agent with every message. Use them to define project "
      + "conventions, preferred libraries, or style guidelines.",
    type: text({ maxLength: 50_000, noun: "System prompt", trim: true }),
    store: { kind: "system-prompt-file", promptScope: "standard" },
    wire: "systemPrompt",
    emits: userText("The user's own instructions, shown because they are theirs."),
    propose: { kind: "yes" },
  }),

  "instructions.opsInstructions": defineSetting({
    key: "instructions.opsInstructions",
    tab: "instructions",
    scope: "global",
    label: "Ops Session Instructions",
    description:
      "Sent in an ops session instead of Your Instructions, which can contradict the read-only "
      + "host-debugging contract an ops session already carries. Leave it empty to send no "
      + "instructions of your own in an ops session.",
    type: text({ maxLength: 50_000, noun: "Ops session prompt", trim: true }),
    store: { kind: "system-prompt-file", promptScope: "ops" },
    wire: "systemPromptOps",
    emits: userText("The user's own instructions, shown because they are theirs."),
    propose: { kind: "yes" },
  }),

  "voice.deliveryMode": defineSetting({
    key: "voice.deliveryMode",
    tab: "voice",
    section: "Voice notes",
    // Leads the section its three siblings share the rank of: delivery is the
    // choice the webhook and hands-free answer to.
    order: VOICE_NOTES_ORDER,
    scope: "global",
    label: "Delivery",
    description: "Where a voice note goes when the agent records one.",
    type: enumOf({
      default: DEFAULT_VOICE_DELIVERY_MODE,
      options: [
        { value: "native", label: "Native — inline note in ShipIt" },
        { value: "external", label: "External — webhook only" },
        { value: "both", label: "Both" },
      ],
    }),
    store: { kind: "credential-store", field: "voiceDeliveryMode" },
    wire: "voiceDeliveryMode",
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "services.nonTurnModel": defineSetting({
    key: "services.nonTurnModel",
    tab: "services",
    // The model choice has no options in the declaration, so no control the value
    // kind alone could carry: which models are offered, what the pin resolves onto
    // and whether it still runs are all this setting's own (docs/308 slice 6b).
    component: "background-work",
    // Beneath the Model providers panel, because it draws on the credentials
    // that panel holds: pick the model after the accounts that can run it.
    order: 1,
    scope: "global",
    label: "Background work",
    description:
      "What ShipIt runs for its own work, such as naming a session or writing a pull-request "
      + "description. Null follows the install instead of pinning a model.",
    type: modelSelection(),
    store: { kind: "credential-store", field: "nonTurnModel" },
    wire: "nonTurnModel",
    // The payload has always omitted an unset pin; clients read null as "clear this".
    omitWhenNull: true,
    emits: plain(),
    propose: { kind: "yes" },
  }),

  "network.egressContained": defineSetting({
    key: "network.egressContained",
    tab: "network",
    scope: "global",
    label: "Contain outbound network access",
    description:
      "On (recommended): default-deny egress with an allowlist and inline prompts. Off: "
      + "any internet host, no allowlist, no prompts. Either way, sessions cannot reach this machine, private "
      + "networks or the tailnet. Applies the next time each session's container starts.",
    type: bool({ default: true }),
    store: { kind: "own-route", method: "PUT", path: "/api/egress/settings", bodyField: "globalEnabled" },
    emits: plain(),
    propose: { kind: "yes" },
  }),
} as const satisfies Record<string, AnySettingDeclaration>;

export type GlobalSettingsCatalogue = typeof GLOBAL_SETTINGS;
export type GlobalSettingKey = keyof GlobalSettingsCatalogue;

type Catalogue = Record<string, AnySettingDeclaration>;

// Keyed on the store, the same discriminant `isPayloadDeclaration` uses at
// runtime: a type that promised a field the server omits would be worse than none.
type PayloadKeyOf<C extends Catalogue> = {
  [K in keyof C]: C[K]["store"] extends NonPayloadStore ? never : K;
}[keyof C];

type RequiredPayloadKeyOf<C extends Catalogue> = {
  [K in PayloadKeyOf<C>]: C[K] extends { readonly omitWhenNull: true } ? never : K;
}[PayloadKeyOf<C>];

type WireOf<D> = D extends { readonly wire: infer W extends string } ? W : never;

type Prettify<T> = { [K in keyof T]: T[K] };

/**
 * The half of `GlobalSettings` that is stored rather than computed. Generic over
 * the catalogue so the derivation can be exercised against one a test builds:
 * adding a declaration adds the field, with no second edit (req 7).
 */
export type StoredSettingsOf<C extends Catalogue> = Prettify<
  {
    [K in RequiredPayloadKeyOf<C> as WireOf<C[K]>]: SettingValue<C[K]>;
  } & {
    [K in Exclude<PayloadKeyOf<C>, RequiredPayloadKeyOf<C>> as WireOf<C[K]>]?:
      Exclude<SettingValue<C[K]>, null>;
  }
>;

export type StoredGlobalSettings = StoredSettingsOf<GlobalSettingsCatalogue>;

type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

// Dropping a delivery-mode option would still satisfy the store's accessor and
// silently narrow what ShipIt can deliver, so pin the two to the same set.
type _DeliveryModesMatchTheStoredType =
  Exact<SettingValue<GlobalSettingsCatalogue["voice.deliveryMode"]>, VoiceDeliveryMode>;

/**
 * The `PUT /api/settings` body. Every field is optional — a save carries only
 * what changed — and null stays in range, because clearing a pin is a value.
 */
export type GlobalSettingsPatch = {
  [K in PayloadKeyOf<GlobalSettingsCatalogue> as WireOf<GlobalSettingsCatalogue[K]>]?:
    SettingValue<GlobalSettingsCatalogue[K]>;
};

export const GLOBAL_SETTING_KEYS = Object.keys(GLOBAL_SETTINGS) as GlobalSettingKey[];

/**
 * The persisted field names, derived from the declarations rather than listed
 * beside them: adding a setting must not need a second registration (req 7).
 */
export type CredentialStoreSettingField = {
  [K in GlobalSettingKey]: GlobalSettingsCatalogue[K]["store"] extends
    { readonly kind: "credential-store"; readonly field: infer F } ? F : never;
}[GlobalSettingKey];

/** The declarations `CredentialStore` persists. */
export type CredentialStoreSettingKey = {
  [K in GlobalSettingKey]: GlobalSettingsCatalogue[K]["store"] extends { readonly kind: "credential-store" }
    ? K
    : never;
}[GlobalSettingKey];

export function credentialStoreField(key: CredentialStoreSettingKey): CredentialStoreSettingField {
  const { store } = GLOBAL_SETTINGS[key];
  // Narrowed by CredentialStoreSettingKey; the cast is what the index loses.
  return (store as { kind: "credential-store"; field: CredentialStoreSettingField }).field;
}

/**
 * Every declaration the global settings payload reads and writes. Enumerated at
 * call time: the registry is the source of truth, not a list snapshotted beside it.
 */
export function payloadDeclarations(): AnyPayloadDeclaration[] {
  return (Object.values(GLOBAL_SETTINGS) as AnySettingDeclaration[]).filter(isPayloadDeclaration);
}
