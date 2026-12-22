import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseManager } from "../../shared/database.js";
import type { TrackerDestination } from "../../shared/declared-tracker.js";
import { ChatHistoryManager } from "../chat-history.js";
import { IssueRuleProposalStore } from "../issue-rule-proposal-store.js";
import { IssueRuleStore, type RuleComment } from "../issue-rule-store.js";
import type { SessionRunnerInterface } from "../session-runner.js";
import { SessionManager } from "../sessions.js";
import type { Tracker } from "../trackers/index.js";
import { prepareCardOutcomeNotices } from "./card-kinds.js";
import { noteAgentCommentUrl } from "./issue-sessions.js";
import { cancelIssueRuleProposal, confirmIssueRuleProposal, proposeIssueRule, type IssueRuleDeps } from "./issue-rules.js";

const S = "s1";
const REPO = "https://github.com/o/app";
const DESTINATIONS: TrackerDestination[] = [
  { id: "github", kind: "github", key: "o/app" },
  { id: "github:o/plan", kind: "github", key: "o/plan", name: "planning" },
  { id: "linear:SHI", kind: "linear", key: "SHI", name: "roadmap" },
  { id: "github:o/plugin", kind: "github", key: "o/plugin", name: "plug", origin: "plugin" },
];

let db: DatabaseManager;
let rules: IssueRuleStore;
let proposals: IssueRuleProposalStore;
let history: ChatHistoryManager;
let deps: IssueRuleDeps;
let ids: Record<string, string>;

const propose = (input: Parameters<typeof proposeIssueRule>[2] = {}) => proposeIssueRule(deps, S, input);
const confirmed = async (input: Parameters<typeof proposeIssueRule>[2] = {}) => {
  const card = await propose(input);
  return confirmIssueRuleProposal(deps, S, card.cardId).card;
};
const value = (card: { values: { label: string; before?: string; after: string }[] }, label: string) =>
  card.values.find((v) => v.label === label);

beforeEach(() => {
  db = new DatabaseManager(":memory:");
  const sessionManager = new SessionManager(db);
  sessionManager.track(S, "A session");
  sessionManager.setRemoteUrl(S, REPO);
  rules = new IssueRuleStore(db);
  proposals = new IssueRuleProposalStore(db);
  history = new ChatHistoryManager(db);
  ids = {};
  const runner = {
    emitMessage: () => {},
    running: false,
    chatMessageGroups: [],
    recordedCards: [],
    steeredMessages: [],
    getTurnEventBuffer: () => [],
    lastPersistedBufferIndex: 0,
  } as unknown as SessionRunnerInterface;
  deps = {
    rules,
    proposals,
    chatHistoryManager: history,
    sessionManager,
    getRunnerRegistry: () => undefined,
    runnerFor: () => Promise.resolve(runner),
    hasRepo: () => true,
    destinationsFor: () => DESTINATIONS,
    trackerFor: () => ({
      isConfigured: () => true,
      resolveAccount: (handle: string) => Promise.resolve({ id: ids[handle] ?? `id-${handle}`, name: handle }),
    }) as unknown as Tracker,
  };
});

afterEach(() => db.close());

