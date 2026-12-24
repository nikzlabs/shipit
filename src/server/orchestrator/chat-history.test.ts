import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { DatabaseManager } from "../shared/database.js";
import { ChatHistoryManager, type PersistedMessage } from "./chat-history.js";
import type { SubAgentConsultCard } from "../shared/types.js";
import { CARD_MESSAGE_FIELDS } from "../../client/components/visual-elements.js";

const EVERY_OPTIONAL_FIELD_MESSAGE: PersistedMessage = {
  role: "assistant",
  text: "everything",
  agentInterface: { source: "agent_interface_sdk", surface: "preview" },
  messageOrigin: { sessionId: "parent", sessionTitle: "Parent", relation: "parent" },
  whileAnswerWaits: true,
  toolUse: [{ type: "tool_use", id: "t1", name: "Edit", input: { path: "a.ts" } }],
  images: [{ data: "abc", mediaType: "image/png" }],
  files: [{ path: "a.ts", contentPreview: "x", startLine: 1, endLine: 2 }],
  isError: true,
  toolResults: [{ toolUseId: "t1", content: "ok", isError: false, durationMs: 1234 }],
  commitHash: "abc123",
  parentCommitHash: "def456",
  uploadPaths: ["/uploads/x.png"],
  clientRequestId: "req-1",
  agentMessageId: "msg-1",
  notice: true,
  noticeLevel: "warn",
  rolledBack: true,
  forkChild: { childSessionId: "child", title: "T", branch: "b" },
  codeRollbackHash: "c0ffee",
  voiceNote: { id: "v1", headline: "h", kind: "authored", createdAt: "t" },
  bugReport: { cardId: "b1", phase: "filed", title: "T", body: "B", stage2Ran: true, producer: "ops", issueNumber: 5, issueUrl: "u" },
  permissionPrompt: { requestId: "p1", phase: "approved", toolName: "Write", path: ".npmrc", summary: "Write .npmrc", details: "{\n  \"file_path\": \".npmrc\"\n}", agentId: "claude", createdAt: "2026-06-05T00:00:00.000Z", remembered: true },
  egressPrompt: { cardId: "eg1", host: "evil.example.com", phase: "denied", createdAt: "2026-06-05T00:00:00.000Z" },
  compaction: { id: "c1", trigger: "manual", preTokens: 100, postTokens: 20, durationMs: 9, createdAt: "t" },
  subAgentConsult: { cardId: "sac1", spawnId: "spawn-1", subAgentId: "codex", runOn: { serviceId: "openai", billingMode: "sub", modelId: "gpt-5.6-sol", reasoningEffort: "high" }, status: "success", durationMs: 47000, costUsd: 0.03, truncated: false, outputMarkdown: "## Findings\n\n- `foo.ts:42` — bug\n", createdAt: "2026-06-05T00:00:00.000Z" },
  nonTurnFailure: {
    cardId: "ntf1",
    purpose: "session-naming",
    serviceId: "anthropic",
    serviceName: "Anthropic",
    billingMode: "sub",
    modelId: "claude-haiku-4-5-20251001",
    pinned: true,
    fallback: "The session kept its placeholder title.",
    detail: "401 Unauthorized",
    createdAt: "2026-08-09T00:00:00.000Z",
    dismissedAt: "2026-08-09T00:01:00.000Z",
  },
  actionChecklist: {
    cardId: "ac1",
    title: "Optional follow-ups",
    actions: [
      { id: "a1", label: "Open a PR", description: "From the current branch", defaultChecked: true, payload: "Open a PR for this change." },
      { id: "a2", label: "File an issue", payload: "File a follow-up issue for the rate-limit edge case." },
    ],
    branch: "shipit/apobab",
    headSha: "abc12345",
    createdAt: "2026-06-05T00:00:00.000Z",
  },
  repoSessionProposal: {
    cardId: "rsp1",
    repo: "acme/api",
    repoUrl: "https://github.com/acme/api.git",
    registered: true,
    title: "Add cursor pagination to /events",
    prompt: "Add cursor pagination to GET /events. The web client in acme/web depends on it.",
    createdAt: "2026-09-14T00:00:00.000Z",
    state: "started",
    startedSessionId: "ses_child",
    startedAt: "2026-09-14T00:01:00.000Z",
  },
  sessionMessageProposal: {
    cardId: "smp1",
    targetSessionId: "ses_root",
    targetTitle: "Orchestrator",
    message: "docs/314 is implemented; the PR is open.",
    createdAt: "2026-09-22T00:00:00.000Z",
    state: "delivered",
    deliveredAt: "2026-09-22T00:01:00.000Z",
    queued: false,
  },
  presentInline: {
    presentId: "pres_0123456789abcdef0123456789abcdef",
    filePath: "/persist/chart.svg",
    mimeType: "image/svg+xml",
    title: "Latency by region",
    createdAt: "2026-08-22T00:00:00.000Z",
  },
  branchAutoReset: {
    cardId: "bar1",
    base: "main",
    prNumber: 482,
    prUrl: "https://github.com/o/r/pull/482",
    fromSha: "a1f3c9d0000000000000000000000000000000aa",
    toSha: "7e02b480000000000000000000000000000000bb",
    createdAt: "2026-06-05T00:00:00.000Z",
  },
  branchSynced: {
    cardId: "bsync1",
    base: "main",
    headFromSha: "1111111000000000000000000000000000000aaa",
    headToSha: "2222222000000000000000000000000000000bbb",
    baseFromSha: "3333333000000000000000000000000000000ccc",
    baseToSha: "4444444000000000000000000000000000000ddd",
    forcePushed: true,
    createdAt: "2026-06-05T00:00:00.000Z",
  },
  sessionRenamed: {
    cardId: "srn1",
    from: "Add the session rename API",
    to: "Agent session rename",
    createdAt: "2026-06-05T00:00:00.000Z",
  },
  sessionSettingsChange: {
    cardId: "ssc1",
    scope: "sandbox-capabilities",
    changes: [
      { label: "Docker access", from: "off", to: "on", granted: true },
      { label: "Network access", from: "on", to: "off", granted: false },
    ],
    pendingRestart: true,
    createdAt: "2026-06-05T00:00:00.000Z",
  },
  sshHostKey: {
    cardId: "sshk1",
    hostId: "ssh_1",
    label: "prod",
    address: "prod.example.com",
    kind: "mismatch",
    fingerprint: "SHA256:seen",
    keyType: "ssh-ed25519",
    recordedFingerprint: "SHA256:recorded",
    createdAt: "2026-06-05T00:00:00.000Z",
  },
  settingsProposal: {
    cardId: "set-1",
    target: { key: "advanced.enableSubAgents", repoUrl: "https://github.com/o/r", item: "notion" },
    label: "Multi-agent sessions",
    description: "Let the agent start child sessions and consult other agents.",
    path: "Settings › Advanced",
    from: "off",
    to: "on",
    reason: "The review you asked for runs as a separate agent.",
    phase: "applied",
    createdAt: "2026-06-05T00:00:00.000Z",
    resolvedAt: "2026-06-05T00:01:00.000Z",
    outcome: "Multi-agent sessions is on",
    outcomeDetail: "Applies to sessions started from now on.",
    effect: { state: "restart-dependent", detail: "Running containers are unchanged." },
  },
  issueRuleProposal: {
    cardId: "irp-1",
    kind: "update",
    repoUrl: "https://github.com/o/r",
    values: [{ label: "Comments by", before: "me (GitHub)", after: "me (GitHub), alice (GitHub)" }],
    phase: "refused",
    createdAt: "2026-12-22T00:00:00.000Z",
    resolvedAt: "2026-12-22T00:01:00.000Z",
    outcome: "The repository is no longer added to ShipIt.",
  },
  scheduleProposal: {
    cardId: "sch-1",
    kind: "update",
    scheduleId: "schedule-1",
    name: "Security PRs",
    values: [{ label: "When", before: "Every day at 09:00", after: "Weekdays at 10:00" }],
    prompt: { before: "Check the PRs.", after: "Check current security PRs and merge them." },
    timing: { kind: "weekdays", hour: 10, minute: 0 },
    timeZone: "Europe/Berlin",
    enabled: true,
    phase: "refused",
    createdAt: "2026-10-07T00:00:00.000Z",
    resolvedAt: "2026-10-07T00:01:00.000Z",
    outcome: "There is no role named \"reviewer\".",
  },
  scheduleNotesAccess: {
    cardId: "snr-1",
    scheduleId: "schedule-1",
    scheduleName: "Security PRs",
    phase: "allowed",
    createdAt: "2026-10-07T00:00:00.000Z",
    resolvedAt: "2026-10-07T00:01:00.000Z",
  },
  issueWrite: {
    cardId: "iw1",
    tracker: "linear",
    issueId: "SHI-28",
    identifier: "SHI-28",
    title: "Some issue",
    url: "https://linear.app/x/issue/SHI-28",
    verb: "status",
    summary: "set SHI-28 → In Review",
    content: { status: { from: "Todo", to: "In Review" } },
    attribution: "workspace",
    undo: { kind: "status", previousStatus: "Todo" },
    undoState: "available",
    createdAt: "2026-06-05T00:00:00.000Z",
  },
  issueRef: {
    cardId: "ir1",
    tracker: "linear",
    identifier: "SHI-28",
    title: "Some issue",
    url: "https://linear.app/x/issue/SHI-28",
    status: "In Review",
    statusType: "started",
    createdAt: "2026-06-05T00:00:00.000Z",
  },
  spawnedSession: {
    childSessionId: "child-1",
    title: "Child",
    branch: "shipit/child-1",
    spawnedAt: "2026-06-05T00:00:00.000Z",
    shipitFix: { sourceRef: "abc123def456", sourceExact: true, refSource: "build-id", targetRepo: "o/r", diagnosis: "boom" },
  },
  spawnFailed: {
    id: "spawn-failed-1",
    title: "Failed child",
    reason: "quota_per_turn",
    message: "Per-turn spawn limit reached",
    statusCode: 429,
    promptPreview: "do the thing",
    shipitSource: true,
    failedAt: "2026-06-05T00:00:00.000Z",
  },
  childMerged: {
    cardId: "child-merged-1",
    childSessionId: "child-1",
    childTitle: "Child",
    branch: "shipit/child-1",
    outcome: "merged",
    prNumber: 42,
    prUrl: "https://github.com/o/r/pull/42",
    prTitle: "Foundation work",
    mergeSha: "abc123def456",
    createdAt: "2026-06-05T00:00:00.000Z",
  },
  selfMergeWatch: {
    cardId: "self-merge-watch-1",
    watchId: "watch-1",
    prNumber: 43,
    prUrl: "https://github.com/o/r/pull/43",
    prTitle: "Step one",
    branch: "shipit/abc",
    createdAt: "2026-06-05T00:00:00.000Z",
  },
  timerCard: {
    timerId: "1a2b3c4d",
    note: "Check the staging deploy.",
    dueAt: "2026-06-05T09:00:00.000Z",
    createdAt: "2026-06-05T00:00:00.000Z",
    ended: "fired",
    endedAt: "2026-06-05T09:00:12.000Z",
  },
  sessionReport: {
    cardId: "session-report-1-0",
    fromSessionId: "child-1",
    fromTitle: "Elementalist catalog",
    fromBranch: "shipit/child-1",
    relation: "child",
    severity: "blocker",
    subject: "regen deletes every catalog",
    body: "`npm run regen` clears data/catalogs/ before writing.",
    createdAt: "2026-06-05T00:00:00.000Z",
  },
  aiReview: {
    reviewId: "r1",
    filePath: "a.ts",
    markdown: "1. `a.ts:5` — off-by-one\n   Fix: use `<=`.",
    reviewerLabel: "Reviewed by Codex",
    reReviewed: true,
    createdAt: "2026-06-05T00:00:00.000Z",
  },
  releaseCard: {
    sessionId: "sess-1",
    cardId: "release:sess-1:v0.3.0",
    phase: "released",
    version: "0.3.0",
    tag: "v0.3.0",
    prerelease: false,
    bumpType: "minor",
    versionSource: "package.json",
    notesDraftPath: "RELEASE_NOTES.draft.md",
    commitSha: "abc123",
    checks: { state: "success", total: 2, passed: 2, failed: 0, pending: 0 },
    release: {
      name: "v0.3.0",
      body: "## Features\n- x",
      htmlUrl: "https://github.com/o/r/releases/tag/v0.3.0",
      prerelease: false,
      publishedAt: "2026-06-05T00:00:00.000Z",
      tagName: "v0.3.0",
    },
  },
  userReview: { filePaths: ["a.ts", "b.ts"], commentCount: 3 },
  noticeId: "notice-1",
  subagentEvents: [],
};

