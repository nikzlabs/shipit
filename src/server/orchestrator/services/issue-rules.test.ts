import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseManager } from "../../shared/database.js";
import type { TrackerDestination } from "../../shared/declared-tracker.js";
import { ChatHistoryManager } from "../chat-history.js";
import { IssueRuleProposalStore } from "../issue-rule-proposal-store.js";
import { IssueRuleStore } from "../issue-rule-store.js";
import type { SessionRunnerInterface } from "../session-runner.js";
import { SessionManager } from "../sessions.js";
import type { Tracker } from "../trackers/index.js";
import { createTestCredentialStore } from "../integration_tests/test-helpers.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { prepareCardOutcomeNotices } from "./card-kinds.js";
import { noteAgentCommentUrl, noteAgentWrite, noteUndoneWrite } from "./issue-sessions.js";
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
let tmpDir: string;

const NEW = { name: "Comments", event: "comment" };
const propose = (yaml: object = {}, id?: string) =>
  proposeIssueRule(deps, S, { text: stringify(id ? yaml : { ...NEW, ...yaml }), id });
/** The saved rule's id. */
const confirmed = async (yaml: object = {}, id?: string): Promise<string> => {
  const card = await propose(yaml, id);
  expect(confirmIssueRuleProposal(deps, S, card.cardId).card.phase).toBe("confirmed");
  return id ?? rules.list().at(-1)!.id;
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-rules-"));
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
    repoStore: { get: (url: string) => ({ url }) as never, find: () => undefined, isTrusted: () => true },
    credentialStore: createTestCredentialStore(tmpDir),
    hasRepo: () => true,
    destinationsFor: () => DESTINATIONS,
    trackerFor: () => ({
      isConfigured: () => true,
      listLabels: () => Promise.resolve([{ name: "Agent" }, { name: "2026" }]),
      listStatuses: () => Promise.resolve([{ name: "Open" }, { name: "Closed" }]),
      resolveAccount: (handle: string) => Promise.resolve({ id: ids[handle] ?? `id-${handle}`, name: handle }),
    }) as unknown as Tracker,
  };
});

