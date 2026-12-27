import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CredentialStore } from "./credential-store.js";
import { applyMergedPrIssueRefs, markIssueStartedFromSeed, type IssueLifecycleDeps } from "./issue-lifecycle.js";
import type { GitHubAuthManager } from "./github-auth.js";
import type { SessionManager } from "./sessions.js";
import type { ChatHistoryManager } from "./chat-history.js";
import type { SessionRunnerRegistry } from "./session-runner.js";
import type { PersistedMessage } from "./chat-history.js";
import type { IssueRef, WsServerMessage } from "../shared/types.js";

const REMOTE = "https://github.com/octocat/hello-world";

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function makeHarness(initialState: "open" | "closed" = "open", archived = false, declarations?: string) {
  const workspaceDir = declarations ? fs.mkdtempSync(path.join(os.tmpdir(), "lc-ws-")) : undefined;
  if (workspaceDir && declarations) {
    fs.writeFileSync(path.join(workspaceDir, "shipit.yaml"), declarations);
  }
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    const numMatch = /\/issues\/(\d+)/.exec(url);
    const n = numMatch ? Number(numMatch[1]) : 0;

    if (/\/issues\/\d+\/comments$/.test(url) && method === "POST") {
      return new Response(
        JSON.stringify({
          id: 1000 + n,
          body: body?.body ?? "",
          user: { login: "octocat" },
          created_at: "2026-06-11T00:00:00Z",
          html_url: `${REMOTE}/issues/${n}#comment`,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    const state = method === "PATCH" ? (body?.state ?? "open") : initialState;
    return new Response(
      JSON.stringify({
        id: n,
        number: n,
        title: `Issue ${n}`,
        html_url: `${REMOTE}/issues/${n}`,
        state,
        labels: [],
        body: "",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as unknown as typeof fetch;

  const appended: PersistedMessage[] = [];
  const emitted: WsServerMessage[] = [];
  const appliedEffects = new Map<string, Set<string>>();
  const deps: IssueLifecycleDeps = {
    credentialStore: new CredentialStore(fs.mkdtempSync(path.join(os.tmpdir(), "lc-"))),
    trackerFetchImpl: fetchImpl,
    githubAuthManager: { getToken: () => "ghp_test" } as unknown as GitHubAuthManager,
    sessionManager: {
      get: () => ({ remoteUrl: REMOTE, archived, userArchived: archived, workspaceDir }),
      hasAppliedMergeIssueEffect: (id: string, key: string) => appliedEffects.get(id)?.has(key) ?? false,
      markAppliedMergeIssueEffect: (id: string, key: string) => {
        const set = appliedEffects.get(id) ?? new Set<string>();
        set.add(key);
        appliedEffects.set(id, set);
      },
      setIssueClaim: () => {},
      listIssueClaims: () => [],
    } as unknown as SessionManager,
    chatHistoryManager: {
      append: (_sid: string, msg: PersistedMessage) => {
        appended.push(msg);
        return appended.length;
      },
    } as unknown as ChatHistoryManager,
    runnerRegistry: {
      get: () => ({ emitMessage: (m: WsServerMessage) => emitted.push(m) }),
    } as unknown as SessionRunnerRegistry,
    issueTriggers: undefined,
  };
  return { deps, calls, appended, emitted };
}

const mergedPr = (body: string | null) => ({
  sessionId: "s1",
  prNumber: 7,
  prUrl: `${REMOTE}/pull/7`,
  prTitle: "Implement the thing",
  body,
});

describe("applyMergedPrIssueRefs — completed on merge", () => {
  it("notes the comments ShipIt posts on a merge as not a person's (docs/350-issue-event-triggers req 7)", async () => {
    for (const archived of [false, true]) {
      const { deps } = makeHarness("open", archived);
      const noted: string[] = [];
      deps.issueTriggers = {
        rules: { addAgentComment: (key: string, id: string) => { noted.push(`${key} ${id}`); } },
      } as unknown as NonNullable<IssueLifecycleDeps["issueTriggers"]>;
      await applyMergedPrIssueRefs(deps, mergedPr("Closes octocat/hello-world#42\nRefs octocat/hello-world#43"));
      expect(noted).toEqual(["github:octocat/hello-world 1042", "github:octocat/hello-world 1043"]);
    }
  });

  it("closes the issue and posts a resolved-by comment for a Closes pointer", async () => {
    const { deps, calls, appended } = makeHarness("open");
    await applyMergedPrIssueRefs(deps, mergedPr("## Summary\nDone.\n\nCloses octocat/hello-world#42"));

    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.url).toContain("/issues/42");
    expect(patch?.body).toMatchObject({ state: "closed", state_reason: "completed" });

    const comment = calls.find((c) => c.method === "POST" && c.url.includes("/comments"));
    expect((comment?.body as { body: string }).body).toContain("PR #7");

    const cards = appended.filter((m) => m.issueWrite);
    expect(cards).toHaveLength(1);
    expect(cards[0].issueWrite).toMatchObject({ verb: "status", undoState: "available" });
  });

  it("completes both destinations when two declared trackers share an issue number", async () => {
    const { deps, calls, appended } = makeHarness(
      "open",
      false,
      `version: 1
issues:
  trackers:
    - kind: github
      repo: octocat/alpha
      name: alpha
    - kind: github
      repo: octocat/beta
      name: beta
`,
    );
    await applyMergedPrIssueRefs(deps, mergedPr("Closes alpha#42\nCloses beta#42"));

    const patched = calls.filter((c) => c.method === "PATCH").map((c) => c.url);
    expect(patched.some((u) => u.includes("octocat/alpha/issues/42"))).toBe(true);
    expect(patched.some((u) => u.includes("octocat/beta/issues/42"))).toBe(true);

    const cards = appended.filter((m) => m.issueWrite).map((m) => m.issueWrite!);
    expect(cards).toHaveLength(2);
    expect(new Set(cards.map((c) => c.cardId)).size).toBe(2);
    expect(new Set(cards.map((c) => c.trackerName))).toEqual(new Set(["alpha", "beta"]));
  });

  it("records an unresolvable reference in the transcript instead of dropping it silently", async () => {
    const { deps, calls, appended } = makeHarness("open");
    await applyMergedPrIssueRefs(deps, mergedPr("Closes planning#42"));

    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    const note = appended.find((m) => !m.issueWrite && m.text.includes("planning#42"));
    expect(note?.text).toContain("could not act on it");
  });

  it("records an unresolvable reference only once across re-fires", async () => {
    const { deps, appended } = makeHarness("open");
    await applyMergedPrIssueRefs(deps, mergedPr("Closes planning#42"));
    await applyMergedPrIssueRefs(deps, mergedPr("Closes planning#42"));
    expect(appended.filter((m) => m.text.includes("planning#42"))).toHaveLength(1);
  });

  it("posts a progress comment only (no status change) for a Refs pointer", async () => {
    const { deps, calls, appended } = makeHarness("open");
    await applyMergedPrIssueRefs(deps, mergedPr("Refs octocat/hello-world#42"));

    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    const comment = calls.find((c) => c.method === "POST" && c.url.includes("/comments"));
    expect((comment?.body as { body: string }).body).toContain("Referenced by");

    const cards = appended.filter((m) => m.issueWrite);
    expect(cards).toHaveLength(1);
    expect(cards[0].issueWrite).toMatchObject({ verb: "comment" });
  });

  it("is a no-op for a body with no pointer", async () => {
    const { deps, calls, appended } = makeHarness("open");
    await applyMergedPrIssueRefs(deps, mergedPr("## Summary\nA partial PR, more to come."));
    expect(calls).toHaveLength(0);
    expect(appended).toHaveLength(0);
  });

  it("closes every issue named by multiple Closes lines", async () => {
    const { deps, calls } = makeHarness("open");
    await applyMergedPrIssueRefs(
      deps,
      mergedPr("Closes octocat/hello-world#1\nCloses octocat/hello-world#2"),
    );
    const patched = calls.filter((c) => c.method === "PATCH").map((c) => c.url);
    expect(patched.some((u) => u.includes("/issues/1"))).toBe(true);
    expect(patched.some((u) => u.includes("/issues/2"))).toBe(true);
  });

  it("does NOT re-fire the status flip or resolved-by comment on a second call", async () => {
    const { deps, calls, appended } = makeHarness("open");
    const pr = mergedPr("Closes octocat/hello-world#42");

    await applyMergedPrIssueRefs(deps, pr);
    const callsAfterFirst = calls.length;
    const cardsAfterFirst = appended.filter((m) => m.issueWrite).length;
    expect(cardsAfterFirst).toBe(1);

    await applyMergedPrIssueRefs(deps, pr);
    expect(calls.length).toBe(callsAfterFirst);
    expect(appended.filter((m) => m.issueWrite)).toHaveLength(1);
  });

  it("does NOT re-fire the progress comment for a Refs pointer on a second call", async () => {
    const { deps, calls, appended } = makeHarness("open");
    const pr = mergedPr("Refs octocat/hello-world#42");

    await applyMergedPrIssueRefs(deps, pr);
    const callsAfterFirst = calls.length;

    await applyMergedPrIssueRefs(deps, pr);
    expect(calls.length).toBe(callsAfterFirst);
    expect(appended.filter((m) => m.issueWrite)).toHaveLength(1);
  });

  it("posts each provenance comment exactly once across many re-fires of one PR", async () => {
    const { deps, calls, appended } = makeHarness("open");
    const pr = mergedPr("## Summary\nDone.\n\nCloses octocat/hello-world#42\nRefs octocat/hello-world#43");

    for (let i = 0; i < 89; i++) await applyMergedPrIssueRefs(deps, pr);

    const commentBodies = calls
      .filter((c) => c.method === "POST" && c.url.includes("/comments"))
      .map((c) => (c.body as { body: string }).body);
    expect(commentBodies.filter((b) => b.startsWith("Agent: Resolved by ShipIt on merge of PR #7"))).toHaveLength(1);
    expect(commentBodies.filter((b) => b.startsWith("Agent: Referenced by merged PR #7"))).toHaveLength(1);
    expect(commentBodies).toHaveLength(2);

    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
    expect(appended.filter((m) => m.issueWrite)).toHaveLength(2);
  });

  it("mints a deterministic card id for the merge-completed card", async () => {
    const { deps, appended } = makeHarness("open");
    await applyMergedPrIssueRefs(deps, mergedPr("Closes octocat/hello-world#42"));
    const card = appended.find((m) => m.issueWrite)?.issueWrite;
    expect(card?.cardId).toBe("issue-write-s1-7-github-42-completed");
  });

  it("performs the tracker write but pushes NO card into an archived session", async () => {
    const { deps, calls, appended, emitted } = makeHarness("open", true);
    await applyMergedPrIssueRefs(deps, mergedPr("Closes octocat/hello-world#42"));

    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.url).toContain("/issues/42");
    expect(patch?.body).toMatchObject({ state: "closed" });

    expect(appended.filter((m) => m.issueWrite)).toHaveLength(0);
    expect(emitted).toHaveLength(0);
  });

  it("retries the status flip after a transient tracker failure", async () => {
    const { deps, calls, appended } = makeHarness("open");
    const pr = mergedPr("Closes octocat/hello-world#42");

    let failPatch = true;
    const original = deps.trackerFetchImpl!;
    deps.trackerFetchImpl = (async (url: string, init?: { method?: string; body?: string }) => {
      if (failPatch && (init?.method ?? "GET") === "PATCH") throw new Error("tracker down");
      return original(url, init as RequestInit);
    }) as unknown as typeof fetch;

    await expect(applyMergedPrIssueRefs(deps, pr)).resolves.toBeUndefined();
    expect(appended.filter((m) => m.issueWrite)).toHaveLength(0);
    expect(appended.at(-1)?.text).toBe("Could not apply a merge update to `octocat/hello-world#42`: GitHub request failed: tracker down");
    const patchesAfterFail = calls.filter((c) => c.method === "PATCH").length;

    failPatch = false;
    await applyMergedPrIssueRefs(deps, pr);
    expect(calls.filter((c) => c.method === "PATCH").length).toBeGreaterThan(patchesAfterFail);
    expect(appended.filter((m) => m.issueWrite)).toHaveLength(1);
  });
});

describe("markIssueStartedFromSeed — started at seed time", () => {
  const ref: IssueRef = {
    tracker: "github",
    identifier: "octocat/hello-world#42",
    title: "Issue 42",
    url: `${REMOTE}/issues/42`,
  };

  it("emits a provenance card when the status actually moves (reopen)", async () => {
    const { deps, calls, appended } = makeHarness("closed");
    deps.credentialStore.setDeclaredSetting("advanced.assignIssueOnStart", false);
    await markIssueStartedFromSeed(deps, "s1", ref);

    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.body).toMatchObject({ state: "open" });
    const cards = appended.filter((m) => m.issueWrite);
    expect(cards).toHaveLength(1);
    expect(cards[0].issueWrite).toMatchObject({ verb: "status" });
  });

  it("skips the card when the status didn't change (already-open GitHub issue)", async () => {
    const { deps, calls, appended } = makeHarness("open");
    deps.credentialStore.setDeclaredSetting("advanced.assignIssueOnStart", false);
    await markIssueStartedFromSeed(deps, "s1", ref);
    expect(calls.some((c) => c.method === "PATCH")).toBe(true);
    expect(appended.filter((m) => m.issueWrite)).toHaveLength(0);
  });

  it("never throws on an unresolvable pointer", async () => {
    const { deps, calls } = makeHarness("open");
    await expect(
      markIssueStartedFromSeed(deps, "s1", { tracker: "github", identifier: "not a pointer", title: "x" }),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});

describe("applyMergedPrIssueRefs — a plugin repository is not closable (docs/262 req 25)", () => {
  const DECLARES_PLUGIN =
    "plugins:\n  repos:\n    - repo: acme/dev-tools\n      name: tools\n      branch: main\n";

  it("refuses `Closes tools#12`, leaves the issue open, and says why", async () => {
    const { deps, calls, appended } = makeHarness("open", false, DECLARES_PLUGIN);
    await applyMergedPrIssueRefs(deps, mergedPr("Closes tools#12"));

    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0);
    expect(appended.filter((m) => m.issueWrite)).toHaveLength(0);
    const note = appended.find((m) => m.text.includes("tools#12"));
    expect(note?.text).toContain("plugin repository");
    expect(note?.text).toContain("Refs");
  });

  it("still posts a Refs progress comment on a plugin repository", async () => {
    const { deps, calls, appended } = makeHarness("open", false, DECLARES_PLUGIN);
    await applyMergedPrIssueRefs(deps, mergedPr("Refs tools#12"));

    const comment = calls.find((c) => c.method === "POST" && c.url.includes("/comments"));
    expect(comment?.url).toContain("/repos/acme/dev-tools/issues/12/comments");
    expect(appended.filter((m) => m.issueWrite)).toHaveLength(1);
  });

  it("refuses the plugin name on a repository declared both ways", async () => {
    const { deps, calls, appended } = makeHarness(
      "open",
      false,
      `issues:\n  trackers:\n    - kind: github\n      repo: acme/dev-tools\n      name: planning\n${DECLARES_PLUGIN}`,
    );
    await applyMergedPrIssueRefs(deps, mergedPr("Closes tools#12"));
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0);
    expect(appended.find((m) => m.text.includes("tools#12"))?.text).toContain("plugin repository");
  });

  it("still closes a repository the project also declares as a tracker", async () => {
    const { deps, calls } = makeHarness(
      "open",
      false,
      `issues:\n  trackers:\n    - kind: github\n      repo: acme/dev-tools\n      name: planning\n${DECLARES_PLUGIN}`,
    );
    await applyMergedPrIssueRefs(deps, mergedPr("Closes planning#12"));
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.url).toContain("/repos/acme/dev-tools/issues/12");
    expect(patch?.body).toMatchObject({ state: "closed" });
  });
});