describe("proposing an issue rule", () => {
  it("reads every tracker but a plugin's, for the user's own accounts, unless told otherwise (req 3, 4)", async () => {
    const card = await propose();
    expect(value(card, "Trackers")?.after).toBe("o/app, planning (o/plan), roadmap (SHI)");
    expect(value(card, "Comments by")?.after).toBe("me (GitHub), me (Linear)");
    expect(rules.list()).toEqual([]);
    const one = await propose({ trackers: ["planning"], accounts: ["alice"] });
    expect(value(one, "Comments by")?.after).toBe("alice (GitHub)");
  });

  it("refuses what could not work, by name", async () => {
    await expect(propose({ trackers: ["plug"] })).rejects.toThrow(/"plug" is not a tracker a rule can read/);
    await expect(propose({ accounts: ["alice"] })).rejects.toThrow(/github:alice or linear:alice/);
    await expect(propose({ accounts: ["github:me"] })).rejects.toThrow(/list no Linear account/);
    await expect(propose({ trackers: ["planning"], accounts: ["linear:me"] })).rejects.toThrow(/reads no Linear tracker/);
  });

  it("takes a declared name before another tracker's key", async () => {
    deps.destinationsFor = () => [
      { id: "linear:PLAN", kind: "linear", key: "PLAN", name: "roadmap" },
      { id: "github:o/plan", kind: "github", key: "o/plan", name: "plan" },
    ];
    expect(value(await propose({ trackers: ["plan"] }), "Trackers")?.after).toBe("plan (o/plan)");
  });

  it("shows that an account is somebody else, also when the name is the same (req 2)", async () => {
    await confirmed({ trackers: ["roadmap"], accounts: ["Ann"] });
    ids.Ann = "another-ann";
    const card = await propose({ accounts: ["Ann"], enabled: false });
    expect(value(card, "Comments by")).toEqual({
      label: "Comments by", before: "Ann (Linear, id id-Ann)", after: "Ann (Linear, id another-ann)",
    });
    expect(value(await propose({ accounts: ["Ann", "Bob"] }), "Comments by")?.after).toBe("Ann (Linear, id another-ann), Bob (Linear)");
  });
});

describe("confirming an issue rule", () => {
  it("keeps the start of what the rule had, and starts what is new from now (req 16)", async () => {
    await confirmed({ trackers: ["planning"] });
    const before = rules.get(REPO)!;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await confirmed({ trackers: ["planning", "o/app"], accounts: ["me", "alice"] });
    const after = rules.get(REPO)!;
    expect(after.trackers[0].since).toBe(before.trackers[0].since);
    expect(after.accounts[0].since).toBe(before.accounts[0].since);
    expect(after.trackers[1].since > before.trackers[0].since).toBe(true);
    expect(after.accounts[1].since > before.accounts[0].since).toBe(true);
  });

  it("drops what still waited from a tracker the rule no longer reads", async () => {
    await confirmed({ trackers: ["planning", "o/app"] });
    const waiting = (trackerKey: string): RuleComment => ({
      repoUrl: REPO, trackerKey, commentId: "1", issueId: "7", identifier: "x#7", author: "me", authorId: "id-me",
      body: "text", createdAt: "x", seenAt: "x",
    });
    rules.addComment(waiting("github:o/plan"), "pending");
    rules.addComment(waiting("github:o/app"), "pending");
    await confirmed({ trackers: ["planning"] });
    expect(rules.pending("github:o/plan")).toHaveLength(1);
    expect(rules.pending("github:o/app")).toEqual([]);
  });

  it("tells the agent once what the user decided", async () => {
    const card = await propose();
    const notices = () => prepareCardOutcomeNotices({ chatHistoryManager: history, issueRuleProposals: proposals }, S);
    expect(notices()).toEqual([]);
    expect(cancelIssueRuleProposal(deps, S, card.cardId).card.phase).toBe("cancelled");
    expect(confirmIssueRuleProposal(deps, S, card.cardId).acted).toBe(false);
    const [notice] = notices();
    expect(notice.cardIds).toEqual([card.cardId]);
    notice.delivered();
    expect(notices()).toEqual([]);
    expect(rules.list()).toEqual([]);
  });
});

describe("a comment an agent posts with `gh pr comment` (req 7)", () => {
  it("is noted by its address, also when the number was an issue's", () => {
    noteAgentCommentUrl({ rules }, "https://github.com/O/Plan/issues/42#issuecomment-99");
    expect(rules.isAgentComment("github:o/plan", "99")).toBe(true);
    noteAgentCommentUrl({ rules }, "https://example.com/x#issuecomment-1");
    noteAgentCommentUrl(undefined, "https://github.com/o/plan/issues/42#issuecomment-1");
  });
});