afterEach(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("proposing an issue rule", () => {
  it("reads every tracker but a plugin's, for the user's own accounts, unless told otherwise (req 3, 4)", async () => {
    const card = await propose();
    expect(value(card, "Trackers")?.after).toBe("o/app, planning (o/plan), roadmap (SHI)");
    expect(value(card, "Accounts")?.after).toBe("me (GitHub), me (Linear)");
    expect(rules.list()).toEqual([]);
    const one = await propose({ trackers: ["planning"], accounts: ["alice"] });
    expect(value(one, "Accounts")?.after).toBe("alice (GitHub)");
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
    const id = await confirmed({ trackers: ["roadmap"], accounts: ["Ann"] });
    ids.Ann = "another-ann";
    const card = await propose({ accounts: ["Ann"], enabled: false }, id);
    expect(value(card, "Accounts")).toEqual({
      label: "Accounts", before: "Ann (Linear, id id-Ann)", after: "Ann (Linear, id another-ann)",
    });
    expect(value(await propose({ accounts: ["Ann", "Bob"] }, id), "Accounts")?.after).toBe("Ann (Linear, id another-ann), Bob (Linear)");
  });
});

describe("confirming an issue rule", () => {
  it("keeps the start of what the rule had, and starts what is new from now (req 16)", async () => {
    const id = await confirmed({ trackers: ["planning"] });
    const before = rules.get(id)!;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await confirmed({ trackers: ["planning", "o/app"], accounts: ["me", "alice"] }, id);
    const after = rules.get(id)!;
    expect(after.trackers[0].since).toBe(before.trackers[0].since);
    expect(after.accounts[0].since).toBe(before.accounts[0].since);
    expect(after.trackers[1].since > before.trackers[0].since).toBe(true);
    expect(after.accounts[1].since > before.accounts[0].since).toBe(true);

    // Another event is another rule: what happened before does not trigger it.
    await confirmed({ event: { status: "closed" } }, id);
    expect(rules.get(id)!.trackers[0].since > before.trackers[0].since).toBe(true);
  });

  it("drops what still waited from a tracker the rule no longer reads", async () => {
    const id = await confirmed({ trackers: ["planning", "o/app"] });
    for (const trackerKey of ["github:o/plan", "github:o/app"]) {
      rules.addEvent({
        ruleId: id, trackerKey, eventId: "1", issueId: "7", identifier: "x#7", event: { kind: "comment" }, author: "me",
        authorId: "id-me", body: "text", createdAt: "x", seenAt: "x",
      }, "pending");
    }
    await confirmed({ trackers: ["planning"] }, id);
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

describe("labels, statuses and starting sessions", () => {
  it("writes labels and statuses as the tracker does, and refuses one it does not have (req 37)", async () => {
    const card = await propose({ event: { labelAdded: "agent" }, filters: { statuses: ["OPEN"], labels: [2026] } });
    expect(value(card, "When")?.after).toBe("Label “Agent” added");
    expect(value(card, "Only issues with")?.after).toBe("label “2026” and status “Open”");
    await expect(propose({ event: { labelAdded: "agnet" } })).rejects.toThrow(/has no label "agnet". There: Agent, 2026/);
    await expect(propose({ event: { status: "Doing" } })).rejects.toThrow(/There: Open, Closed/);
    await expect(propose({ event: { labelAdded: "agent", status: "Open" } })).rejects.toThrow(/event must be/);
    await expect(propose({ filter: {} })).rejects.toThrow(/Unknown field "filter"/);
  });

  it("starts in the rule's repository with this session's model, and three at work at once (reqs 34, 42)", async () => {
    const card = await propose({ start: { prompt: "Fix it.", params: { permissionMode: "auto" } } });
    expect(card).toMatchObject({ starts: true, prompt: { after: "Fix it." } });
    expect(value(card, "Working at once")?.after).toBe("3");
    expect(card.values.map((v) => v.label)).toContain("Permission mode");
    const id = await confirmed({ start: { prompt: "Fix it.", params: { permissionMode: "auto" } } });
    expect(rules.get(id)?.start).toMatchObject({
      maxWorking: 3, spec: { target: { kind: "repo", repoUrl: REPO }, prompt: "Fix it.", params: { permissionMode: "auto" } },
    });

    const change = await propose({ start: { maxWorking: 5 } }, id);
    expect(change.values).toEqual([{ label: "Working at once", before: "3", after: "5" }]);
    expect(change.prompt).toBeUndefined();
    await confirmed({ start: null }, id);
    expect(rules.get(id)?.start).toBeUndefined();
  });

  it("refuses a start that could not work", async () => {
    await expect(propose({ start: {} })).rejects.toThrow(/needs start.prompt/);
    await expect(propose({ start: { prompt: "x", maxWorking: 0 } })).rejects.toThrow(/from 1 to 50/);
    await expect(propose({ start: { prompt: "x", params: { model: "no-such-model" } } })).rejects.toThrow(/does not offer the model/);
    await expect(proposeIssueRule(deps, S, { text: "event: comment" })).rejects.toThrow(/needs name and event/);
    await expect(propose({ name: "x" }, "nope")).rejects.toThrow(/no issue rule with the id "nope"/);
  });

  it("lets a repository have several rules, and a new one never makes another's card stale (req 33)", async () => {
    const first = await confirmed();
    const change = await propose({ enabled: false }, first);
    await confirmed({ name: "Second", event: { status: "closed" } });
    expect(confirmIssueRuleProposal(deps, S, change.cardId).card.phase).toBe("confirmed");
    expect(rules.list(REPO).map((r) => [r.name, r.enabled])).toEqual([["Comments", false], ["Second", true]]);
  });
});

describe("a label or status that an agent changes (req 36)", () => {
  const KEY = "github:o/plan";
  const GITHUB = { repo: { owner: "o", repo: "app" } } as never;
  const issue = (labels: string[], status = "Open") =>
    ({ id: "42", identifier: "planning#42", labels: labels.map((name) => ({ name })), status: { name: status } }) as never;
  const isAgents = (event: Parameters<IssueRuleStore["isAgentChange"]>[2], secondsLater = 0) =>
    rules.isAgentChange(KEY, "42", event, new Date(Date.now() + secondsLater * 1000).toISOString());
  const added = (label: string) => ({ kind: "label", label, change: "added" }) as const;

  it("is noted as what it changed, for about the time it was made", () => {
    noteAgentWrite({ rules }, KEY, { issue: issue(["a", "b"]), undo: { kind: "edit", previousLabels: ["a", "c"] } }, GITHUB);
    expect(isAgents(added("B"))).toBe(true);
    expect(isAgents({ kind: "label", label: "c", change: "removed" })).toBe(true);
    expect(isAgents(added("a"))).toBe(false);
    expect(isAgents(added("b"), 300)).toBe(false);
    noteAgentWrite({ rules }, KEY, { issue: issue([], "Closed"), undo: { kind: "status", previousStatus: "Open" } }, GITHUB);
    expect(isAgents({ kind: "status", status: "closed" })).toBe(true);
    expect(isAgents({ kind: "status", status: "open" })).toBe(false);
  });

  it("covers an issue it files, and the Undo of a write", () => {
    noteAgentWrite({ rules }, KEY, { issue: issue(["new"]), undo: { kind: "create" } }, GITHUB);
    expect([isAgents(added("new")), isAgents({ kind: "status", status: "Open" }), isAgents(added("x"))]).toEqual([true, true, false]);
    const undo = (kind: object) =>
      noteUndoneWrite({ rules }, { tracker: KEY, issueId: "42", identifier: "planning#42", undo: kind as never }, GITHUB);
    undo({ kind: "edit", previousTitle: "x" });
    expect(isAgents(added("x"))).toBe(false);
    undo({ kind: "edit", previousLabels: [] });
    expect(isAgents(added("x"))).toBe(true);
    expect(isAgents({ kind: "status", status: "Closed" })).toBe(false);
    undo({ kind: "create" });
    expect(isAgents({ kind: "status", status: "Closed" })).toBe(true);
  });
});
