import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ChatHistoryManager } from "./chat-history.js";
import { CredentialStore } from "./credential-store.js";
import type { GitHubAuthManager } from "./github-auth.js";
import {
  applyMergedPrIssueRefs,
  dropIssueClaims,
  giveBackSessionIssue,
  listOpenIssueClaims,
  markIssueStartedFromSeed,
  type IssueLifecycleDeps,
} from "./issue-lifecycle.js";
import type { SessionRunnerRegistry } from "./session-runner.js";
import { SessionManager } from "./sessions.js";
import { otherIssueAssignees } from "./services/issue-claim.js";
import { undoIssueWrite } from "./services/issues.js";
import { createTestDatabaseManager } from "./integration_tests/test-helpers.js";
import type { DatabaseManager } from "../shared/database.js";
import type { IssueRef } from "../shared/types.js";

const REPO = "octocat/hello-world";
const REF: IssueRef = {
  tracker: "github",
  identifier: `${REPO}#42`,
  title: "Login crashes",
  url: `https://github.com/${REPO}/issues/42`,
};
const GH = { token: "ghp_test", repo: { owner: "octocat", repo: "hello-world" } };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** One GitHub issue and one Linear issue that keep what is written to them. */
function makeTracker() {
  const github = {
    assignees: [] as string[],
    state: "open",
    stateReason: null as string | null,
    comments: [] as string[],
    dropAssignments: false,
    failComments: false,
    failRemoval: false,
    /** Somebody who takes the issue between ShipIt's read and its write. */
    joinsFirst: undefined as string | undefined,
    urls: [] as string[],
    writes: 0,
  };
  const linear = {
    assignee: null as { id: string; displayName: string } | null,
    state: "Todo",
    comments: [] as string[],
    /** Ana takes the issue after this many reads of it. */
    takenAfterReads: Infinity,
  };
  const states = [
    { id: "s-todo", name: "Todo", type: "unstarted", position: 1 },
    { id: "s-prog", name: "In Progress", type: "started", position: 2 },
    { id: "s-done", name: "Done", type: "completed", position: 3 },
  ];

  const githubIssue = () => ({
    id: 1,
    number: 42,
    title: REF.title,
    html_url: REF.url,
    state: github.state,
    state_reason: github.stateReason,
    labels: [],
    body: "",
    assignee: github.assignees[0] ? { login: github.assignees[0] } : null,
    assignees: github.assignees.map((login) => ({ login })),
  });
  const linearIssue = () => ({
    id: "uuid-12",
    identifier: "SHI-12",
    title: "Linear issue",
    url: "https://linear.app/x/issue/SHI-12",
    priority: 0,
    state: states.find((s) => s.name === linear.state),
    assignee: linear.assignee,
    labels: { nodes: [] },
    team: { id: "t", key: "SHI", states: { nodes: states } },
  });

  const fetchImpl = (async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (url.includes("linear.app")) {
      const query = String(body.query);
      const vars = (body.variables ?? {}) as { input?: Record<string, unknown>; body?: string };
      if (query.includes("commentCreate")) {
        linear.comments.push((vars.input?.body as string | undefined) ?? vars.body ?? "");
        return json({ data: { commentCreate: { success: true, comment: { id: "c1", body: "" } } } });
      }
      if (query.includes("issueUpdate")) {
        const input = vars.input ?? {};
        if ("assigneeId" in input) {
          linear.assignee = input.assigneeId ? { id: input.assigneeId as string, displayName: "Me" } : null;
        }
        if (input.stateId) linear.state = states.find((s) => s.id === input.stateId)!.name;
        return json({ data: { issueUpdate: { success: true, issue: linearIssue() } } });
      }
      if (query.includes("viewer")) return json({ data: { viewer: { id: "u-me" } } });
      const read = linearIssue();
      if (--linear.takenAfterReads === 0) linear.assignee = { id: "u-ana", displayName: "Ana" };
      return json({ data: { issue: read } });
    }
    if (url.endsWith("/user")) return json({ login: "me" });
    if (method !== "GET") {
      github.writes++;
      github.urls.push(url);
    }
    if (url.endsWith("/comments")) {
      if (github.failComments) return json({ message: "Comments are locked" }, 422);
      github.comments.push(String(body.body));
      return json({ id: 7, body: body.body, user: { login: "me" } });
    }
    if (url.endsWith("/assignees")) {
      const named = body.assignees as string[];
      if (method === "DELETE") {
        if (github.failRemoval) return json({ message: "Server hiccup" }, 500);
        github.assignees = github.assignees.filter((a) => !named.includes(a));
      } else {
        if (github.joinsFirst) github.assignees.push(github.joinsFirst);
        if (!github.dropAssignments) github.assignees.push(...named);
      }
      return json(githubIssue());
    }
    if (method === "PATCH") {
      if (body.assignees) github.assignees = body.assignees as string[];
      if (body.state) {
        github.state = body.state as string;
        github.stateReason = (body.state_reason as string | undefined) ?? null;
      }
    }
    return json(githubIssue());
  }) as unknown as typeof fetch;
  return { github, linear, fetchImpl };
}