describe("ChatHistoryManager", () => {
  let dbManager: DatabaseManager;

  beforeEach(() => {
    dbManager = new DatabaseManager(":memory:");
  });

  afterEach(() => {
    dbManager.close();
  });

  it("returns an empty array for a session with no history", () => {
    const mgr = new ChatHistoryManager(dbManager);
    expect(mgr.load("nonexistent")).toEqual([]);
  });

  it("appends and loads messages for a session", () => {
    const mgr = new ChatHistoryManager(dbManager);
    const userMsg: PersistedMessage = { role: "user", text: "Hello" };
    const assistantMsg: PersistedMessage = { role: "assistant", text: "Hi there!" };

    mgr.append("sess-1", userMsg);
    mgr.append("sess-1", assistantMsg);

    const messages = mgr.load("sess-1");
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual(userMsg);
    expect(messages[1]).toEqual(assistantMsg);
  });

  it("persists messages across manager instances", () => {
    const mgr = new ChatHistoryManager(dbManager);
    mgr.append("sess-1", { role: "user", text: "Test" });

    const mgr2 = new ChatHistoryManager(dbManager);
    const loaded = mgr2.load("sess-1");
    expect(loaded).toHaveLength(1);
    expect(loaded[0].text).toBe("Test");
  });

  it("keeps sessions isolated from each other", () => {
    const mgr = new ChatHistoryManager(dbManager);
    mgr.append("sess-1", { role: "user", text: "Session 1" });
    mgr.append("sess-2", { role: "user", text: "Session 2" });

    expect(mgr.load("sess-1")).toHaveLength(1);
    expect(mgr.load("sess-1")[0].text).toBe("Session 1");
    expect(mgr.load("sess-2")).toHaveLength(1);
    expect(mgr.load("sess-2")[0].text).toBe("Session 2");
  });

  it("persists tool use blocks", () => {
    const mgr = new ChatHistoryManager(dbManager);
    const msg: PersistedMessage = {
      role: "assistant",
      text: "I'll edit that file.",
      toolUse: [
        {
          type: "tool_use",
          id: "tool-1",
          name: "Edit",
          input: { file_path: "/workspace/app.ts", old_string: "x", new_string: "y" },
          startedAt: "2026-09-11T14:32:05.000Z",
        },
      ],
    };

    mgr.append("sess-1", msg);
    const loaded = mgr.load("sess-1");
    expect(loaded[0].toolUse).toHaveLength(1);
    expect(loaded[0].toolUse![0].name).toBe("Edit");
    // The call time is what the tool-call dialog shows, so it has to survive a
    // reload — not just the live emit.
    expect(loaded[0].toolUse![0].startedAt).toBe("2026-09-11T14:32:05.000Z");
  });

  it("persists a compaction card so it survives a reload (docs/178)", () => {
    const mgr = new ChatHistoryManager(dbManager);
    const msg: PersistedMessage = {
      role: "assistant",
      text: "",
      compaction: {
        id: "compaction-1",
        trigger: "manual",
        preTokens: 180_000,
        postTokens: 42_000,
        durationMs: 3200,
        createdAt: "2026-06-06T00:00:00.000Z",
      },
    };

    mgr.append("sess-1", msg);
    const loaded = mgr.load("sess-1");
    expect(loaded[0].compaction).toEqual(msg.compaction);
  });

  it("persists a bare compaction card (Codex supplies no detail fields)", () => {
    const mgr = new ChatHistoryManager(dbManager);
    const msg: PersistedMessage = {
      role: "assistant",
      text: "",
      compaction: { id: "compaction-2", createdAt: "2026-06-06T00:00:00.000Z" },
    };
    mgr.append("sess-1", msg);
    expect(mgr.load("sess-1")[0].compaction).toEqual(msg.compaction);
  });

  it("returns the session's newest compaction card (docs/295 req 15)", () => {
    const mgr = new ChatHistoryManager(dbManager);
    expect(mgr.latestCompactionCard("sess-1")).toBeUndefined();

    mgr.append("sess-1", { role: "assistant", text: "", compaction: { id: "c-1", createdAt: "2026-06-06T00:00:00.000Z", postTokens: 9 } });
    mgr.append("sess-1", { role: "assistant", text: "work" });
    mgr.append("sess-1", { role: "assistant", text: "", compaction: { id: "c-2", createdAt: "2026-06-07T00:00:00.000Z" } });
    mgr.append("sess-2", { role: "assistant", text: "", compaction: { id: "other", createdAt: "2026-06-08T00:00:00.000Z" } });

    expect(mgr.latestCompactionCard("sess-1")?.id).toBe("c-2");
  });

  it("persists a voice-note card so it survives a reload (docs/163)", () => {
    const mgr = new ChatHistoryManager(dbManager);
    const msg: PersistedMessage = {
      role: "assistant",
      text: "",
      voiceNote: {
        id: "voice-1",
        headline: "Done — want me to open a PR?",
        kind: "authored",
        createdAt: "2026-06-02T00:00:00.000Z",
      },
    };

    mgr.append("sess-1", msg);
    const loaded = mgr.load("sess-1");
    expect(loaded[0].voiceNote).toEqual(msg.voiceNote);
  });

  it("rehydrates a pre-removal voice-note row carrying a legacy needsAttention flag", () => {
    const mgr = new ChatHistoryManager(dbManager);
    const legacy = {
      id: "voice-legacy",
      headline: "Work is done, nothing to decide.",
      needsAttention: false,
      kind: "authored",
      createdAt: "2026-06-02T00:00:00.000Z",
    };
    mgr.append("sess-1", {
      role: "assistant",
      text: "",
      voiceNote: legacy as unknown as PersistedMessage["voiceNote"],
    });

    const card = mgr.load("sess-1")[0].voiceNote;
    expect(card).toMatchObject({
      id: "voice-legacy",
      headline: "Work is done, nothing to decide.",
      kind: "authored",
    });
  });

  describe("bug-report card persistence (docs/164)", () => {
    const draftCard = (cardId: string): PersistedMessage => ({
      role: "assistant",
      text: "",
      bugReport: {
        cardId,
        phase: "draft",
        title: "Preview won't reload",
        body: "redacted body",
        stage2Ran: false,
        producer: "session",
        filedAs: "octocat",
        createdAt: "2026-06-03T00:00:00.000Z",
      },
    });

    it("(a) persists a bug-report card so it replays on session attach", () => {
      const mgr = new ChatHistoryManager(dbManager);
      const msg = draftCard("bug-card-1");
      mgr.append("sess-1", msg);

      const loaded = new ChatHistoryManager(dbManager).load("sess-1");
      expect(loaded[0].bugReport).toEqual(msg.bugReport);
    });

    it("(b) updateBugReportCard flips a card to filed with its issue link", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "user", text: "report this" });
      mgr.append("sess-1", draftCard("bug-card-1"));

      const found = mgr.updateBugReportCard("sess-1", "bug-card-1", {
        phase: "filed",
        issueNumber: 1234,
        issueUrl: "https://github.com/nikzlabs/shipit/issues/1234",
      });
      expect(found).toBe(true);

      const card = mgr.load("sess-1")[1].bugReport;
      expect(card?.phase).toBe("filed");
      expect(card?.issueNumber).toBe(1234);
      expect(card?.issueUrl).toContain("issues/1234");
      expect(card?.title).toBe("Preview won't reload");
    });

    it("(d) updateBugReportCard records a failure as an editable draft", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", draftCard("bug-card-1"));

      mgr.updateBugReportCard("sess-1", "bug-card-1", {
        phase: "draft",
        errorMessage: "Your GitHub token can't file issues. Reconnect GitHub.",
        scopeError: true,
      });

      const card = mgr.load("sess-1")[0].bugReport;
      expect(card?.phase).toBe("draft");
      expect(card?.scopeError).toBe(true);
      expect(card?.errorMessage).toContain("Reconnect GitHub");
    });

    it("returns false when no card matches the given id", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", draftCard("bug-card-1"));
      expect(mgr.updateBugReportCard("sess-1", "missing", { phase: "filed" })).toBe(false);
    });
  });

  describe("listSubAgentConsultCards (planning#247)", () => {
    const consult = (spawnId: string, outputMarkdown: string): PersistedMessage => ({
      role: "assistant",
      text: "",
      subAgentConsult: {
        cardId: `card-${spawnId}`,
        spawnId,
        subAgentId: "codex",
        status: "success",
        outputMarkdown,
        createdAt: "2026-07-28T00:00:00.000Z",
      },
    });

    it("returns the session's consult cards oldest-first, output included", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "user", text: "review this with codex" });
      mgr.append("sess-1", consult("spawn-a", "first report"));
      mgr.append("sess-1", { role: "assistant", text: "acting on it" });
      mgr.append("sess-1", consult("spawn-b", "second report"));

      const cards = new ChatHistoryManager(dbManager).listSubAgentConsultCards("sess-1");
      expect(cards.map((c) => c.spawnId)).toEqual(["spawn-a", "spawn-b"]);
      expect(cards[1].outputMarkdown).toBe("second report");
    });

    it("is scoped to the session and empty when it has no runs", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", consult("spawn-a", "mine"));
      expect(mgr.listSubAgentConsultCards("sess-2")).toEqual([]);
    });
  });

  describe("updateSubAgentConsultCard (planning#280)", () => {
    const pending = (spawnId: string): PersistedMessage => ({
      role: "assistant",
      text: "",
      subAgentConsult: {
        cardId: `card-${spawnId}`,
        spawnId,
        subAgentId: "codex",
        runOn: { serviceId: "openai", billingMode: "sub", modelId: "gpt-5.6-sol", reasoningEffort: "high" },
        status: "pending",
        createdAt: "2026-08-03T00:00:00.000Z",
      },
    });

    it("flips a pending card to its terminal state on a FINALIZED row", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "user", text: "review the PR with codex" });
      mgr.append("sess-1", pending("spawn-a"));
      mgr.append("sess-1", { role: "assistant", text: "a later, unrelated turn" });

      expect(mgr.updateSubAgentConsultCard("sess-1", "card-spawn-a", {
        status: "success",
        durationMs: 900_000,
        outputMarkdown: "## Findings",
      })).toBe(true);

      const cards = new ChatHistoryManager(dbManager).listSubAgentConsultCards("sess-1");
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        cardId: "card-spawn-a",
        spawnId: "spawn-a",
        status: "success",
        durationMs: 900_000,
        outputMarkdown: "## Findings",
        createdAt: "2026-08-03T00:00:00.000Z",
        runOn: { serviceId: "openai", billingMode: "sub", modelId: "gpt-5.6-sol", reasoningEffort: "high" },
      });
      const all = new ChatHistoryManager(dbManager).load("sess-1");
      expect(all.filter((m) => m.subAgentConsult)).toHaveLength(1);
    });

    it("returns false when no card matches the given id", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", pending("spawn-a"));
      expect(mgr.updateSubAgentConsultCard("sess-1", "missing", { status: "error" })).toBe(false);
    });

    it("is scoped to the session", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", pending("spawn-a"));
      expect(mgr.updateSubAgentConsultCard("sess-2", "card-spawn-a", { status: "error" })).toBe(false);
      expect(mgr.listSubAgentConsultCards("sess-1")[0].status).toBe("pending");
    });

    it("finalize clears in_progress, so an adopted turn's replaceInProgress can't delete the card", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.replaceInProgress("sess-1", [
        { role: "assistant", text: "consulting codex", inProgress: true },
        { ...pending("spawn-a"), inProgress: true },
      ]);

      expect(mgr.updateSubAgentConsultCard(
        "sess-1",
        "card-spawn-a",
        { status: "cancelled", statusDetail: "ShipIt restarted" },
        { finalize: true },
      )).toBe(true);

      mgr.replaceInProgress("sess-1", [{ role: "assistant", text: "the adopted turn", inProgress: true }]);

      const cards = new ChatHistoryManager(dbManager).listSubAgentConsultCards("sess-1");
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ status: "cancelled", statusDetail: "ShipIt restarted" });
    });

    it("survives the next replaceInProgress even when the patch omits finalize", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.replaceInProgress("sess-1", [{ ...pending("spawn-a"), inProgress: true }]);
      expect(mgr.updateSubAgentConsultCard("sess-1", "card-spawn-a", { status: "cancelled" })).toBe(true);
      mgr.replaceInProgress("sess-1", [{ role: "assistant", text: "the adopted turn", inProgress: true }]);
      const cards = new ChatHistoryManager(dbManager).listSubAgentConsultCards("sess-1");
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ cardId: "card-spawn-a", status: "cancelled" });
    });
  });

  describe("consult cards are not turn scratch (planning#402)", () => {
    const card = (
      spawnId: string,
      over: Partial<SubAgentConsultCard> = {},
    ): PersistedMessage => ({
      role: "assistant",
      text: "",
      subAgentConsult: {
        cardId: `card-${spawnId}`,
        spawnId,
        subAgentId: "codex",
        status: "pending",
        createdAt: "2026-08-16T08:14:20.000Z",
        ...over,
      },
    });

    const turnRows = (...msgs: PersistedMessage[]): PersistedMessage[] =>
      msgs.map((m) => ({ ...m, inProgress: true }));

    it("keeps a terminal card whose turn is preempted before it finalizes", () => {
      const mgr = new ChatHistoryManager(dbManager);
      const spawned = turnRows(
        { role: "assistant", text: "running the review" },
        card("spawn-a"),
      );
      mgr.replaceInProgress("sess-1", spawned);

      mgr.replaceInProgress("sess-1", turnRows(
        { role: "assistant", text: "running the review" },
        card("spawn-a", { status: "success", outputMarkdown: "## Findings", durationMs: 761_642 }),
      ));

      mgr.replaceInProgress("sess-1", turnRows({ role: "assistant", text: "fixing the failing test" }));

      const cards = new ChatHistoryManager(dbManager).listSubAgentConsultCards("sess-1");
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        cardId: "card-spawn-a",
        status: "success",
        outputMarkdown: "## Findings",
      });
    });

    it("keeps a card that is still pending when its turn is preempted", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.replaceInProgress("sess-1", turnRows(card("spawn-a")));
      mgr.replaceInProgress("sess-1", turnRows({ role: "assistant", text: "a different turn" }));

      expect(mgr.updateSubAgentConsultCard("sess-1", "card-spawn-a", {
        status: "success",
        outputMarkdown: "## Findings",
      })).toBe(true);
      expect(new ChatHistoryManager(dbManager).listSubAgentConsultCards("sess-1")[0]).toMatchObject({
        status: "success",
        outputMarkdown: "## Findings",
      });
    });

    it("keeps a consult row through clearInProgress", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.replaceInProgress("sess-1", turnRows(
        { role: "assistant", text: "consulting" },
        card("spawn-a", { status: "success" }),
      ));
      mgr.clearInProgress("sess-1");

      const all = new ChatHistoryManager(dbManager).load("sess-1");
      expect(all.map((m) => m.text)).toEqual([""]);
      expect(all[0].subAgentConsult).toMatchObject({ cardId: "card-spawn-a", status: "success" });
    });

    it("never leaves two rows for one card, and lets the terminal copy win", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.replaceInProgress("sess-1", turnRows(
        { role: "assistant", text: "running the review" },
        card("spawn-a"),
      ));
      mgr.finalizeInProgress("sess-1");
      mgr.replaceInProgress("sess-1", turnRows(
        { role: "assistant", text: "running the review" },
        card("spawn-a", { status: "success", outputMarkdown: "## Findings" }),
      ));

      const cards = new ChatHistoryManager(dbManager).listSubAgentConsultCards("sess-1");
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ status: "success", outputMarkdown: "## Findings" });
    });

    it("a stale rebuild cannot downgrade a terminal card back to pending", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.replaceInProgress("sess-1", turnRows(card("spawn-a", { status: "success", outputMarkdown: "## Findings" })));
      mgr.finalizeInProgress("sess-1");
      mgr.replaceInProgress("sess-1", turnRows(card("spawn-a")));

      const cards = new ChatHistoryManager(dbManager).listSubAgentConsultCards("sess-1");
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ status: "success", outputMarkdown: "## Findings" });
    });

    it("re-anchors a replaced card instead of freezing it above its own turn", () => {
      const mgr = new ChatHistoryManager(dbManager);
      const rows = (status: "pending" | "success") => turnRows(
        { role: "assistant", text: "before the consult" },
        card("spawn-a", { status }),
        { role: "assistant", text: "after the consult" },
      );
      mgr.replaceInProgress("sess-1", rows("pending"));
      mgr.replaceInProgress("sess-1", turnRows({ role: "assistant", text: "a preempting turn" }));
      mgr.replaceInProgress("sess-1", rows("success"));

      const all = new ChatHistoryManager(dbManager).load("sess-1");
      expect(all.map((m) => (m.subAgentConsult ? "<card>" : m.text))).toEqual([
        "before the consult",
        "<card>",
        "after the consult",
      ]);
      expect(all[1].subAgentConsult).toMatchObject({ status: "success" });
    });

    it("leaves the card at its anchor while its own turn is still rebuilding", () => {
      const mgr = new ChatHistoryManager(dbManager);
      const rebuild = (tail: string[]) =>
        mgr.replaceInProgress("sess-1", turnRows(
          { role: "assistant", text: "before the consult" },
          card("spawn-a", { status: "success" }),
          ...tail.map((t) => ({ role: "assistant" as const, text: t })),
        ));
      rebuild([]);
      rebuild(["after the consult"]);
      rebuild(["after the consult", "and later still"]);

      const all = new ChatHistoryManager(dbManager).load("sess-1");
      expect(all.map((m) => (m.subAgentConsult ? "<card>" : m.text))).toEqual([
        "before the consult",
        "<card>",
        "after the consult",
        "and later still",
      ]);
    });
  });

  describe("replaceInProgress notice dedupe (double failover-notice incident)", () => {
    const notice = (noticeId: string, text = "Claude2 is out of quota."): PersistedMessage => ({
      role: "assistant",
      text,
      notice: true,
      noticeLevel: "info",
      noticeId,
    });

    it("skips a notice whose id already exists as a finalized row", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.replaceInProgress("sess-1", [{ ...notice("n-1"), inProgress: true }]);
      mgr.finalizeInProgress("sess-1");
      mgr.replaceInProgress("sess-1", [
        { ...notice("n-1"), inProgress: true },
        { role: "assistant", text: "working…", inProgress: true },
      ]);
      mgr.finalizeInProgress("sess-1");

      const notices = mgr.load("sess-1").filter((m) => m.notice);
      expect(notices).toHaveLength(1);
      expect(notices[0].noticeId).toBe("n-1");
    });

    it("does not dedupe distinct notices or notices without a finalized twin", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", notice("n-old", "an earlier, unrelated notice"));
      mgr.replaceInProgress("sess-1", [
        { ...notice("n-a"), inProgress: true },
        { ...notice("n-b", "a second, different notice"), inProgress: true },
      ]);
      mgr.finalizeInProgress("sess-1");

      expect(mgr.load("sess-1").filter((m) => m.notice)).toHaveLength(3);
    });

    it("scopes the dedupe to the session", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-other", notice("n-1"));
      mgr.replaceInProgress("sess-1", [{ ...notice("n-1"), inProgress: true }]);
      mgr.finalizeInProgress("sess-1");

      expect(mgr.load("sess-1").filter((m) => m.notice)).toHaveLength(1);
      expect(mgr.load("sess-other").filter((m) => m.notice)).toHaveLength(1);
    });
  });

  describe("listPendingSubAgentConsultCards (planning#309)", () => {
    const consultWith = (spawnId: string, status: SubAgentConsultCard["status"]): PersistedMessage => ({
      role: "assistant",
      text: "",
      subAgentConsult: {
        cardId: `card-${spawnId}`,
        spawnId,
        subAgentId: "codex",
        status,
        createdAt: "2026-08-04T00:00:00.000Z",
      },
    });

    it("returns every pending card across ALL sessions, with its owning session", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", consultWith("spawn-a", "pending"));
      mgr.append("sess-1", consultWith("spawn-b", "success"));
      mgr.append("sess-2", consultWith("spawn-c", "pending"));
      mgr.append("sess-2", consultWith("spawn-d", "cancelled"));
      mgr.append("sess-3", { role: "assistant", text: "no consults here" });

      const pendingCards = new ChatHistoryManager(dbManager).listPendingSubAgentConsultCards();
      expect(pendingCards.map((p) => [p.sessionId, p.card.spawnId])).toEqual([
        ["sess-1", "spawn-a"],
        ["sess-2", "spawn-c"],
      ]);
    });

    it("includes a card still inside its own in-progress turn", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.replaceInProgress("sess-1", [{ ...consultWith("spawn-a", "pending"), inProgress: true }]);
      expect(mgr.listPendingSubAgentConsultCards()).toHaveLength(1);
    });

    it("is empty when nothing is pending", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", consultWith("spawn-a", "success"));
      expect(mgr.listPendingSubAgentConsultCards()).toEqual([]);
    });
  });

  describe("upsertReleaseCard (docs/171)", () => {
    const proposed = (cardId = "release:sess-1:v0.3.0") => ({
      sessionId: "sess-1",
      cardId,
      phase: "proposed" as const,
      version: "0.3.0",
      tag: "v0.3.0",
      prerelease: false,
      bumpType: "minor" as const,
    });

    it("appends a carrier message on first upsert (propose)", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "assistant", text: "Proposing a release." });
      mgr.upsertReleaseCard("sess-1", proposed());

      const loaded = mgr.load("sess-1");
      expect(loaded).toHaveLength(2);
      expect(loaded[1].releaseCard?.phase).toBe("proposed");
      expect(loaded[1].text).toBe("");
    });

    it("patches the same row in place on later transitions (no duplicate)", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.upsertReleaseCard("sess-1", proposed());
      mgr.upsertReleaseCard("sess-1", { ...proposed(), phase: "gating", commitSha: "abc" });
      mgr.upsertReleaseCard("sess-1", { ...proposed(), phase: "released" });

      const cards = mgr.load("sess-1").filter((m) => m.releaseCard);
      expect(cards).toHaveLength(1);
      expect(cards[0].releaseCard?.phase).toBe("released");
    });

    it("survives a reload (fresh manager rebuilds from the DB)", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.upsertReleaseCard("sess-1", { ...proposed(), phase: "cancelled" });

      const reloaded = new ChatHistoryManager(dbManager).load("sess-1");
      expect(reloaded[0].releaseCard?.phase).toBe("cancelled");
    });

    it("keeps distinct releases (different tag → different cardId) separate", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.upsertReleaseCard("sess-1", { ...proposed("release:sess-1:v0.3.0"), phase: "released" });
      mgr.upsertReleaseCard("sess-1", { ...proposed("release:sess-1:v0.4.0"), tag: "v0.4.0", version: "0.4.0" });

      const cards = mgr.load("sess-1").filter((m) => m.releaseCard);
      expect(cards).toHaveLength(2);
    });
  });

  describe("permission-request card persistence (docs/193)", () => {
    const pendingCard = (requestId: string): PersistedMessage => ({
      role: "assistant",
      text: "",
      permissionPrompt: {
        requestId,
        phase: "pending",
        toolName: "Write",
        path: ".npmrc",
        summary: "Write .npmrc",
        agentId: "claude",
        createdAt: "2026-06-11T00:00:00.000Z",
      },
    });

    it("persists a pending permission card so it replays on session attach", () => {
      const mgr = new ChatHistoryManager(dbManager);
      const msg = pendingCard("perm-1");
      mgr.append("sess-1", msg);
      const loaded = new ChatHistoryManager(dbManager).load("sess-1");
      expect(loaded[0].permissionPrompt).toEqual(msg.permissionPrompt);
    });

    it("updatePermissionCard flips a card to approved+remembered, preserving fields", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "user", text: "add a line to .npmrc" });
      mgr.append("sess-1", pendingCard("perm-1"));

      const found = mgr.updatePermissionCard("sess-1", "perm-1", { phase: "approved", remembered: true });
      expect(found).toBe(true);

      const card = mgr.load("sess-1")[1].permissionPrompt;
      expect(card?.phase).toBe("approved");
      expect(card?.remembered).toBe(true);
      expect(card?.toolName).toBe("Write");
      expect(card?.path).toBe(".npmrc");
    });

    it("updatePermissionCard records a denied terminal state", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", pendingCard("perm-1"));
      mgr.updatePermissionCard("sess-1", "perm-1", { phase: "denied" });
      expect(mgr.load("sess-1")[0].permissionPrompt?.phase).toBe("denied");
    });

    it("keeps the reason of a card that nobody answered after a reload (docs/193-sensitive-file-permission req 8)", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", pendingCard("perm-1"));

      mgr.updatePermissionCard("sess-1", "perm-1", { phase: "denied", unanswered: { waitedMs: 1_800_000 } });

      const card = new ChatHistoryManager(dbManager).load("sess-1")[0].permissionPrompt;
      expect(card?.phase).toBe("denied");
      expect(card?.unanswered).toEqual({ waitedMs: 1_800_000 });
      expect(card?.toolName).toBe("Write");
    });

    it("returns false when no permission card matches the given id", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", pendingCard("perm-1"));
      expect(mgr.updatePermissionCard("sess-1", "missing", { phase: "approved" })).toBe(false);
    });

    it("finalizes only in-progress rows that an earlier process wrote", () => {
      const earlierProcess = new ChatHistoryManager(dbManager);
      earlierProcess.replaceInProgress("inherited", [{ role: "assistant", text: "old turn", inProgress: true }]);
      earlierProcess.replaceInProgress("rewritten", [{ role: "assistant", text: "old turn", inProgress: true }]);
      const mgr = new ChatHistoryManager(dbManager);
      mgr.replaceInProgress("rewritten", [{ role: "assistant", text: "this process's turn", inProgress: true }]);

      mgr.finalizeInheritedInProgress("inherited");
      mgr.finalizeInheritedInProgress("rewritten");

      expect(mgr.load("inherited")[0]?.inProgress).toBeUndefined();
      expect(mgr.load("rewritten")[0]?.inProgress).toBe(true);
    });

    it("lists each session that has in-progress rows once", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.replaceInProgress("sess-1", [{ role: "assistant", text: "a", inProgress: true }, { role: "assistant", text: "b", inProgress: true }]);
      mgr.replaceInProgress("sess-2", [{ role: "assistant", text: "c", inProgress: true }]);
      mgr.finalizeInProgress("sess-2");
      mgr.append("sess-3", { role: "user", text: "done" });

      expect(mgr.sessionsWithInProgressRows()).toEqual(["sess-1"]);
    });

    it("lists the session's cards still waiting for an answer, in-progress rows included", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", pendingCard("perm-1"));
      mgr.append("sess-1", pendingCard("perm-2"));
      mgr.updatePermissionCard("sess-1", "perm-2", { phase: "denied" });
      mgr.replaceInProgress("sess-1", [{ ...pendingCard("perm-3"), inProgress: true }]);
      mgr.append("sess-2", pendingCard("perm-other"));

      expect(mgr.pendingPermissionRequestIds("sess-1")).toEqual(["perm-1", "perm-3"]);
    });

    it("a later in-progress rebuild clobbers a DB-only patch, but a rebuild from the patched card survives", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "user", text: "add a line to .npmrc" });

      const inProgress = (card: PersistedMessage): PersistedMessage[] => [
        { role: "assistant", text: "editing .npmrc", inProgress: true },
        { ...card, inProgress: true },
      ];
      mgr.replaceInProgress("sess-1", inProgress(pendingCard("perm-1")));

      mgr.updatePermissionCard("sess-1", "perm-1", { phase: "approved", remembered: true });
      expect(mgr.load("sess-1").find((m) => m.permissionPrompt?.requestId === "perm-1")?.permissionPrompt?.phase).toBe("approved");

      mgr.replaceInProgress("sess-1", inProgress(pendingCard("perm-1")));
      expect(mgr.load("sess-1").find((m) => m.permissionPrompt?.requestId === "perm-1")?.permissionPrompt?.phase).toBe("pending");

      const approved = pendingCard("perm-1");
      approved.permissionPrompt = { ...approved.permissionPrompt!, phase: "approved", remembered: true };
      mgr.replaceInProgress("sess-1", inProgress(approved));
      const card = mgr.load("sess-1").find((m) => m.permissionPrompt?.requestId === "perm-1")?.permissionPrompt;
      expect(card?.phase).toBe("approved");
      expect(card?.remembered).toBe(true);
    });
  });

  describe("egress allow-once card lifecycle (docs/172, planning#92)", () => {
    const pendingEgress = (cardId: string): PersistedMessage => ({
      role: "assistant",
      text: "",
      egressPrompt: { cardId, host: "cdn.example.com", phase: "pending", createdAt: "2026-06-13T00:00:00.000Z" },
    });

    it("updateEgressPromptCard flips a card to a resolved phase, preserving host", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", pendingEgress("eg-1"));
      expect(mgr.updateEgressPromptCard("sess-1", "eg-1", { phase: "added" })).toBe(true);
      const card = mgr.load("sess-1")[0].egressPrompt;
      expect(card?.phase).toBe("added");
      expect(card?.host).toBe("cdn.example.com");
    });

    it("returns false when no egress card matches the given id", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", pendingEgress("eg-1"));
      expect(mgr.updateEgressPromptCard("sess-1", "missing", { phase: "denied" })).toBe(false);
    });
  });

  it("round-trips a message carrying every optional field (serialization contract)", () => {
    const mgr = new ChatHistoryManager(dbManager);
    mgr.append("sess-1", EVERY_OPTIONAL_FIELD_MESSAGE);
    expect(mgr.load("sess-1")[0]).toEqual(EVERY_OPTIONAL_FIELD_MESSAGE);
  });

  it("degrades a legacy agent_review row to a plain aiReview card (docs/203 migration)", () => {
    const mgr = new ChatHistoryManager(dbManager);
    dbManager.db
      .prepare(
        "INSERT INTO messages (session_id, role, content, agent_review) VALUES (?, 'assistant', '', ?)",
      )
      .run(
        "sess-legacy",
        JSON.stringify({
          reviewId: "legacy-1",
          filePath: "docs/old.md",
          fileType: "markdown",
          findingCount: 3,
          snapshotHash: "deadbeef",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
    const [msg] = mgr.load("sess-legacy");
    expect(msg.aiReview).toEqual({
      reviewId: "legacy-1",
      filePath: "docs/old.md",
      markdown: "",
      reviewerLabel: "Reviewed earlier",
      legacy: true,
      findingCount: 3,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("prefers a present ai_review over a legacy agent_review on the same row", () => {
    const mgr = new ChatHistoryManager(dbManager);
    const card = {
      reviewId: "r9",
      filePath: "a.ts",
      markdown: "No material issues found.",
      reviewerLabel: "Reviewed by Claude",
      createdAt: "2026-06-05T00:00:00.000Z",
    };
    dbManager.db
      .prepare(
        "INSERT INTO messages (session_id, role, content, agent_review, ai_review) VALUES (?, 'assistant', '', ?, ?)",
      )
      .run("sess-both", JSON.stringify({ reviewId: "old", filePath: "a.ts", findingCount: 1, createdAt: "x" }), JSON.stringify(card));
    expect(mgr.load("sess-both")[0].aiReview).toEqual(card);
  });

  it("every inline-card field is exercised by the serialization contract (no emit-only cards, docs/188)", () => {
    for (const field of CARD_MESSAGE_FIELDS) {
      expect(
        EVERY_OPTIONAL_FIELD_MESSAGE[field],
        `Card field "${field}" is in CARD_MESSAGE_FIELDS but missing from the serialization contract — ` +
          `add it to EVERY_OPTIONAL_FIELD_MESSAGE and wire its column + toRow/fromRow so it survives a reload.`,
      ).toBeDefined();
    }
  });

  describe("recordUserMessageAgentId (docs/007 req 5)", () => {
    it("stamps the user row it names, and a retry's echo replaces the first", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "user", text: "same text" });
      const prompt = mgr.append("sess-1", { role: "user", text: "same text" });
      const reply = mgr.append("sess-1", { role: "assistant", text: "reply" });

      mgr.recordUserMessageAgentId("sess-1", prompt, "failed-attempt");
      mgr.recordUserMessageAgentId("sess-1", prompt, "kept-attempt");
      mgr.recordUserMessageAgentId("sess-1", reply, "not-a-prompt");
      mgr.recordUserMessageAgentId("other-session", prompt, "elsewhere");

      expect(mgr.load("sess-1").map((m) => m.agentMessageId)).toEqual([undefined, "kept-attempt", undefined]);
    });
  });

  describe("settings proposal card persistence (docs/299-agent-settings-access)", () => {
    const proposal = (cardId: string): PersistedMessage => ({
      role: "assistant",
      text: "",
      settingsProposal: {
        cardId,
        target: { key: "advanced.enableSubAgents" },
        label: "Multi-agent sessions",
        description: "Let the agent start child sessions.",
        path: "Settings › Advanced",
        from: "off",
        to: "on",
        phase: "pending",
        createdAt: "2026-06-05T00:00:00.000Z",
      },
    });

    it("finds a card by id, and only that card", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", proposal("set-a"));
      mgr.append("sess-1", proposal("set-b"));
      expect(mgr.getSettingsProposalCard("sess-1", "set-b")?.cardId).toBe("set-b");
      expect(mgr.getSettingsProposalCard("sess-1", "set-c")).toBeUndefined();
      // Cards are per session: another session's id must not resolve here.
      expect(mgr.getSettingsProposalCard("sess-2", "set-a")).toBeUndefined();
    });

    it("merges a phase patch into the stored card and returns what it stored", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", proposal("set-a"));

      const merged = mgr.updateSettingsProposalCard("sess-1", "set-a", {
        phase: "applied",
        resolvedAt: "2026-06-05T00:05:00.000Z",
        outcome: "Multi-agent sessions is on",
      });

      expect(merged).toMatchObject({
        cardId: "set-a",
        phase: "applied",
        resolvedAt: "2026-06-05T00:05:00.000Z",
        outcome: "Multi-agent sessions is on",
        // The patch must not drop the fields it does not name.
        label: "Multi-agent sessions",
        from: "off",
        to: "on",
      });
      expect(mgr.load("sess-1")[0].settingsProposal).toEqual(merged);
    });

    it("returns null for a card it does not hold, so a caller cannot emit a phantom card", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", proposal("set-a"));
      expect(mgr.updateSettingsProposalCard("sess-1", "set-missing", { phase: "applied" })).toBeNull();
    });

    it("skips an unparseable row rather than losing the readable cards beside it", () => {
      const mgr = new ChatHistoryManager(dbManager);
      dbManager.db
        .prepare("INSERT INTO messages (session_id, role, content, settings_proposal) VALUES (?, 'assistant', '', ?)")
        .run("sess-1", "{not json");
      mgr.append("sess-1", proposal("set-a"));
      expect(mgr.getSettingsProposalCard("sess-1", "set-a")?.cardId).toBe("set-a");
    });

    it("updates a card past an unparseable row beside it", () => {
      const mgr = new ChatHistoryManager(dbManager);
      dbManager.db
        .prepare("INSERT INTO messages (session_id, role, content, settings_proposal) VALUES (?, 'assistant', '', ?)")
        .run("sess-1", "{not json");
      mgr.append("sess-1", proposal("set-a"));
      expect(mgr.updateSettingsProposalCard("sess-1", "set-a", { phase: "dismissed" })?.phase).toBe("dismissed");
      expect(mgr.getSettingsProposalCard("sess-1", "set-a")?.phase).toBe("dismissed");
    });
  });

  describe("issue-write card persistence (docs/177)", () => {
    const writeCard = (cardId: string): PersistedMessage => ({
      role: "assistant",
      text: "",
      issueWrite: {
        cardId,
        tracker: "github:acme/planning",
        trackerName: "planning",
        issueId: "42",
        identifier: "planning#42",
        title: "Bug",
        url: "https://github.com/acme/planning/issues/42",
        verb: "comment",
        summary: "commented on planning#42",
        content: { comment: "Repro'd on staging — clamping the offset. PR incoming." },
        attribution: "user",
        undo: { kind: "comment", commentId: "c-99" },
        undoState: "available",
        createdAt: "2026-06-05T00:00:00.000Z",
      },
    });

    it("persists a write card so it replays on session attach", () => {
      const mgr = new ChatHistoryManager(dbManager);
      const msg = writeCard("iw-1");
      mgr.append("sess-1", msg);
      const loaded = new ChatHistoryManager(dbManager).load("sess-1");
      expect(loaded[0].issueWrite).toEqual(msg.issueWrite);
    });

    it("round-trips an edit card's label/priority undo snapshot (planning#94)", () => {
      const mgr = new ChatHistoryManager(dbManager);
      const msg: PersistedMessage = {
        role: "assistant",
        text: "",
        issueWrite: {
          cardId: "iw-edit",
          tracker: "linear",
          issueId: "SHI-9",
          identifier: "SHI-9",
          title: "Doc",
          verb: "edit",
          summary: "edited labels & priority on SHI-9 (priority: High; labels: security)",
          attribution: "workspace",
          undo: { kind: "edit", previousLabels: ["backend"], previousPriority: "low" },
          undoState: "available",
          createdAt: "2026-06-05T00:00:00.000Z",
        },
      };
      mgr.append("sess-1", msg);
      const card = new ChatHistoryManager(dbManager).load("sess-1")[0].issueWrite;
      expect(card?.undo).toEqual({ kind: "edit", previousLabels: ["backend"], previousPriority: "low" });
    });

    it("round-trips a comment-edit card's previous-body undo snapshot (planning#88)", () => {
      const mgr = new ChatHistoryManager(dbManager);
      const msg: PersistedMessage = {
        role: "assistant",
        text: "",
        issueWrite: {
          cardId: "iw-comment-edit",
          tracker: "linear",
          issueId: "SHI-9",
          identifier: "SHI-9",
          title: "Doc",
          verb: "comment-edit",
          summary: "edited a comment on SHI-9",
          content: { comment: "Corrected: the migration replays 1,344 comments." },
          attribution: "workspace",
          undo: { kind: "comment-edit", commentId: "c-99", previousBody: "the original text" },
          undoState: "available",
          createdAt: "2026-06-05T00:00:00.000Z",
        },
      };
      mgr.append("sess-1", msg);
      const card = new ChatHistoryManager(dbManager).load("sess-1")[0].issueWrite;
      expect(card).toEqual(msg.issueWrite);
    });

    it("round-trips a label-edit card's prior-values undo snapshot (planning#88)", () => {
      const mgr = new ChatHistoryManager(dbManager);
      const msg: PersistedMessage = {
        role: "assistant",
        text: "",
        issueWrite: {
          cardId: "iw-label-edit",
          tracker: "github:acme/planning",
          trackerName: "planning",
          issueId: "",
          identifier: "Bug",
          title: "",
          verb: "label-edit",
          summary: 'edited label renamed "bug" → "Bug", color → #d73a4a',
          content: { label: { before: "bug", after: "Bug" }, attrs: "color → #d73a4a" },
          attribution: "user",
          undo: {
            kind: "label-edit",
            labelId: "Bug",
            previousName: "bug",
            previousColor: "#ededed",
          },
          undoState: "available",
          createdAt: "2026-06-05T00:00:00.000Z",
        },
      };
      mgr.append("sess-1", msg);
      const card = new ChatHistoryManager(dbManager).load("sess-1")[0].issueWrite;
      expect(card).toEqual(msg.issueWrite);
    });

    it("round-trips the docs/189 line-2 content (comment preview, status delta)", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", writeCard("iw-comment"));
      const statusMsg: PersistedMessage = {
        role: "assistant",
        text: "",
        issueWrite: {
          cardId: "iw-status",
          tracker: "linear",
          issueId: "SHI-9",
          identifier: "SHI-9",
          title: "Doc",
          verb: "status",
          summary: "set SHI-9 → In Review",
          content: { status: { from: "In Progress", to: "In Review" } },
          attribution: "workspace",
          undo: { kind: "status", previousStatus: "In Progress" },
          undoState: "available",
          createdAt: "2026-06-05T00:00:00.000Z",
        },
      };
      mgr.append("sess-1", statusMsg);
      const loaded = new ChatHistoryManager(dbManager).load("sess-1");
      expect(loaded[0].issueWrite?.content).toEqual({
        comment: "Repro'd on staging — clamping the offset. PR incoming.",
      });
      expect(loaded[1].issueWrite?.content).toEqual({ status: { from: "In Progress", to: "In Review" } });
    });

    it("findIssueWriteCard recovers the tracker + undo snapshot by id", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "user", text: "comment please" });
      mgr.append("sess-1", writeCard("iw-1"));
      const card = mgr.findIssueWriteCard("sess-1", "iw-1");
      expect(card?.tracker).toBe("github:acme/planning");
      expect(card?.trackerName).toBe("planning");
      expect(card?.undo).toEqual({ kind: "comment", commentId: "c-99" });
      expect(mgr.findIssueWriteCard("sess-1", "missing")).toBeNull();
    });

    it("updateIssueWriteCard flips a card to undone in place", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", writeCard("iw-1"));
      expect(mgr.updateIssueWriteCard("sess-1", "iw-1", { undoState: "undone" })).toBe(true);
      const card = mgr.load("sess-1")[0].issueWrite;
      expect(card?.undoState).toBe("undone");
      expect(card?.summary).toBe("commented on planning#42");
    });

    it("returns false when no write card matches the given id", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", writeCard("iw-1"));
      expect(mgr.updateIssueWriteCard("sess-1", "missing", { undoState: "undone" })).toBe(false);
    });
  });

  describe("action-checklist submission (docs/299)", () => {
    const checklist = (cardId: string): PersistedMessage => ({
      role: "assistant",
      text: "",
      actionChecklist: {
        cardId,
        actions: [{ id: "1", label: "Open a PR", payload: "Open a PR" }],
        createdAt: "2026-09-13T00:00:00.000Z",
      },
    });

    it("records submittedAt inside the existing card JSON, so no migration is needed", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", checklist("a1"));
      // An older row reads as never submitted, which is the correct default.
      expect(mgr.findActionChecklistCard("sess-1", "a1")?.submittedAt).toBeUndefined();

      expect(mgr.updateActionChecklistCard("sess-1", "a1", { submittedAt: "2026-09-13T01:00:00.000Z" })).toBe(true);
      const card = mgr.load("sess-1")[0].actionChecklist;
      expect(card?.submittedAt).toBe("2026-09-13T01:00:00.000Z");
      expect(card?.actions).toHaveLength(1);
    });

    it("returns false when no checklist matches the given id", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", checklist("a1"));
      expect(mgr.updateActionChecklistCard("sess-1", "missing", { submittedAt: "x" })).toBe(false);
      expect(mgr.findActionChecklistCard("sess-1", "missing")).toBeNull();
    });
  });

  describe("self merge-watch arm card end (docs/239)", () => {
    const armCard = (watchId: string, prNumber: number): PersistedMessage => ({
      role: "assistant",
      text: "",
      selfMergeWatch: {
        cardId: `card-${watchId}`,
        watchId,
        prNumber,
        prUrl: `https://github.com/o/r/pull/${prNumber}`,
        createdAt: "2026-10-10T00:00:00.000Z",
      },
    });

    it("stores the end inside the existing card JSON, on the card of that arming only", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", armCard("w1", 43));
      mgr.append("sess-1", armCard("w2", 44));
      // An older row reads as still armed, which is the correct default.
      expect(mgr.findSelfMergeWatchCard("sess-1", "w1")?.ended).toBeUndefined();

      expect(mgr.updateSelfMergeWatchCard("sess-1", "w1", { ended: "replaced" })).toBe(true);
      const cards = mgr.load("sess-1").map((m) => m.selfMergeWatch);
      expect(cards.map((c) => c?.ended)).toEqual(["replaced", undefined]);
      expect(cards[0]?.prNumber).toBe(43);
    });

    it("does not reach a card of another session, and reports a missing card", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", armCard("w1", 43));
      expect(mgr.updateSelfMergeWatchCard("sess-2", "w1", { ended: "cancelled" })).toBe(false);
      expect(mgr.findSelfMergeWatchCard("sess-1", "missing")).toBeNull();
      expect(mgr.load("sess-1")[0].selfMergeWatch?.ended).toBeUndefined();
    });
  });

  describe("issue-ref card persistence (docs/188)", () => {
    const refCard = (cardId: string): PersistedMessage => ({
      role: "assistant",
      text: "",
      issueRef: {
        cardId,
        tracker: "github",
        identifier: "octocat/hello#42",
        title: "Bug",
        url: "https://github.com/octocat/hello/issues/42",
        status: "Open",
        statusType: "started",
        createdAt: "2026-06-05T00:00:00.000Z",
      },
    });

    it("persists a read card so it replays on session attach", () => {
      const mgr = new ChatHistoryManager(dbManager);
      const msg = refCard("ir-1");
      mgr.append("sess-1", msg);
      const loaded = new ChatHistoryManager(dbManager).load("sess-1");
      expect(loaded[0].issueRef).toEqual(msg.issueRef);
    });
  });

  it("persists error messages with isError flag", () => {
    const mgr = new ChatHistoryManager(dbManager);
    mgr.append("sess-1", { role: "assistant", text: "Error: something broke", isError: true });

    const loaded = mgr.load("sess-1");
    expect(loaded[0].isError).toBe(true);
  });

  it("deletes a session's history", () => {
    const mgr = new ChatHistoryManager(dbManager);
    mgr.append("sess-1", { role: "user", text: "To delete" });

    const deleted = mgr.delete("sess-1");
    expect(deleted).toBe(true);
    expect(mgr.load("sess-1")).toEqual([]);
  });

  it("returns false when deleting nonexistent session", () => {
    const mgr = new ChatHistoryManager(dbManager);
    expect(mgr.delete("nonexistent")).toBe(false);
  });

  it("lists session IDs that have stored history", () => {
    const mgr = new ChatHistoryManager(dbManager);
    mgr.append("sess-a", { role: "user", text: "A" });
    mgr.append("sess-b", { role: "user", text: "B" });

    const ids = mgr.listSessions();
    expect(ids).toContain("sess-a");
    expect(ids).toContain("sess-b");
    expect(ids).toHaveLength(2);
  });

  it("loads persisted history across manager instances", () => {
    const mgr1 = new ChatHistoryManager(dbManager);
    mgr1.append("sess-1", { role: "user", text: "Persisted" });

    const mgr2 = new ChatHistoryManager(dbManager);
    const loaded = mgr2.load("sess-1");
    expect(loaded).toHaveLength(1);
    expect(loaded[0].text).toBe("Persisted");
  });

  it("persists subagent events for Task tool transparency (109)", () => {
    const mgr = new ChatHistoryManager(dbManager);
    const msg: PersistedMessage = {
      role: "assistant",
      text: "Spawning subagent...",
      toolUse: [
        {
          type: "tool_use",
          id: "task-1",
          name: "Task",
          input: { description: "Audit", prompt: "Audit the codebase." },
        },
      ],
      toolResults: [{ toolUseId: "task-1", content: "## Report\n\nDone." }],
      subagentEvents: [
        {
          kind: "assistant",
          parentToolUseId: "task-1",
          text: "Reading...",
          toolUse: [
            { type: "tool_use", id: "sub-r1", name: "Read", input: { file_path: "/a.ts" } },
          ],
        },
        {
          kind: "tool_result",
          parentToolUseId: "task-1",
          toolResults: [{ toolUseId: "sub-r1", content: "file contents" }],
        },
      ],
    };

    mgr.append("sess-1", msg);

    const mgr2 = new ChatHistoryManager(dbManager);
    const loaded = mgr2.load("sess-1");
    expect(loaded).toHaveLength(1);
    expect(loaded[0].subagentEvents).toHaveLength(2);
    expect(loaded[0].subagentEvents![0].kind).toBe("assistant");
    expect(loaded[0].subagentEvents![0].parentToolUseId).toBe("task-1");
    expect(loaded[0].subagentEvents![1].kind).toBe("tool_result");
  });

  describe("updateLastMessage", () => {
    it("merges fields into the last finalized message", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "assistant", text: "Done" });

      const updatedId = mgr.updateLastMessage("sess-1", { commitHash: "abc123" });

      expect(updatedId).not.toBeNull();
      const messages = mgr.load("sess-1");
      expect(messages).toHaveLength(1);
      expect(messages[0].text).toBe("Done");
      expect(messages[0].commitHash).toBe("abc123");
    });

    it("updates only the last message when multiple exist", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "user", text: "Hello" });
      mgr.append("sess-1", { role: "assistant", text: "Hi" });

      mgr.updateLastMessage("sess-1", { text: "Updated hi" });

      const messages = mgr.load("sess-1");
      expect(messages).toHaveLength(2);
      expect(messages[0].text).toBe("Hello");
      expect(messages[1].text).toBe("Updated hi");
    });

    it("skips in-progress rows so postTurnCommit doesn't stamp commit info on a stale next-turn row", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "user", text: "first" });
      mgr.append("sess-1", { role: "assistant", text: "finalized answer" });
      mgr.append("sess-1", { role: "assistant", text: "next turn streaming...", inProgress: true });

      const updatedId = mgr.updateLastMessage("sess-1", { commitHash: "deadbeef" });

      expect(updatedId).not.toBeNull();
      const messages = mgr.load("sess-1");
      const finalized = messages.find((m) => m.text === "finalized answer");
      const transient = messages.find((m) => m.text === "next turn streaming...");
      expect(finalized?.commitHash).toBe("deadbeef");
      expect(transient?.commitHash).toBeUndefined();
    });

    it("is a no-op for an empty session", () => {
      const mgr = new ChatHistoryManager(dbManager);
      const id = mgr.updateLastMessage("nonexistent", { text: "ghost" });
      expect(id).toBeNull();
      expect(mgr.load("nonexistent")).toEqual([]);
    });
  });

  describe("truncate", () => {
    it("keeps only the first N messages", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "user", text: "A" });
      mgr.append("sess-1", { role: "assistant", text: "B" });
      mgr.append("sess-1", { role: "user", text: "C" });
      mgr.append("sess-1", { role: "assistant", text: "D" });

      const kept = mgr.truncate("sess-1", 2);
      expect(kept).toHaveLength(2);
      expect(kept[0].text).toBe("A");
      expect(kept[1].text).toBe("B");

      const loaded = mgr.load("sess-1");
      expect(loaded).toHaveLength(2);
    });

    it("returns all messages when count exceeds total", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "user", text: "Only one" });

      const kept = mgr.truncate("sess-1", 10);
      expect(kept).toHaveLength(1);
      expect(kept[0].text).toBe("Only one");
    });

    it("returns empty for a session with no messages", () => {
      const mgr = new ChatHistoryManager(dbManager);
      const kept = mgr.truncate("nonexistent", 5);
      expect(kept).toEqual([]);
    });
  });

  describe("transaction error propagation", () => {
    it("saveMessages rolls back on error and preserves original data", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("sess-1", { role: "user", text: "Original" });

      const internal = mgr as any;
      const origRun = internal.stmtInsert.run;
      let callCount = 0;
      vi.spyOn(internal.stmtInsert, "run").mockImplementation(function (this: unknown, ...args: unknown[]) {
        callCount++;
        if (callCount === 2) throw new Error("Simulated DB error");
        return origRun.apply(this, args);
      });

      expect(() =>
        mgr.saveMessages("sess-1", [
          { role: "user", text: "New A" },
          { role: "assistant", text: "New B" },
        ]),
      ).toThrow("Simulated DB error");

      vi.restoreAllMocks();

      const messages = mgr.load("sess-1");
      expect(messages).toHaveLength(1);
      expect(messages[0].text).toBe("Original");
    });
  });

  it("keeps a dismissed non-turn-failure notice in history with its dismissal stamped", () => {
    const mgr = new ChatHistoryManager(dbManager);
    mgr.append("sess-1", {
      role: "assistant",
      text: "",
      nonTurnFailure: {
        cardId: "ntf-1",
        purpose: "session-naming",
        serviceId: "deepseek",
        serviceName: "DeepSeek",
        billingMode: "key",
        modelId: "deepseek-flash",
        fallback: "The session kept its placeholder title.",
        createdAt: "2026-08-09T00:00:00.000Z",
      },
    });

    expect(mgr.updateNonTurnFailureCard("sess-1", "ntf-1", { dismissedAt: "2026-08-09T00:05:00.000Z" }))
      .toBe(true);

    const reloaded = mgr.load("sess-1");
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0].nonTurnFailure?.dismissedAt).toBe("2026-08-09T00:05:00.000Z");
    expect(reloaded[0].nonTurnFailure?.serviceName).toBe("DeepSeek");
  });

  it("reports false when dismissing a notice that is not in this session", () => {
    const mgr = new ChatHistoryManager(dbManager);
    expect(mgr.updateNonTurnFailureCard("sess-1", "missing", { dismissedAt: "x" })).toBe(false);
  });

  describe("consumeUnreportedBugOutcomes (nikzlabs/shipit#2350)", () => {
    const card = (over: Record<string, unknown>) => ({
      cardId: "c1",
      phase: "draft",
      title: "Preview won't reload",
      body: "b",
      stage2Ran: true,
      producer: "session",
      ...over,
    });

    it("returns a resolved card once, then never again", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("s1", {
        role: "assistant",
        text: "",
        bugReport: card({ phase: "filed", issueNumber: 7, issueUrl: "u" }) as never,
      });

      const first = mgr.consumeUnreportedBugOutcomes("s1");
      expect(first).toHaveLength(1);
      expect(first[0].issueNumber).toBe(7);
      expect(mgr.consumeUnreportedBugOutcomes("s1")).toHaveLength(0);
      expect(new ChatHistoryManager(dbManager).consumeUnreportedBugOutcomes("s1")).toHaveLength(0);
    });

    it("ignores cards that are not resolved", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("s1", { role: "assistant", text: "", bugReport: card({ phase: "draft" }) as never });
      mgr.append("s1", {
        role: "assistant",
        text: "",
        bugReport: card({ cardId: "c2", phase: "filing" }) as never,
      });
      expect(mgr.consumeUnreportedBugOutcomes("s1")).toHaveLength(0);
    });

    it("reports every card resolved since the last turn, not just the newest", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("s1", {
        role: "assistant",
        text: "",
        bugReport: card({ phase: "filed", issueNumber: 1, issueUrl: "u1" }) as never,
      });
      mgr.append("s1", {
        role: "assistant",
        text: "",
        bugReport: card({ cardId: "c2", phase: "dismissed" }) as never,
      });
      expect(mgr.consumeUnreportedBugOutcomes("s1").map((c) => c.cardId)).toEqual(["c1", "c2"]);
    });

    it("scopes to the session", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("s2", {
        role: "assistant",
        text: "",
        bugReport: card({ phase: "filed", issueNumber: 9, issueUrl: "u" }) as never,
      });
      expect(mgr.consumeUnreportedBugOutcomes("s1")).toHaveLength(0);
      expect(mgr.consumeUnreportedBugOutcomes("s2")).toHaveLength(1);
    });
  });

  describe("transcript revision (planning#324)", () => {
    const LAUNCH_ACK = JSON.stringify([{
      type: "text",
      text: "Async agent launched successfully. (This tool result is internal metadata — never quote or paste any part of it, including the agentId below, into a user-facing reply.)\nagentId: af0615944a51b458\nThe agent is working in the background. You will be notified automatically when it completes.",
    }]);

    const cardOf = (field: keyof PersistedMessage): PersistedMessage => ({
      role: "assistant",
      text: "",
      [field]: EVERY_OPTIONAL_FIELD_MESSAGE[field],
    });

    interface Mutation {
      what: string;
      seed?: (mgr: ChatHistoryManager) => void;
      run: (mgr: ChatHistoryManager) => void;
    }

    const MUTATIONS: Mutation[] = [
      {
        what: "append",
        run: (mgr) => mgr.append("s1", { role: "user", text: "hello" }),
      },
      {
        what: "saveMessages rewrites the whole transcript",
        seed: (mgr) => mgr.append("s1", { role: "user", text: "before" }),
        run: (mgr) => mgr.saveMessages("s1", [{ role: "user", text: "after" }]),
      },
      {
        what: "replaceInProgress rebuilds a turn's rows",
        seed: (mgr) => mgr.append("s1", { role: "assistant", text: "partial", inProgress: true }),
        run: (mgr) => mgr.replaceInProgress("s1", [{ role: "assistant", text: "more", inProgress: true }]),
      },
      {
        what: "finalizeInProgress closes a turn",
        seed: (mgr) => mgr.append("s1", { role: "assistant", text: "partial", inProgress: true }),
        run: (mgr) => mgr.finalizeInProgress("s1"),
      },
      {
        what: "clearInProgress drops an aborted turn",
        seed: (mgr) => mgr.append("s1", { role: "assistant", text: "partial", inProgress: true }),
        run: (mgr) => mgr.clearInProgress("s1"),
      },
      {
        what: "updateLastMessage stamps the commit hash",
        seed: (mgr) => mgr.append("s1", { role: "assistant", text: "done" }),
        run: (mgr) => expect(mgr.updateLastMessage("s1", { commitHash: "abc123" })).not.toBeNull(),
      },
      {
        what: "updateBugReportCard patches a card in place",
        seed: (mgr) => mgr.append("s1", cardOf("bugReport")),
        run: (mgr) => expect(mgr.updateBugReportCard("s1", "b1", { phase: "dismissed" })).toBe(true),
      },
      {
        what: "updatePermissionCard patches a card in place",
        seed: (mgr) => mgr.append("s1", cardOf("permissionPrompt")),
        run: (mgr) => expect(mgr.updatePermissionCard("s1", "p1", { phase: "denied" })).toBe(true),
      },
      {
        what: "updateEgressPromptCard patches a card in place",
        seed: (mgr) => mgr.append("s1", cardOf("egressPrompt")),
        run: (mgr) => expect(mgr.updateEgressPromptCard("s1", "eg1", { phase: "added" })).toBe(true),
      },
      {
        what: "updateIssueWriteCard patches a card in place",
        seed: (mgr) => mgr.append("s1", cardOf("issueWrite")),
        run: (mgr) => expect(mgr.updateIssueWriteCard("s1", "iw1", { undoState: "undone" })).toBe(true),
      },
      {
        what: "updateSubAgentConsultCard patches a card in place",
        seed: (mgr) => mgr.append("s1", cardOf("subAgentConsult")),
        run: (mgr) => expect(mgr.updateSubAgentConsultCard("s1", "sac1", { outputMarkdown: "later" })).toBe(true),
      },
      {
        what: "updateNonTurnFailureCard records a dismissal",
        seed: (mgr) => mgr.append("s1", cardOf("nonTurnFailure")),
        run: (mgr) => expect(mgr.updateNonTurnFailureCard("s1", "ntf1", { dismissedAt: "2026-08-21T00:00:00.000Z" })).toBe(true),
      },
      {
        what: "upsertReleaseCard appends the proposal",
        run: (mgr) => mgr.upsertReleaseCard("s1", EVERY_OPTIONAL_FIELD_MESSAGE.releaseCard!),
      },
      {
        what: "upsertReleaseCard advances an existing card in place",
        seed: (mgr) => mgr.upsertReleaseCard("s1", EVERY_OPTIONAL_FIELD_MESSAGE.releaseCard!),
        run: (mgr) => mgr.upsertReleaseCard("s1", {
          ...EVERY_OPTIONAL_FIELD_MESSAGE.releaseCard!,
          phase: "failed",
        }),
      },
      {
        what: "consumeUnreportedBugOutcomes marks a card as told",
        seed: (mgr) => mgr.append("s1", cardOf("bugReport")),
        run: (mgr) => expect(mgr.consumeUnreportedBugOutcomes("s1")).toHaveLength(1),
      },
      {
        what: "retireBackgroundSubagentResult rewrites a tool result",
        seed: (mgr) => mgr.append("s1", {
          role: "assistant",
          text: "launched",
          toolUse: [{ type: "tool_use", id: "toolu_bg1", name: "Agent", input: {} }],
          toolResults: [{ toolUseId: "toolu_bg1", content: LAUNCH_ACK }],
        }),
        run: (mgr) => expect(mgr.retireBackgroundSubagentResult(
          "s1",
          { toolUseId: "toolu_bg1", status: "completed", summary: "## Report" },
          { content: "## Report" },
        )).not.toBeNull(),
      },
      {
        what: "truncate drops the tail",
        seed: (mgr) => {
          mgr.append("s1", { role: "user", text: "one" });
          mgr.append("s1", { role: "assistant", text: "two" });
        },
        run: (mgr) => expect(mgr.truncate("s1", 1)).toHaveLength(1),
      },
      {
        what: "markRolledBackFromIndex greys out a turn",
        seed: (mgr) => mgr.append("s1", { role: "assistant", text: "rolled back" }),
        run: (mgr) => expect(mgr.markRolledBackFromIndex("s1", 0, "c0ffee")).toHaveLength(1),
      },
      {
        what: "clearRolledBack restores one",
        seed: (mgr) => {
          mgr.append("s1", { role: "assistant", text: "rolled back" });
          mgr.markRolledBackFromIndex("s1", 0, "c0ffee");
        },
        run: (mgr) => mgr.clearRolledBack("s1", [1]),
      },
      {
        what: "deleteMessageById removes a row",
        seed: (mgr) => mgr.append("s1", { role: "user", text: "gone soon" }),
        run: (mgr) => expect(mgr.deleteMessageById("s1", 1)).toBe(true),
      },
      {
        what: "delete wipes the session's history",
        seed: (mgr) => mgr.append("s1", { role: "user", text: "gone soon" }),
        run: (mgr) => expect(mgr.delete("s1")).toBe(true),
      },
    ];

    for (const { what, seed, run } of MUTATIONS) {
      it(`moves when ${what}`, () => {
        const mgr = new ChatHistoryManager(dbManager);
        seed?.(mgr);
        const before = mgr.transcriptRevision("s1");
        run(mgr);
        expect(mgr.transcriptRevision("s1")).toBeGreaterThan(before);
      });
    }

    it("is 0 for a session that has never held a message", () => {
      expect(new ChatHistoryManager(dbManager).transcriptRevision("never-used")).toBe(0);
    });

    it("moves for a raw SQL write that goes around the manager", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("s1", { role: "assistant", text: "original" });
      const before = mgr.transcriptRevision("s1");

      dbManager.db
        .prepare("UPDATE messages SET content = ? WHERE session_id = ?")
        .run("patched behind the manager's back", "s1");

      expect(mgr.transcriptRevision("s1")).toBeGreaterThan(before);
    });

    it("moves for an in-place patch that leaves MAX(id) and COUNT(*) untouched", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("s1", cardOf("bugReport"));
      const shape = () => dbManager.db
        .prepare("SELECT COUNT(*) AS n, MAX(id) AS maxId FROM messages WHERE session_id = ?")
        .get("s1") as { n: number; maxId: number };

      const before = { revision: mgr.transcriptRevision("s1"), ...shape() };
      expect(mgr.updateBugReportCard("s1", "b1", { phase: "dismissed" })).toBe(true);
      const after = { revision: mgr.transcriptRevision("s1"), ...shape() };

      expect(after.n).toBe(before.n);
      expect(after.maxId).toBe(before.maxId);
      expect(after.revision).toBeGreaterThan(before.revision);
      expect(mgr.load("s1")[0].bugReport?.phase).toBe("dismissed");
    });

    it("is scoped to the session — another session's writes do not move it", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("s1", { role: "user", text: "mine" });
      const mine = mgr.transcriptRevision("s1");

      mgr.append("s2", { role: "user", text: "theirs" });
      mgr.saveMessages("s2", [{ role: "user", text: "theirs, rewritten" }]);

      expect(mgr.transcriptRevision("s1")).toBe(mine);
      expect(mgr.transcriptRevision("s2")).toBeGreaterThan(0);
    });

    it("is shared by every manager over the same database", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("s1", { role: "user", text: "hello" });
      expect(new ChatHistoryManager(dbManager).transcriptRevision("s1"))
        .toBe(mgr.transcriptRevision("s1"));
    });

    it("never rewinds when a transcript is deleted and written again", () => {
      const mgr = new ChatHistoryManager(dbManager);
      mgr.append("s1", { role: "user", text: "first life" });
      const before = mgr.transcriptRevision("s1");

      mgr.delete("s1");
      expect(mgr.load("s1")).toEqual([]);
      mgr.append("s1", { role: "user", text: "second life" });

      expect(mgr.transcriptRevision("s1")).toBeGreaterThan(before);
    });
  });

  describe("rewind snapshots", () => {
    const chatSnapshot = { action: "chat" as const, messages: [{ role: "user" as const, text: "before the rewind" }] };
    let mgr: ChatHistoryManager;

    beforeEach(() => {
      mgr = new ChatHistoryManager(dbManager);
    });

    it("retires a session's in-place snapshots", () => {
      mgr.createRewindSnapshot("s1", chatSnapshot);
      mgr.createRewindSnapshot("s1", { action: "code", headHash: "abc1234", flippedMessageIds: [] });

      mgr.retireInPlaceRewindSnapshots("s1");

      expect(mgr.latestRewindSnapshot("s1")).toBeNull();
      expect(mgr.consumeRewindSnapshot("s1")).toBeNull();
    });

    // A late callback of the turn that was rewound can still write rows; that is not a new turn.
    it("keeps a snapshot through another session's turn and through transcript writes", () => {
      mgr.createRewindSnapshot("s1", chatSnapshot);

      mgr.retireInPlaceRewindSnapshots("s2");
      mgr.append("s1", { role: "assistant", text: "a notice", notice: true });
      mgr.replaceInProgress("s1", [{ role: "assistant", text: "a late write", inProgress: true }]);

      expect(mgr.consumeRewindSnapshot("s1")).toEqual(chatSnapshot);
    });

    it("keeps a fork snapshot", () => {
      const snapshot = mgr.createRewindSnapshot("s1", { action: "fork", childSessionId: "child", breadcrumbMessageId: 1 });

      mgr.retireInPlaceRewindSnapshots("s1");

      expect(mgr.latestRewindSnapshot("s1")?.id).toBe(snapshot.id);
    });
  });
});
