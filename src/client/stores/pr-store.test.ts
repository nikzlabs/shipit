import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { usePrStore, selectActiveAutoMerge } from "./pr-store.js";
import { useUiStore } from "./ui-store.js";
import type { PrCardState } from "./pr-store.js";
import type { PrReviewThread, PrStatusSummary } from "../../server/shared/types/github-types.js";

function makeCard(phase: PrCardState["phase"], overrides: Partial<PrCardState> = {}): PrCardState {
  return {
    cardId: "pr-card-s1",
    phase,
    pr: {
      number: 1,
      title: "Test PR",
      url: "https://github.com/test/repo/pull/1",
      baseBranch: "main",
      headBranch: "feature",
      insertions: 10,
      deletions: 5,
    },
    ...overrides,
  };
}

function makePrStatus(overrides: Partial<PrStatusSummary> = {}): PrStatusSummary {
  return {
    sessionId: "s1",
    prNumber: 1,
    prUrl: "https://github.com/test/repo/pull/1",
    prTitle: "Test PR",
    prBody: "",
    prCreatedAt: "2026-05-20T10:00:00Z",
    prAuthor: { login: "alice", avatarUrl: "https://avatars/alice.png" },
    prState: "open",
    baseBranch: "main",
    headBranch: "feature",
    insertions: 10,
    deletions: 5,
    files: [{ path: "src/index.ts", status: "M", insertions: 10, deletions: 5 }],
    checks: { state: "success", total: 1, passed: 1, failed: 0, pending: 0 },
    mergeable: "mergeable",
    reviewDecision: "none",
    autoMergeEnabled: false,
    ...overrides,
  };
}

const originalFetch = globalThis.fetch;

function mockFetchJson(body: unknown, status = 200) {
  const fetchMock = vi.fn().mockResolvedValue({ ok: status < 400, status, json: async () => body });
  globalThis.fetch = fetchMock as typeof fetch;
  return fetchMock;
}