describe("an issue taken by a session (docs/349-start-session-assigns-issue)", () => {
  let tmpDir: string;
  let db: DatabaseManager;
  let sessions: SessionManager;
  let history: ChatHistoryManager;
  let store: CredentialStore;
  let tracker: ReturnType<typeof makeTracker>;
  let deps: IssueLifecycleDeps;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-claim-"));
    db = createTestDatabaseManager();
    sessions = new SessionManager(db);
    history = new ChatHistoryManager(db);
    store = new CredentialStore(tmpDir);
    tracker = makeTracker();
    deps = {
      credentialStore: store,
      trackerFetchImpl: tracker.fetchImpl,
      githubAuthManager: { getToken: () => "ghp_test" } as unknown as GitHubAuthManager,
      sessionManager: sessions,
      chatHistoryManager: history,
      runnerRegistry: { get: () => undefined } as unknown as SessionRunnerRegistry,
      issueTriggers: undefined,
    };
    addSession("s1");
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function addSession(id: string, parentSessionId?: string): void {
    sessions.track(id, id);
    sessions.setRemoteUrl(id, `https://github.com/${REPO}.git`);
    sessions.setBranch(id, `branch-${id}`);
    if (parentSessionId) {
      db.db.prepare("UPDATE sessions SET parent_session_id = ? WHERE id = ?").run(parentSessionId, id);
    }
  }

  const verbs = () => history.load("s1").flatMap((m) => (m.issueWrite ? [m.issueWrite.verb] : []));
  const notices = () => history.load("s1").flatMap((m) => (m.notice ? [m.text] : []));

  it("assigns a free issue and names the branch and the repository in a comment", async () => {
    await markIssueStartedFromSeed(deps, "s1", REF);
    expect(tracker.github.assignees).toEqual(["me"]);
    expect(tracker.github.comments).toEqual([`Agent: Started a ShipIt session on branch \`branch-s1\` in ${REPO}.`]);
    expect(verbs()).toEqual(["assignee", "comment"]);
    expect(await listOpenIssueClaims(deps, "s1")).toEqual([
      { sessionId: "s1", identifier: REF.identifier, title: REF.title },
    ]);
  });

  it("leaves somebody else's assignment, still records the session, and has nothing to give back", async () => {
    tracker.github.assignees = ["ana"];
    await markIssueStartedFromSeed(deps, "s1", REF);
    expect(tracker.github.assignees).toEqual(["ana"]);
    expect(tracker.github.comments).toHaveLength(1);
    expect(await listOpenIssueClaims(deps, "s1")).toEqual([]);
  });

  it("names only the other assignees", async () => {
    const others = () => otherIssueAssignees(store, "github", "42", tracker.fetchImpl, GH);
    expect(await others()).toEqual([]);
    tracker.github.assignees = ["me"];
    expect(await others()).toEqual([]);
    tracker.github.assignees = ["ana", "me", "bo"];
    expect(await others()).toEqual(["ana", "bo"]);
  });

  it("writes no assignment and no comment, and offers nothing, while the setting is off", async () => {
    store.setDeclaredSetting("advanced.assignIssueOnStart", false);
    await markIssueStartedFromSeed(deps, "s1", REF);
    expect(tracker.github).toMatchObject({ assignees: [], comments: [] });
    expect(await listOpenIssueClaims(deps, "s1")).toEqual([]);
  });

  it("says so when the tracker drops the assignment or refuses the comment", async () => {
    tracker.github.dropAssignments = true;
    tracker.github.failComments = true;
    await markIssueStartedFromSeed(deps, "s1", REF);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("could not assign");
    expect(notices()[0]).toContain("Comments are locked");
    expect(await listOpenIssueClaims(deps, "s1")).toEqual([]);
  });

  it("gives back only its own assignment and does it once", async () => {
    await markIssueStartedFromSeed(deps, "s1", REF);
    tracker.github.assignees = ["me", "ana"];
    const result = await giveBackSessionIssue(deps, "s1");
    expect(tracker.github.assignees).toEqual(["ana"]);
    expect(tracker.github.comments[1]).toMatch(/^Agent: .*stopped before the work was done\.$/);
    expect(notices()).toEqual([result.message]);
    await expect(giveBackSessionIssue(deps, "s1")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("closes an issue as not planned again when that is what the start had reopened", async () => {
    Object.assign(tracker.github, { state: "closed", stateReason: "not_planned" });
    await markIssueStartedFromSeed(deps, "s1", REF);
    expect(tracker.github).toMatchObject({ state: "open", stateReason: null });
    await giveBackSessionIssue(deps, "s1");
    expect(tracker.github).toMatchObject({ state: "closed", stateReason: "not_planned" });
  });

  it("does not offer or change an issue that was closed or reassigned in the meantime", async () => {
    await markIssueStartedFromSeed(deps, "s1", REF);
    tracker.github.assignees = ["ana"];
    expect(await listOpenIssueClaims(deps, "s1")).toEqual([]);
    tracker.github.assignees = ["me"];
    tracker.github.state = "closed";
    expect(await listOpenIssueClaims(deps, "s1")).toEqual([]);

    const before = tracker.github.writes;
    expect((await giveBackSessionIssue(deps, "s1")).message).toContain("already Closed");
    expect(tracker.github.writes).toBe(before);
  });

  it("keeps the claim when giving back fails, so it can be tried again", async () => {
    tracker.github.state = "closed";
    await markIssueStartedFromSeed(deps, "s1", REF);
    tracker.github.failRemoval = true;
    await expect(giveBackSessionIssue(deps, "s1")).rejects.toMatchObject({ statusCode: 502 });
    tracker.github.failRemoval = false;
    await giveBackSessionIssue(deps, "s1");
    expect(tracker.github).toMatchObject({ assignees: [], state: "closed" });
  });

  it("steps back when somebody takes the issue between the read and the write", async () => {
    tracker.github.joinsFirst = "ana";
    await markIssueStartedFromSeed(deps, "s1", REF);
    expect(tracker.github.assignees).toEqual(["ana"]);
    expect(verbs()).not.toContain("assignee");
    expect(await listOpenIssueClaims(deps, "s1")).toEqual([]);
  });

  it("leaves the status to somebody who joined and is still assigned", async () => {
    tracker.github.state = "closed";
    await markIssueStartedFromSeed(deps, "s1", REF);
    tracker.github.assignees.push("ana");
    await giveBackSessionIssue(deps, "s1");
    expect(tracker.github).toMatchObject({ assignees: ["ana"], state: "open" });
  });

  it("forgets every claim on an issue that the user no longer has", async () => {
    addSession("s2");
    await markIssueStartedFromSeed(deps, "s1", REF);
    await markIssueStartedFromSeed(deps, "s2", REF);
    dropIssueClaims(sessions, GH, "github", "42");
    expect(sessions.listIssueClaims()).toEqual([]);
  });

  it("stops writing once the session is archived", async () => {
    const starting = markIssueStartedFromSeed(deps, "s1", REF);
    sessions.archive("s1");
    await starting;
    expect(tracker.github.writes).toBe(0);
  });

  it("leaves the issue alone when the session is archived before a slow give-back", async () => {
    await markIssueStartedFromSeed(deps, "s1", REF);
    const givingBack = giveBackSessionIssue(deps, "s1");
    sessions.archive("s1");
    expect((await givingBack).message).toContain("archived");
    expect(tracker.github.assignees).toEqual(["me"]);
  });

  it("ends the claim of an archived session that had the issue before", async () => {
    addSession("s2");
    await markIssueStartedFromSeed(deps, "s1", REF);
    await markIssueStartedFromSeed(deps, "s2", REF);
    sessions.archive("s1");
    await giveBackSessionIssue(deps, "s2");
    expect(sessions.listIssueClaims()).toEqual([]);
  });

  it.each([
    ["https://user:secret@gitlab.com/group/sub/app.git", "sub/app"],
    ["git@gitlab.com:group/app.git", "group/app"],
  ])("names the repository of %s without its credentials", async (remote, name) => {
    sessions.setRemoteUrl("s1", remote);
    await markIssueStartedFromSeed(deps, "s1", { ...REF, tracker: `github:${REPO}` });
    expect(tracker.github.comments[0]).toMatch(new RegExp(` in ${name}\\.$`));
    expect(tracker.github.comments[0]).not.toContain("secret");
  });

  it("keeps a newer session's claim when an old give-back ends", async () => {
    await markIssueStartedFromSeed(deps, "s1", REF);
    addSession("s2");
    const inner = tracker.fetchImpl as unknown as (url: string, init?: { method?: string }) => Promise<Response>;
    let intercepted = false;
    deps.trackerFetchImpl = (async (url: string, init?: { method?: string }) => {
      if (url.endsWith("/comments") && !intercepted) {
        intercepted = true;
        await markIssueStartedFromSeed(deps, "s2", REF);
      }
      return inner(url, init);
    }) as unknown as typeof fetch;
    await giveBackSessionIssue(deps, "s1");
    expect(sessions.getIssueClaim("s1")).toBeUndefined();
    expect(sessions.getIssueClaim("s2")).toBeDefined();
  });

  it("gives an issue back once when the request is repeated", async () => {
    await markIssueStartedFromSeed(deps, "s1", REF);
    await Promise.all([giveBackSessionIssue(deps, "s1"), giveBackSessionIssue(deps, "s1")]);
    expect(tracker.github.comments).toHaveLength(2);
  });

  it("undoes only its own assignment", async () => {
    await markIssueStartedFromSeed(deps, "s1", REF);
    tracker.github.assignees.push("ana");
    const card = history.load("s1").find((m) => m.issueWrite?.verb === "assignee")!.issueWrite!;
    await undoIssueWrite(store, card, tracker.fetchImpl, GH);
    expect(tracker.github.assignees).toEqual(["ana"]);
  });

  it.each(["github", "github:acme/planning"] as const)(
    "writes to the issue's own repository when the session runs in another one (%s)",
    async (trackerId) => {
      await markIssueStartedFromSeed(deps, "s1", {
        tracker: trackerId,
        identifier: "planning#42",
        title: "Elsewhere",
        url: "https://github.com/acme/planning/issues/42",
      });
      expect(tracker.github.urls.length).toBeGreaterThan(0);
      expect(tracker.github.urls.every((u) => u.includes("/repos/acme/planning/"))).toBe(true);
      tracker.github.urls = [];
      await giveBackSessionIssue(deps, "s1");
      expect(tracker.github.urls.every((u) => u.includes("/repos/acme/planning/"))).toBe(true);
    },
  );

  it("waits for a start that is still writing before it answers an archive", async () => {
    const starting = markIssueStartedFromSeed(deps, "s1", REF);
    expect(await listOpenIssueClaims(deps, "s1")).toHaveLength(1);
    await starting;
  });

  it("still offers an issue whose tracker cannot be read", async () => {
    await markIssueStartedFromSeed(deps, "s1", REF);
    deps.trackerFetchImpl = (() => Promise.reject(new Error("offline"))) as unknown as typeof fetch;
    expect(await listOpenIssueClaims(deps, "s1")).toHaveLength(1);
    await expect(giveBackSessionIssue(deps, "s1")).rejects.toMatchObject({ statusCode: 502 });
    expect(sessions.getIssueClaim("s1")).toBeDefined();
  });

  it("stops offering once a pull request of the session merged", async () => {
    await markIssueStartedFromSeed(deps, "s1", REF);
    await applyMergedPrIssueRefs(deps, { sessionId: "s1", prNumber: 1, prUrl: "u", prTitle: "t", body: null });
    expect(await listOpenIssueClaims(deps, "s1")).toEqual([]);
  });

  it("lists the claims of the child sessions that are archived with it", async () => {
    addSession("child", "s1");
    await markIssueStartedFromSeed(deps, "child", REF);
    expect((await listOpenIssueClaims(deps, "s1")).map((c) => c.sessionId)).toEqual(["child"]);
  });

  it("does not offer an issue that another session of the user still works on", async () => {
    addSession("s2");
    await markIssueStartedFromSeed(deps, "s1", REF);
    // The same issue, named through a declared tracker.
    const workspace = path.join(tmpDir, "ws2");
    fs.mkdirSync(workspace);
    fs.writeFileSync(
      path.join(workspace, "shipit.yaml"),
      `issues:\n  trackers:\n    - kind: github\n      repo: ${REPO}\n      name: hello\n`,
    );
    db.db.prepare("UPDATE sessions SET workspace_dir = ? WHERE id = 's2'").run(workspace);
    await markIssueStartedFromSeed(deps, "s2", { ...REF, tracker: `github:${REPO}` });
    expect(await listOpenIssueClaims(deps, "s1")).toEqual([]);
    sessions.archive("s1");
    expect((await listOpenIssueClaims(deps, "s2")).map((c) => c.sessionId)).toEqual(["s2"]);
  });

  it("offers an issue once when a parent and its child both have it", async () => {
    addSession("child", "s1");
    await markIssueStartedFromSeed(deps, "s1", REF);
    await markIssueStartedFromSeed(deps, "child", REF);
    expect(await listOpenIssueClaims(deps, "s1")).toHaveLength(1);
  });

  describe("on Linear, where a start moves the status", () => {
    const LINEAR_REF: IssueRef = {
      tracker: "linear:SHI",
      identifier: "team#SHI-12",
      title: "Linear issue",
      url: "https://linear.app/x/issue/SHI-12",
    };

    beforeEach(() => {
      store.setLinearToken("lin_test");
      const workspace = path.join(tmpDir, "ws");
      fs.mkdirSync(workspace);
      fs.writeFileSync(
        path.join(workspace, "shipit.yaml"),
        "issues:\n  trackers:\n    - kind: linear\n      team: SHI\n      name: team\n",
      );
      db.db.prepare("UPDATE sessions SET workspace_dir = ? WHERE id = 's1'").run(workspace);
    });

    it("restores the assignee and the status", async () => {
      await markIssueStartedFromSeed(deps, "s1", LINEAR_REF);
      expect(tracker.linear).toMatchObject({ assignee: { id: "u-me" }, state: "In Progress" });
      expect(verbs()).toEqual(["assignee", "status", "comment"]);

      const result = await giveBackSessionIssue(deps, "s1");
      expect(result.message).toContain("Todo");
      expect(tracker.linear).toMatchObject({ assignee: null, state: "Todo" });
      expect(tracker.linear.comments).toHaveLength(2);
    });

    it("leaves an issue done that was closed meanwhile, when nobody asked for the start (docs/350-issue-event-triggers req 48)", async () => {
      tracker.linear.state = "Done";
      await markIssueStartedFromSeed(deps, "s1", LINEAR_REF, { onlyUnstarted: true });
      expect(tracker.linear.state).toBe("Done");
      tracker.linear.state = "Todo";
      await markIssueStartedFromSeed(deps, "s1", LINEAR_REF, { onlyUnstarted: true });
      expect(tracker.linear.state).toBe("In Progress");
      tracker.linear.state = "Done";
      await markIssueStartedFromSeed(deps, "s1", LINEAR_REF);
      expect(tracker.linear.state).toBe("In Progress");
    });

    it("records the status it sets back, so that it starts no issue rule (docs/350-issue-event-triggers req 36)", async () => {
      const addAgentChanges = vi.fn((_key: string, _issueId: string, _changes: unknown) => {});
      deps.issueTriggers = { rules: { addAgentChanges, addAgentComment: vi.fn() } } as unknown as typeof deps.issueTriggers;
      await markIssueStartedFromSeed(deps, "s1", LINEAR_REF);
      await giveBackSessionIssue(deps, "s1");
      expect(addAgentChanges.mock.calls.map(([, issueId, changes]) => [issueId, changes])).toEqual([
        ["SHI-12", [{ kind: "status", status: "In Progress" }]],
        ["SHI-12", [{ kind: "status", status: "Todo" }]],
      ]);
    });

    it("does not replace somebody who takes the issue between the reads", async () => {
      tracker.linear.takenAfterReads = 1;
      await markIssueStartedFromSeed(deps, "s1", LINEAR_REF);
      expect(tracker.linear.assignee?.id).toBe("u-ana");
      expect(sessions.getIssueClaim("s1")).toBeUndefined();
    });

    it("does not bring back a claim that an Undo dropped during the start", async () => {
      const inner = tracker.fetchImpl as unknown as (url: string, init?: { body?: string }) => Promise<Response>;
      deps.trackerFetchImpl = (async (url: string, init?: { body?: string }) => {
        if (init?.body?.includes("stateId")) sessions.setIssueClaim("s1", null);
        return inner(url, init);
      }) as unknown as typeof fetch;
      await markIssueStartedFromSeed(deps, "s1", LINEAR_REF);
      expect(tracker.linear.state).toBe("In Progress");
      expect(sessions.getIssueClaim("s1")).toBeUndefined();
    });

    it("does not remove somebody who takes the issue while it is given back", async () => {
      await markIssueStartedFromSeed(deps, "s1", LINEAR_REF);
      tracker.linear.takenAfterReads = 1;
      await giveBackSessionIssue(deps, "s1");
      expect(tracker.linear).toMatchObject({ assignee: { id: "u-ana" }, state: "In Progress" });
    });

    it("restores the first status when a second session gives the issue back", async () => {
      await markIssueStartedFromSeed(deps, "s1", LINEAR_REF);
      addSession("s2");
      db.db.prepare("UPDATE sessions SET workspace_dir = ? WHERE id = 's2'").run(path.join(tmpDir, "ws"));
      await markIssueStartedFromSeed(deps, "s2", LINEAR_REF);
      await giveBackSessionIssue(deps, "s2");
      expect(tracker.linear).toMatchObject({ assignee: null, state: "Todo" });
    });

    it("keeps a status that somebody changed", async () => {
      await markIssueStartedFromSeed(deps, "s1", LINEAR_REF);
      const claim = sessions.getIssueClaim("s1")!;
      sessions.setIssueClaim("s1", { ...claim, status: { from: "Todo", to: "In Review" } });
      await giveBackSessionIssue(deps, "s1");
      expect(tracker.linear).toMatchObject({ assignee: null, state: "In Progress" });
    });
  });
});