describe("pr-store", () => {
  beforeEach(() => {
    usePrStore.getState().reset();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe("updateCard", () => {
    it("updates card normally for non-terminal phases", () => {
      usePrStore.getState().updateCard("s1", makeCard("ready"));
      expect(usePrStore.getState().cardBySession.s1?.phase).toBe("ready");

      usePrStore.getState().updateCard("s1", makeCard("open"));
      expect(usePrStore.getState().cardBySession.s1?.phase).toBe("open");
    });

    it("does not regress from merged to ready", () => {
      usePrStore.getState().updateCard("s1", makeCard("merged"));
      expect(usePrStore.getState().cardBySession.s1?.phase).toBe("merged");

      usePrStore.getState().updateCard("s1", makeCard("ready"));
      expect(usePrStore.getState().cardBySession.s1?.phase).toBe("merged");
    });

    it("does not regress from closed to ready", () => {
      usePrStore.getState().updateCard("s1", makeCard("closed"));
      usePrStore.getState().updateCard("s1", makeCard("ready"));
      expect(usePrStore.getState().cardBySession.s1?.phase).toBe("closed");
    });

    it("does not regress from merged to open", () => {
      usePrStore.getState().updateCard("s1", makeCard("merged"));
      usePrStore.getState().updateCard("s1", makeCard("open"));
      expect(usePrStore.getState().cardBySession.s1?.phase).toBe("merged");
    });

    it("lets a re-armed card carrying previousMergedPr replace a merged card", () => {
      usePrStore.getState().updateCard("s1", makeCard("merged"));
      usePrStore.getState().updateCard(
        "s1",
        makeCard("ready", {
          previousMergedPr: { number: 1, url: "u", title: "Old PR", baseBranch: "main" },
        }),
      );
      const card = usePrStore.getState().cardBySession.s1;
      expect(card?.phase).toBe("ready");
      expect(card?.previousMergedPr?.number).toBe(1);
    });

    it("lets a re-armed card replace a closed card too", () => {
      usePrStore.getState().updateCard("s1", makeCard("closed"));
      usePrStore.getState().updateCard(
        "s1",
        makeCard("creating", {
          previousMergedPr: { number: 9, url: "u", title: "Old PR", baseBranch: "release/x" },
        }),
      );
      expect(usePrStore.getState().cardBySession.s1?.phase).toBe("creating");
    });

    it("retires the stale poller status when a re-armed card lands", () => {
      usePrStore.setState({ statusBySession: { s1: makePrStatus({ prState: "merged" }) } });
      usePrStore.getState().updateCard("s1", makeCard("merged"));

      usePrStore.getState().updateCard(
        "s1",
        makeCard("ready", {
          previousMergedPr: { number: 1, url: "u", title: "Old PR", baseBranch: "main" },
        }),
      );

      expect(usePrStore.getState().statusBySession.s1).toBeUndefined();
      expect(usePrStore.getState().cardBySession.s1?.phase).toBe("ready");
    });

    it("leaves the poller status alone for an ordinary (non-re-armed) card", () => {
      usePrStore.setState({ statusBySession: { s1: makePrStatus() } });

      usePrStore.getState().updateCard("s1", makeCard("open"));

      expect(usePrStore.getState().statusBySession.s1?.prNumber).toBe(1);
    });

    it("keeps the poller status when a re-armed session reaches a terminal card", () => {
      usePrStore.setState({ statusBySession: { s1: makePrStatus({ prState: "merged", prNumber: 2 }) } });

      usePrStore.getState().updateCard(
        "s1",
        makeCard("merged", {
          previousMergedPr: { number: 1, url: "u", title: "Old PR", baseBranch: "main" },
        }),
      );

      expect(usePrStore.getState().statusBySession.s1?.prNumber).toBe(2);
    });
  });

  describe("setNotableFiles", () => {
    it("patches the strip slice without touching the card's phase/pr/checks", () => {
      usePrStore.getState().updateCard(
        "s1",
        makeCard("open", {
          checks: { state: "success", total: 1, passed: 1, failed: 0, pending: 0 },
        }),
      );

      usePrStore.getState().setNotableFiles("s1", [
        { path: "docs/a/plan.md", label: "A", kind: "doc", status: "M" },
        { path: "docs/b/plan.md", label: "B", kind: "doc", status: "A" },
      ]);

      const card = usePrStore.getState().cardBySession.s1;
      expect(card?.phase).toBe("open");
      expect(card?.pr?.number).toBe(1);
      expect(card?.checks?.state).toBe("success");
      expect(usePrStore.getState().notableFilesBySession.s1?.map((f) => f.path)).toEqual([
        "docs/a/plan.md",
        "docs/b/plan.md",
      ]);
    });

    it("clears the strip when the recomputed list is empty (authoritative)", () => {
      usePrStore.getState().setNotableFiles("s1", [
        { path: "docs/a/plan.md", label: "A", kind: "doc", status: "M" },
      ]);
      usePrStore.getState().setNotableFiles("s1", []);

      expect(usePrStore.getState().notableFilesBySession.s1).toBeUndefined();
    });

    it("stores the strip even before a card exists (race-proof viewer re-seed)", () => {
      usePrStore.getState().setNotableFiles("s1", [
        { path: "docs/a/plan.md", label: "A", kind: "doc", status: "M" },
      ]);
      expect(usePrStore.getState().cardBySession.s1).toBeUndefined();
      expect(usePrStore.getState().notableFilesBySession.s1?.map((f) => f.path)).toEqual([
        "docs/a/plan.md",
      ]);
    });

    it("survives the poller rebuilding the card on a pr_status tick", () => {

      usePrStore.getState().updateCard("s1", makeCard("open"));
      usePrStore.getState().setNotableFiles("s1", [
        { path: "docs/a/plan.md", label: "A", kind: "doc", status: "M" },
      ]);

      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prState: "open" })]);

      expect(usePrStore.getState().notableFilesBySession.s1?.map((f) => f.path)).toEqual([
        "docs/a/plan.md",
      ]);
    });

    it("drops the strip slice when the session's PR is removed", () => {
      usePrStore.getState().updateCard("s1", makeCard("open"));
      usePrStore.getState().setNotableFiles("s1", [
        { path: "docs/a/plan.md", label: "A", kind: "doc", status: "M" },
      ]);

      usePrStore.getState().applyPrStatusUpdates([], ["s1"]);

      expect(usePrStore.getState().notableFilesBySession.s1).toBeUndefined();
    });
  });

  describe("applyPrStatusUpdates", () => {
    it("overwrites card to merged even if it was open", () => {
      usePrStore.getState().updateCard("s1", makeCard("open"));
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prState: "merged" })]);
      expect(usePrStore.getState().cardBySession.s1?.phase).toBe("merged");
    });

    it("overwrites card to merged even if it was ready", () => {
      usePrStore.getState().updateCard("s1", makeCard("ready"));
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prState: "merged" })]);
      expect(usePrStore.getState().cardBySession.s1?.phase).toBe("merged");
    });

    it("clears status and card for sessions in `removals`", () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prState: "merged" })]);
      usePrStore.setState({ autoMergeBySession: { s1: { enabled: true, mergeMethod: "squash" } } });
      expect(usePrStore.getState().statusBySession.s1).toBeDefined();
      expect(usePrStore.getState().cardBySession.s1).toBeDefined();

      usePrStore.getState().applyPrStatusUpdates([], ["s1"]);

      expect(usePrStore.getState().statusBySession.s1).toBeUndefined();
      expect(usePrStore.getState().cardBySession.s1).toBeUndefined();
      expect(usePrStore.getState().autoMergeBySession.s1).toBeUndefined();
    });

    it("applies removals before updates so an unarchive followed by a fresh PR works", () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prNumber: 1 })]);

      usePrStore.getState().applyPrStatusUpdates(
        [makePrStatus({ prNumber: 2 })],
        ["s1"],
      );
      expect(usePrStore.getState().statusBySession.s1?.prNumber).toBe(2);
    });

    it("copies PR metadata and file rows onto the card", () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus()]);
      const pr = usePrStore.getState().cardBySession.s1?.pr;
      expect(pr?.createdAt).toBe("2026-05-20T10:00:00Z");
      expect(pr?.author?.login).toBe("alice");
      expect(pr?.files).toEqual([{ path: "src/index.ts", status: "M", insertions: 10, deletions: 5 }]);
    });

    it("copies auto-merge state into session state and the card", () => {
      const autoMerge = { enabled: true, mergeMethod: "squash" as const };
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ autoMerge })]);

      expect(usePrStore.getState().autoMergeBySession.s1).toMatchObject(autoMerge);
      expect(usePrStore.getState().cardBySession.s1?.autoMerge).toMatchObject(autoMerge);
    });

    it.each(["merged", "closed"] as const)("clears auto-merge arming when the PR goes %s", (prState) => {
      usePrStore.getState().applyPrStatusUpdates([
        makePrStatus({ autoMerge: { enabled: true, mergeMethod: "squash" } }),
      ]);
      expect(usePrStore.getState().autoMergeBySession.s1?.enabled).toBe(true);

      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prState })]);

      expect(usePrStore.getState().autoMergeBySession.s1).toBeUndefined();
      expect(usePrStore.getState().cardBySession.s1?.autoMerge).toBeUndefined();
    });

    describe("isSnapshot (authoritative reconnect snapshot)", () => {
      it("drops poller state for sessions absent from the snapshot", () => {

        usePrStore.getState().applyPrStatusUpdates([
          makePrStatus({ sessionId: "s1", prNumber: 1 }),
          makePrStatus({ sessionId: "s2", prNumber: 2 }),
        ]);
        expect(usePrStore.getState().statusBySession.s2).toBeDefined();
        expect(usePrStore.getState().cardBySession.s2).toBeDefined();

        usePrStore.getState().applyPrStatusUpdates(
          [makePrStatus({ sessionId: "s1", prNumber: 1 })],
          undefined,
          true,
        );

        expect(usePrStore.getState().statusBySession.s1).toBeDefined();
        expect(usePrStore.getState().statusBySession.s2).toBeUndefined();
        expect(usePrStore.getState().cardBySession.s2).toBeUndefined();
      });

      it("clears everything when the snapshot is empty", () => {
        usePrStore.getState().applyPrStatusUpdates([makePrStatus({ sessionId: "s1" })]);
        usePrStore.getState().applyPrStatusUpdates([], undefined, true);
        expect(usePrStore.getState().statusBySession.s1).toBeUndefined();
        expect(usePrStore.getState().cardBySession.s1).toBeUndefined();
      });

      it("preserves in-flight cards (creating/ready/error) the poller doesn't track yet", () => {

        usePrStore.getState().updateCard("s3", makeCard("creating"));

        usePrStore.getState().applyPrStatusUpdates(
          [makePrStatus({ sessionId: "s1" })],
          undefined,
          true,
        );
        // The in-flight s3 card must survive — its PR isn't poller-known yet.
        expect(usePrStore.getState().cardBySession.s3?.phase).toBe("creating");
      });

      it("drops only within its scope, so an open session outside the sidebar keeps its status", () => {
        usePrStore.getState().applyPrStatusUpdates([
          makePrStatus({ sessionId: "s1", prNumber: 1 }),
          makePrStatus({ sessionId: "s2", prNumber: 2 }),
          makePrStatus({ sessionId: "archived", prNumber: 3, prState: "merged" }),
        ]);

        usePrStore.getState().applyPrStatusUpdates(
          [makePrStatus({ sessionId: "s1", prNumber: 1 })],
          undefined,
          true,
          ["s1", "s2"],
        );

        expect(usePrStore.getState().statusBySession.s2).toBeUndefined();
        expect(usePrStore.getState().cardBySession.s2).toBeUndefined();
        expect(usePrStore.getState().statusBySession.archived?.prState).toBe("merged");
        expect(usePrStore.getState().cardBySession.archived?.phase).toBe("merged");
      });

      it("does not prune when isSnapshot is falsy (incremental merge)", () => {
        usePrStore.getState().applyPrStatusUpdates([
          makePrStatus({ sessionId: "s1" }),
          makePrStatus({ sessionId: "s2" }),
        ]);
        // An incremental update touching only s1 must not drop s2.
        usePrStore.getState().applyPrStatusUpdates([makePrStatus({ sessionId: "s1" })]);
        expect(usePrStore.getState().statusBySession.s2).toBeDefined();
      });
    });
  });

  describe("toggleAutoMerge", () => {
    it("stores auto-merge state even when no card exists yet", async () => {
      mockFetchJson({ enabled: true, mergeMethod: "squash" });

      await usePrStore.getState().toggleAutoMerge("s1", true);

      expect(usePrStore.getState().autoMergeBySession.s1).toMatchObject({
        enabled: true,
        mergeMethod: "squash",
      });
      expect(usePrStore.getState().cardBySession.s1).toBeUndefined();
    });

    it("flips the toggle optimistically before the request resolves", async () => {
      usePrStore.getState().updateCard("s1", makeCard("open", {
        autoMerge: { enabled: false, mergeMethod: "squash" },
      }));

      let resolveFetch: ((value: Response) => void) | undefined;
      const fetchPromise = new Promise<Response>((resolve) => { resolveFetch = resolve; });
      globalThis.fetch = vi.fn(() => fetchPromise) as typeof fetch;

      const togglePromise = usePrStore.getState().toggleAutoMerge("s1", true);

      expect(usePrStore.getState().autoMergeBySession.s1?.enabled).toBe(true);
      expect(usePrStore.getState().cardBySession.s1?.autoMerge?.enabled).toBe(true);

      resolveFetch!(new Response(
        JSON.stringify({ enabled: true, mergeMethod: "squash" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ));
      await togglePromise;

      expect(usePrStore.getState().autoMergeBySession.s1?.enabled).toBe(true);
      expect(usePrStore.getState().cardBySession.s1?.autoMerge?.enabled).toBe(true);
    });

    it("shows a GitHub cancellation warning while keeping auto-merge off", async () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({
        autoMerge: { enabled: true, managed: true, mergeMethod: "rebase" },
      })]);
      const warning = "ShipIt stopped auto-merge. GitHub may still merge PR #1.";
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ enabled: false, mergeMethod: "rebase", warning })));
      try {
        await usePrStore.getState().toggleAutoMerge("s1", false);

        expect(selectActiveAutoMerge(usePrStore.getState(), "s1")).toMatchObject({ enabled: false, mergeMethod: "rebase" });
        expect(usePrStore.getState().cardBySession.s1?.autoMerge?.enabled).toBe(false);
        expect(useUiStore.getState().toast?.message).toBe(warning);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("reverts the optimistic flip when the request fails", async () => {
      usePrStore.getState().updateCard("s1", makeCard("open", {
        autoMerge: { enabled: false, mergeMethod: "squash" },
      }));

      mockFetchJson({ error: "boom" }, 500);

      await usePrStore.getState().toggleAutoMerge("s1", true);

      expect(usePrStore.getState().autoMergeBySession.s1?.enabled).toBe(false);
      expect(usePrStore.getState().cardBySession.s1?.autoMerge?.enabled).toBe(false);
      expect(useUiStore.getState().toast?.message).toBe("boom");
    });
  });

  describe("postComment (docs/133 Phase 4)", () => {
    beforeEach(() => {
      usePrStore.getState().updateCard("s1", makeCard("open"));
    });

    it("returns an error and skips the request for an empty body", async () => {
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock as typeof fetch;
      const err = await usePrStore.getState().postComment("s1", "   ");
      expect(err).toBe("Comment cannot be empty");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("optimistically appends the comment and keeps it on success", async () => {
      mockFetchJson({ number: 1, commentUrl: "u" });

      const err = await usePrStore.getState().postComment("s1", "Looks good");
      expect(err).toBeNull();
      const comments = usePrStore.getState().cardBySession.s1?.issueComments ?? [];
      expect(comments).toHaveLength(1);
      expect(comments[0].body).toBe("Looks good");
    });

    it("reverts the optimistic append when the request fails", async () => {
      mockFetchJson({ error: "Not authenticated with GitHub" }, 401);

      const err = await usePrStore.getState().postComment("s1", "Looks good");
      expect(err).toBe("Not authenticated with GitHub");
      expect(usePrStore.getState().cardBySession.s1?.issueComments ?? []).toHaveLength(0);
    });
  });

  describe("a failed review thread action", () => {
    const thread = (id: string, isResolved: boolean): PrReviewThread => ({
      id, path: "a.ts", line: 1, isResolved, isOutdated: false, comments: [],
    });
    const threads = () => usePrStore.getState().cardBySession.s1?.reviewThreads;

    it.each([
      ["resolve", false, () => usePrStore.getState().resolveThread("s1", "T1")],
      ["reopen", true, () => usePrStore.getState().unresolveThread("s1", "T1")],
      ["reply", false, () => usePrStore.getState().replyToThread("s1", "T1", "Done")],
    ])("undoes only its own change (%s)", async (_name, wasResolved, act) => {
      usePrStore.getState().updateCard("s1", makeCard("open", { reviewThreads: [thread("T1", wasResolved), thread("T2", false)] }));
      let fail!: () => void;
      globalThis.fetch = vi.fn(() => new Promise((_resolve, reject) => { fail = () => { reject(new Error("network")); }; })) as typeof fetch;
      const failing = act();
      mockFetchJson({});
      await usePrStore.getState().resolveThread("s1", "T2");

      fail();
      expect(await failing).toBe("network");
      expect(threads()).toEqual([thread("T1", wasResolved), thread("T2", true)]);
    });
  });

  it("a failed title edit keeps a description saved meanwhile", async () => {
    usePrStore.getState().updateCard("s1", makeCard("open"));
    let fail!: () => void;
    globalThis.fetch = vi.fn(() => new Promise((_resolve, reject) => { fail = () => { reject(new Error("network")); }; })) as typeof fetch;
    const failing = usePrStore.getState().updatePr("s1", { title: "New title" });
    mockFetchJson({});
    await usePrStore.getState().updatePr("s1", { body: "New body" });

    fail();
    await failing;
    expect(usePrStore.getState().cardBySession.s1?.pr).toMatchObject({ title: "Test PR", body: "New body" });
  });

  describe("setDraft", () => {
    it("converts to draft via the draft route and updates the card at once", async () => {
      usePrStore.getState().updateCard("s1", makeCard("open"));
      const fetchMock = mockFetchJson({});

      const err = await usePrStore.getState().setDraft("s1", true);

      expect(err).toBeNull();
      expect(fetchMock).toHaveBeenCalledWith("/api/sessions/s1/pr/1/draft", expect.objectContaining({ method: "POST" }));
      expect(usePrStore.getState().cardBySession.s1?.pr?.isDraft).toBe(true);
    });

    it("marks ready via the ready route", async () => {
      const card = makeCard("open");
      usePrStore.getState().updateCard("s1", { ...card, pr: { ...card.pr!, isDraft: true } });
      const fetchMock = mockFetchJson({});

      const err = await usePrStore.getState().setDraft("s1", false);

      expect(err).toBeNull();
      expect(fetchMock).toHaveBeenCalledWith("/api/sessions/s1/pr/1/ready", expect.objectContaining({ method: "POST" }));
      expect(usePrStore.getState().cardBySession.s1?.pr?.isDraft).toBe(false);
    });

    it("reverts the draft flag and returns the error when the request fails", async () => {
      usePrStore.getState().updateCard("s1", makeCard("open"));
      mockFetchJson({ error: "Draft pull requests are not supported in this repository." }, 500);

      const err = await usePrStore.getState().setDraft("s1", true);

      expect(err).toBe("Draft pull requests are not supported in this repository.");
      expect(usePrStore.getState().cardBySession.s1?.pr?.isDraft).toBeUndefined();
    });

    it("keeps the requested state when a stale poll lands during the request", async () => {
      usePrStore.getState().updateCard("s1", makeCard("open"));
      let finish!: (r: unknown) => void;
      globalThis.fetch = vi.fn().mockReturnValue(new Promise((r) => { finish = r; })) as typeof fetch;

      const pending = usePrStore.getState().setDraft("s1", true);
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ isDraft: false })]);
      expect(usePrStore.getState().cardBySession.s1?.pr?.isDraft).toBe(true);

      finish({ ok: true, status: 200, json: async () => ({}) });
      expect(await pending).toBeNull();
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ isDraft: false })]);
      expect(usePrStore.getState().cardBySession.s1?.pr?.isDraft).toBe(false);
    });

    it("does not let an older failed request undo a newer one", async () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ isDraft: false })]);
      const finishers: ((r: unknown) => void)[] = [];
      globalThis.fetch = vi.fn().mockImplementation(() => new Promise((r) => { finishers.push(r); })) as typeof fetch;

      const first = usePrStore.getState().setDraft("s1", true);
      const second = usePrStore.getState().setDraft("s1", false);
      finishers[0]!({ ok: false, status: 500, json: async () => ({ error: "nope" }) });
      await first;
      finishers[1]!({ ok: true, status: 200, json: async () => ({}) });
      await second;

      expect(usePrStore.getState().cardBySession.s1?.pr?.isDraft).toBe(false);
    });

    it("reverts to the latest polled state when the request fails", async () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ isDraft: false })]);
      let finish!: (r: unknown) => void;
      globalThis.fetch = vi.fn().mockReturnValue(new Promise((r) => { finish = r; })) as typeof fetch;

      const pending = usePrStore.getState().setDraft("s1", false);
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ isDraft: true })]);
      finish({ ok: false, status: 500, json: async () => ({ error: "nope" }) });

      expect(await pending).toBe("nope");
      expect(usePrStore.getState().cardBySession.s1?.pr?.isDraft).toBe(true);
    });

    it("carries the draft flag from a status update onto the card", () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ isDraft: true })]);
      expect(usePrStore.getState().cardBySession.s1?.pr?.isDraft).toBe(true);
    });
  });

  describe("closePr", () => {
    it("posts to the close route with the card's PR number and flips the card to closed", async () => {
      usePrStore.getState().updateCard("s1", makeCard("open"));
      const fetchMock = mockFetchJson({ number: 1, url: "https://github.com/test/repo/pull/1" });

      const err = await usePrStore.getState().closePr("s1");

      expect(err).toBeNull();
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sessions/s1/pr/1/close",
        expect.objectContaining({ method: "POST" }),
      );
      expect(usePrStore.getState().cardBySession.s1?.phase).toBe("closed");
    });

    it("falls back to the poller PR number when no card exists yet", async () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prNumber: 42 })]);

      usePrStore.setState({ cardBySession: {} });
      const fetchMock = mockFetchJson({ number: 42, url: "u" });

      const err = await usePrStore.getState().closePr("s1");

      expect(err).toBeNull();
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sessions/s1/pr/42/close",
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("returns an error and leaves the phase unchanged when the request fails", async () => {
      usePrStore.getState().updateCard("s1", makeCard("open"));
      mockFetchJson({ error: "GitHub said no" }, 500);

      const err = await usePrStore.getState().closePr("s1");

      expect(err).toBe("GitHub said no");
      expect(usePrStore.getState().cardBySession.s1?.phase).toBe("open");
    });

    it("returns an error without fetching when there is no PR number to close", async () => {
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock as typeof fetch;

      const err = await usePrStore.getState().closePr("s1");

      expect(err).toBe("No open pull request to close");
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("selectActiveAutoMerge", () => {
    const armed = { enabled: true, mergeMethod: "squash" as const };

    it("returns the arming for an open PR", () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ autoMerge: armed })]);
      expect(selectActiveAutoMerge(usePrStore.getState(), "s1")).toMatchObject(armed);
    });

    it("stamps an arming that arrives on an open PR with that PR's number", () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prNumber: 7, autoMerge: armed })]);
      expect(usePrStore.getState().autoMergeBySession.s1?.armedForPrNumber).toBe(7);
    });

    it("returns a pre-PR arming when no card exists yet", () => {
      usePrStore.setState({ autoMergeBySession: { s1: armed } });
      expect(selectActiveAutoMerge(usePrStore.getState(), "s1")).toEqual(armed);
    });

    it.each(["merged", "closed"] as const)(
      "hides an arming the store still holds once the card phase is %s",
      (phase) => {
        usePrStore.getState().updateCard("s1", makeCard(phase));
        usePrStore.setState({
          autoMergeBySession: { s1: { ...armed, armedForPrNumber: 1 } },
        });

        expect(selectActiveAutoMerge(usePrStore.getState(), "s1")).toBeUndefined();
      },
    );

    it.each(["merged", "closed"] as const)(
      "hides an arming once the poller reports the PR %s, even with a stale open card",
      (prState) => {
        usePrStore.getState().updateCard(
          "s1",
          makeCard("open", { autoMerge: { ...armed, armedForPrNumber: 1 } }),
        );
        usePrStore.setState({ statusBySession: { s1: makePrStatus({ prState }) } });

        expect(selectActiveAutoMerge(usePrStore.getState(), "s1")).toBeUndefined();
      },
    );

    it("hides a merged PR's arming carried onto a re-armed ready card", () => {
      usePrStore.getState().applyPrStatusUpdates([
        makePrStatus({ prNumber: 41, autoMerge: armed }),
      ]);
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prNumber: 41, prState: "merged" })]);

      usePrStore.setState({ autoMergeBySession: { s1: { ...armed, armedForPrNumber: 41 } } });

      usePrStore.setState({ statusBySession: {} });
      usePrStore.getState().updateCard("s1", {
        cardId: "pr-card-s1",
        phase: "ready",
        previousMergedPr: { number: 41, url: "u", title: "t", baseBranch: "main" },
      });

      expect(selectActiveAutoMerge(usePrStore.getState(), "s1")).toBeUndefined();
    });

    it("shows the pre-arm that a merged summary carries, and hands it to the next PR", () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prState: "merged", autoMerge: armed })]);
      expect(selectActiveAutoMerge(usePrStore.getState(), "s1")).toMatchObject(armed);
      expect(usePrStore.getState().autoMergeBySession.s1?.armedForPrNumber).toBeUndefined();

      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prState: "merged" })]);
      expect(selectActiveAutoMerge(usePrStore.getState(), "s1")).toBeUndefined();
    });

    it("keeps a fresh pre-arm made from a merged card", () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prState: "merged" })]);
      usePrStore.setState({ autoMergeBySession: { s1: armed } });

      expect(selectActiveAutoMerge(usePrStore.getState(), "s1")).toEqual(armed);
    });
  });

  describe("toggleAutoMerge write-back races", () => {
    it("keeps the Off received from ShipIt when the HTTP response is lost", async () => {
      const autoMerge = { enabled: true, managed: true, mergeMethod: "squash" as const };
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ autoMerge })]);
      vi.stubGlobal("fetch", vi.fn(async () => {
        usePrStore.getState().applyPrStatusUpdates([makePrStatus({
          autoMerge: { ...autoMerge, enabled: false, managed: false },
        })]);
        throw new Error("Connection closed");
      }));
      try {
        await usePrStore.getState().toggleAutoMerge("s1", false);

        expect(selectActiveAutoMerge(usePrStore.getState(), "s1")?.enabled).toBe(false);
        expect(usePrStore.getState().cardBySession.s1?.autoMerge?.enabled).toBe(false);
        expect(useUiStore.getState().toast?.message).toContain("GitHub");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("drops the arming when the PR went terminal during the round-trip", async () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus()]);
      globalThis.fetch = vi.fn().mockImplementation(async () => {

        usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prState: "merged" })]);
        return { ok: true, status: 200, json: async () => ({ enabled: true, mergeMethod: "squash" }) };
      }) as typeof fetch;

      await usePrStore.getState().toggleAutoMerge("s1", true);

      expect(usePrStore.getState().autoMergeBySession.s1).toBeUndefined();
      expect(usePrStore.getState().cardBySession.s1?.autoMerge).toBeUndefined();
      expect(selectActiveAutoMerge(usePrStore.getState(), "s1")).toBeUndefined();
    });

    it("stamps the arming with the live PR on the normal path", async () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prNumber: 7 })]);
      mockFetchJson({ enabled: true, mergeMethod: "squash" });

      await usePrStore.getState().toggleAutoMerge("s1", true);

      expect(usePrStore.getState().autoMergeBySession.s1).toMatchObject({
        enabled: true,
        armedForPrNumber: 7,
      });
      const [, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(JSON.parse(init!.body as string)).toEqual({ enabled: true, prNumber: 7 });
    });

    it("leaves a merged-card pre-arm unstamped so it survives for the next PR", async () => {
      usePrStore.getState().applyPrStatusUpdates([makePrStatus({ prState: "merged" })]);
      mockFetchJson({ enabled: true, mergeMethod: "squash" });

      await usePrStore.getState().toggleAutoMerge("s1", true);

      expect(selectActiveAutoMerge(usePrStore.getState(), "s1")).toMatchObject({ enabled: true });
      expect(usePrStore.getState().autoMergeBySession.s1?.armedForPrNumber).toBeUndefined();
    });
  });

  describe("searchRepos", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    function urlOf(input: RequestInfo | URL): string {
      if (typeof input === "string") return input;
      return input instanceof URL ? input.href : input.url;
    }

    function deferredRepoResponse(fullNames: string[]) {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const respond = async () => {
        await gate;
        return {
          json: async () => ({ repos: fullNames.map((fullName) => ({ fullName, description: null, private: false, cloneUrl: `https://github.com/${fullName}.git` })) }),
        } as unknown as Response;
      };
      return { respond, release: () => release() };
    }

    it("ignores a stale response that settles after a newer one", async () => {
      const slowQuery = deferredRepoResponse(["other/test-repo"]);
      const clearedQuery = deferredRepoResponse(["me/recent"]);
      vi.spyOn(globalThis, "fetch").mockImplementation((input) =>
        urlOf(input).includes("q=test") ? slowQuery.respond() : clearedQuery.respond(),
      );

      const searching = usePrStore.getState().searchRepos("test");
      const clearing = usePrStore.getState().searchRepos("");

      // The cleared query answers first; the abandoned one lands afterwards.
      clearedQuery.release();
      await clearing;
      expect(usePrStore.getState().importSearchResults.map((r) => r.fullName)).toEqual(["me/recent"]);

      slowQuery.release();
      await searching;
      expect(usePrStore.getState().importSearchResults.map((r) => r.fullName)).toEqual(["me/recent"]);
    });

    it("applies the latest response", async () => {
      const first = deferredRepoResponse(["me/recent"]);
      const second = deferredRepoResponse(["other/test-repo"]);
      vi.spyOn(globalThis, "fetch").mockImplementation((input) =>
        urlOf(input).includes("q=test") ? second.respond() : first.respond(),
      );

      const clearing = usePrStore.getState().searchRepos("");
      const searching = usePrStore.getState().searchRepos("test");

      first.release();
      await clearing;
      second.release();
      await searching;

      expect(usePrStore.getState().importSearchResults.map((r) => r.fullName)).toEqual(["other/test-repo"]);
    });
  });
});
