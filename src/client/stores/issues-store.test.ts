import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useIssuesStore, issueLookupId } from "./issues-store.js";
import { useSessionStore } from "./session-store.js";
import type { TrackerInfo, TrackerIssue } from "../../server/shared/types.js";

function makeIssue(over: Partial<TrackerIssue> = {}): TrackerIssue {
  return {
    id: "node-1",
    identifier: "SHI-1",
    title: "Hydrated title",
    url: "https://linear.app/x/issue/SHI-1",
    description: "Full body",
    priority: { level: "urgent", sortOrder: 0, label: "Urgent" },
    status: { name: "In Progress", type: "started" },
    ...over,
  };
}

const originalFetch = globalThis.fetch;

describe("issueLookupId", () => {
  it("returns the bare number for a GitHub identifier", () => {
    expect(issueLookupId("octocat/hello#42")).toBe("42");
  });
  it("passes a Linear identifier through unchanged", () => {
    expect(issueLookupId("SHI-28")).toBe("SHI-28");
  });
});

describe("issues-store sort + collapse (docs/206)", () => {
  afterEach(() => {
    localStorage.clear();
    useIssuesStore.setState({ sortPrefs: { primary: "priority", primaryDir: 1, secondary: "status", secondaryDir: 1, group: "none" }, collapseById: {} });
  });

  it("setSortPrefs updates state and persists to localStorage", () => {
    useIssuesStore.getState().setSortPrefs({ primary: "title", primaryDir: -1, secondary: "none", secondaryDir: 1, group: "status" });
    expect(useIssuesStore.getState().sortPrefs.primary).toBe("title");
    expect(JSON.parse(localStorage.getItem("shipit-issue-sort") ?? "{}")).toMatchObject({ primary: "title", group: "status" });
  });

  it("setCollapsed records an explicit override and persists it", () => {
    useIssuesStore.getState().setCollapsed("node-7", true);
    expect(useIssuesStore.getState().collapseById["node-7"]).toBe(true);
    expect(JSON.parse(localStorage.getItem("shipit-issue-collapsed") ?? "{}")).toMatchObject({ "node-7": true });

    useIssuesStore.getState().setCollapsed("node-7", false);
    expect(useIssuesStore.getState().collapseById["node-7"]).toBe(false);
    expect(JSON.parse(localStorage.getItem("shipit-issue-collapsed") ?? "{}")).toMatchObject({ "node-7": false });
  });
});

describe("issues-store detail view (docs/189)", () => {
  beforeEach(() => {
    useIssuesStore.getState().reset();
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("openIssue seeds the view, aligns the tracker, and hydrates from fetch", async () => {
    const hydrated = makeIssue({ title: "Hydrated title", description: "Full body" });
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ tracker: { id: "linear", label: "Linear", configured: true }, issue: hydrated }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as typeof fetch;

    const seed = makeIssue({ title: "Seed title", description: undefined });
    await useIssuesStore.getState().openIssue({
      tracker: "linear",
      id: seed.id,
      identifier: seed.identifier,
      title: seed.title,
      url: seed.url,
      seed,
    });

    const s = useIssuesStore.getState();
    expect(s.activeTracker).toBe("linear");
    expect(s.selected).toMatchObject({ tracker: "linear", id: "node-1", identifier: "SHI-1" });
    expect(s.detail?.title).toBe("Hydrated title");
    expect(s.detail?.description).toBe("Full body");
    expect(s.detailLoading).toBe(false);
    expect(s.detailError).toBeNull();

    const url = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(url).toContain("/api/issue?tracker=linear&id=node-1");
  });

  it("derives the lookup id from a card identifier when no native id is given", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ tracker: {}, issue: makeIssue() }), { status: 200 }),
    ) as typeof fetch;

    await useIssuesStore.getState().openIssue({ tracker: "github", identifier: "octocat/hello#42" });
    const url = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(url).toContain("tracker=github&id=42");
  });

  it("records a detailError when the fetch fails", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: "Issue not found: SHI-9" }), { status: 404 }),
    ) as typeof fetch;

    await useIssuesStore.getState().openIssue({ tracker: "linear", identifier: "SHI-9" });
    const s = useIssuesStore.getState();
    expect(s.detailError).toBe("Issue not found: SHI-9");
    expect(s.detailLoading).toBe(false);
  });

  it("closeIssue clears the selection and detail", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ tracker: {}, issue: makeIssue() }), { status: 200 }),
    ) as typeof fetch;
    await useIssuesStore.getState().openIssue({ tracker: "linear", identifier: "SHI-1", seed: makeIssue() });
    expect(useIssuesStore.getState().selected).not.toBeNull();

    useIssuesStore.getState().closeIssue();
    const s = useIssuesStore.getState();
    expect(s.selected).toBeNull();
    expect(s.detail).toBeNull();
    expect(s.detailError).toBeNull();
  });
});

describe("issues-store comments (docs/189 follow-up)", () => {
  const COMMENT = { id: "c1", body: "First", author: { name: "Nik" }, createdAt: "2026-06-01T00:00:00Z" };

  function routeFetch(overrides: { comments?: unknown; postStatus?: number; postBody?: unknown } = {}) {
    return vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = url as string;
      if (init?.method === "POST" && u === "/api/issue/comments") {
        return new Response(JSON.stringify(overrides.postBody ?? { comment: { id: "c2", body: "Posted", author: { name: "Nik" } } }), {
          status: overrides.postStatus ?? 200,
        });
      }
      if (u.startsWith("/api/issue/comments")) {
        return new Response(JSON.stringify({ comments: overrides.comments ?? [COMMENT] }), { status: 200 });
      }
      return new Response(JSON.stringify({ tracker: {}, issue: makeIssue() }), { status: 200 });
    }) as typeof fetch;
  }

  beforeEach(() => useIssuesStore.getState().reset());
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe("docs that point to the open issue (docs/347)", () => {
    const doc = (session: string) => ({ path: `docs/${session}.md`, title: session, issues: ["SHI-1"] });

    function serveDocsPerSession(): void {
      globalThis.fetch = vi.fn(async (input: string) => {
        const url = new URL(input, "http://localhost");
        const session = url.searchParams.get("sessionId") ?? "none";
        const body = url.pathname === "/api/trackers"
          ? { trackers: [{ id: "linear", kind: "linear", label: "Linear", configured: true }] }
          : { issue: makeIssue(), docs: [doc(session)], comments: [] };
        return new Response(JSON.stringify(body), { status: 200 });
      }) as unknown as typeof fetch;
    }

    afterEach(() => useSessionStore.setState({ sessionId: undefined }));

    it("follow the active session, and are not kept from the previous one", async () => {
      serveDocsPerSession();
      useSessionStore.setState({ sessionId: "sess-a" });
      await useIssuesStore.getState().openIssue({ tracker: "linear", identifier: "SHI-1" });
      expect(useIssuesStore.getState().docs).toEqual([doc("sess-a")]);

      useSessionStore.setState({ sessionId: "sess-b" });
      const reload = useIssuesStore.getState().reloadForSession();
      expect(useIssuesStore.getState().docs).toBeNull();
      await reload;
      expect(useIssuesStore.getState().docs).toEqual([doc("sess-b")]);
    });

    it("ignore an answer that was asked for another session", async () => {
      serveDocsPerSession();
      useSessionStore.setState({ sessionId: "sess-a" });
      const opening = useIssuesStore.getState().openIssue({ tracker: "linear", identifier: "SHI-1" });
      useSessionStore.setState({ sessionId: "sess-b" });
      await opening;
      expect(useIssuesStore.getState().docs).toBeNull();
      expect(useIssuesStore.getState().detail).not.toBeNull();
    });

    it("keep the newest answer when an older request ends last", async () => {
      const answers: ((title: string) => void)[] = [];
      globalThis.fetch = vi.fn((input: string) => {
        if (input.startsWith("/api/issue/comments")) {
          return Promise.resolve(new Response(JSON.stringify({ comments: [] }), { status: 200 }));
        }
        return new Promise<Response>((resolve) => {
          answers.push((title) => resolve(new Response(JSON.stringify({ issue: makeIssue({ title }), docs: [doc(title)] }), { status: 200 })));
        });
      }) as unknown as typeof fetch;
      const first = useIssuesStore.getState().openIssue({ tracker: "github", id: "1", identifier: "owner/first#1" });
      const second = useIssuesStore.getState().openIssue({ tracker: "github", id: "1", identifier: "owner/second#1" });
      answers[1]("second");
      await second;
      answers[0]("first");
      await first;
      expect(useIssuesStore.getState().detail?.title).toBe("second");
      expect(useIssuesStore.getState().docs).toEqual([doc("second")]);
    });

    it("a status change is not undone by a read that started before it", async () => {
      const reads: (() => void)[] = [];
      let status = "Open";
      globalThis.fetch = vi.fn((input: string) => {
        const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
        if (input.startsWith("/api/issue/comments")) return Promise.resolve(reply({ comments: [] }));
        if (input === "/api/issue/status") {
          status = "Closed";
          return Promise.resolve(reply({ issue: makeIssue({ status: { name: status } }) }));
        }
        const body = { issue: makeIssue({ status: { name: status } }), docs: [doc("a")] };
        return new Promise<Response>((resolve) => reads.push(() => resolve(reply(body))));
      }) as unknown as typeof fetch;
      const opening = useIssuesStore.getState().openIssue({ tracker: "linear", identifier: "SHI-1", seed: makeIssue() });
      await useIssuesStore.getState().setIssueStatus("linear", makeIssue(), "completed");
      expect(reads).toHaveLength(2);
      reads[1]();
      reads[0]();
      await opening;
      await vi.waitFor(() => expect(useIssuesStore.getState().docs).toEqual([doc("a")]));
      expect(useIssuesStore.getState().detail?.status?.name).toBe("Closed");
    });

    it("are empty when the server could not read them", async () => {
      globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ issue: makeIssue() }), { status: 200 })) as typeof fetch;
      await useIssuesStore.getState().openIssue({ tracker: "linear", identifier: "SHI-1" });
      expect(useIssuesStore.getState().docs).toBeNull();
    });
  });

  it("openIssue fetches the comment thread alongside the detail", async () => {
    globalThis.fetch = routeFetch();
    await useIssuesStore.getState().openIssue({ tracker: "linear", identifier: "SHI-1", seed: makeIssue() });
    const s = useIssuesStore.getState();
    expect(s.comments).toEqual([COMMENT]);
    expect(s.commentsLoading).toBe(false);
    expect(s.commentsError).toBeNull();
  });

  it("postComment appends the created comment to the open thread", async () => {
    globalThis.fetch = routeFetch({ comments: [] });
    await useIssuesStore.getState().openIssue({ tracker: "linear", identifier: "SHI-1", seed: makeIssue() });
    const err = await useIssuesStore.getState().postComment("Posted");
    expect(err).toBeNull();
    expect(useIssuesStore.getState().comments).toEqual([{ id: "c2", body: "Posted", author: { name: "Nik" } }]);
  });

  it("postComment returns an error message and leaves the thread untouched on failure", async () => {
    globalThis.fetch = routeFetch({ comments: [COMMENT], postStatus: 502, postBody: { error: "Linear rejected the comment" } });
    await useIssuesStore.getState().openIssue({ tracker: "linear", identifier: "SHI-1", seed: makeIssue() });
    const err = await useIssuesStore.getState().postComment("nope");
    expect(err).toBe("Linear rejected the comment");
    expect(useIssuesStore.getState().comments).toEqual([COMMENT]);
  });

  it("postComment refuses an empty body without hitting the network", async () => {
    globalThis.fetch = routeFetch();
    await useIssuesStore.getState().openIssue({ tracker: "linear", identifier: "SHI-1", seed: makeIssue() });
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockClear();
    const err = await useIssuesStore.getState().postComment("   ");
    expect(err).toBe("A comment can't be empty");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("closeIssue clears the comment thread", async () => {
    globalThis.fetch = routeFetch();
    await useIssuesStore.getState().openIssue({ tracker: "linear", identifier: "SHI-1", seed: makeIssue() });
    useIssuesStore.getState().closeIssue();
    expect(useIssuesStore.getState().comments).toBeNull();
  });

  it("openIssue carries an anchorCommentId onto the selection (planning#105)", async () => {
    globalThis.fetch = routeFetch();
    await useIssuesStore.getState().openIssue({
      tracker: "linear",
      identifier: "SHI-1",
      seed: makeIssue(),
      anchorCommentId: "c-2",
    });
    expect(useIssuesStore.getState().selected?.anchorCommentId).toBe("c-2");
  });

  it("clearAnchorComment drops the anchor while keeping the rest of the selection", async () => {
    globalThis.fetch = routeFetch();
    await useIssuesStore.getState().openIssue({
      tracker: "linear",
      identifier: "SHI-1",
      seed: makeIssue(),
      anchorCommentId: "c-2",
    });
    useIssuesStore.getState().clearAnchorComment();
    const sel = useIssuesStore.getState().selected;
    expect(sel?.anchorCommentId).toBeUndefined();
    expect(sel?.identifier).toBe("SHI-1");
  });
});

describe("issues-store status/priority writes (docs/191)", () => {
  const originalFetchLocal = globalThis.fetch;
  beforeEach(() => useIssuesStore.getState().reset());
  afterEach(() => {
    globalThis.fetch = originalFetchLocal;
    vi.restoreAllMocks();
  });

  it("fetchIssues caches the tracker's availableStatuses", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          tracker: { id: "linear", label: "Linear", configured: true },
          issues: [makeIssue()],
          availableStatuses: [
            { name: "Todo", type: "unstarted" },
            { name: "Done", type: "completed" },
          ],
        }),
        { status: 200 },
      ),
    ) as typeof fetch;
    await useIssuesStore.getState().fetchIssues("linear");
    expect(useIssuesStore.getState().statusesByTracker.linear).toEqual([
      { name: "Todo", type: "unstarted" },
      { name: "Done", type: "completed" },
    ]);
  });

  it("fetchIssues records whether the tracker's list was incomplete, per tracker", async () => {
    const respond = (incomplete: boolean) =>
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            tracker: { id: "linear", label: "Linear", configured: true },
            issues: [makeIssue()],
            ...(incomplete ? { incomplete: true } : {}),
          }),
          { status: 200 },
        ),
      ) as typeof fetch;
    globalThis.fetch = respond(true);
    await useIssuesStore.getState().fetchIssues("linear");
    expect(useIssuesStore.getState().incompleteByTracker.linear).toBe(true);

    globalThis.fetch = respond(false);
    await useIssuesStore.getState().fetchIssues("linear");
    expect(useIssuesStore.getState().incompleteByTracker.linear).toBe(false);
  });

  it("fetchLabels caches the tracker's available label set (planning#94 foundation)", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          labels: [
            { name: "bug", color: "#d73a4a" },
            { name: "design" },
          ],
        }),
        { status: 200 },
      ),
    ) as typeof fetch;
    await useIssuesStore.getState().fetchLabels("linear");
    const url = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(url).toContain("/api/issue/labels?tracker=linear");
    expect(useIssuesStore.getState().labelsByTracker.linear).toEqual([
      { name: "bug", color: "#d73a4a" },
      { name: "design" },
    ]);
  });

  it("setIssueStatus patches the list row + open detail and posts the native id", async () => {
    const issue = makeIssue({ id: "node-1", status: { name: "In Progress", type: "started" } });
    const updated = makeIssue({ id: "node-1", status: { name: "Done", type: "completed" } });
    useIssuesStore.setState({
      issuesByTracker: { linear: [issue] },
      detail: issue,
      selected: { tracker: "linear", id: "node-1", identifier: "SHI-1" },
    });
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ issue: updated }), { status: 200 }),
    ) as typeof fetch;

    const err = await useIssuesStore.getState().setIssueStatus("linear", issue, "Done");
    expect(err).toBeNull();
    const s = useIssuesStore.getState();
    expect(s.issuesByTracker.linear[0].status?.name).toBe("Done");
    expect(s.detail?.status?.name).toBe("Done");

    const [url, init] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("/api/issue/status");
    expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({
      tracker: "linear",
      id: "node-1",
      status: "Done",
    });
  });

  it("setIssuePriority patches priority in place and posts the level", async () => {
    const issue = makeIssue({ id: "node-1", priority: { level: "low", sortOrder: 3, label: "Low" } });
    const updated = makeIssue({ id: "node-1", priority: { level: "high", sortOrder: 1, label: "High" } });
    useIssuesStore.setState({ issuesByTracker: { linear: [issue] } });
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ issue: updated }), { status: 200 }),
    ) as typeof fetch;

    const err = await useIssuesStore.getState().setIssuePriority("linear", issue, "high");
    expect(err).toBeNull();
    expect(useIssuesStore.getState().issuesByTracker.linear[0].priority.level).toBe("high");

    const [url, init] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("/api/issue/priority");
    expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({ priority: "high" });
  });

  it("setIssueStatus returns the error and leaves state untouched on failure", async () => {
    const issue = makeIssue({ id: "node-1" });
    useIssuesStore.setState({ issuesByTracker: { linear: [issue] } });
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: "Unknown status" }), { status: 422 }),
    ) as typeof fetch;

    const err = await useIssuesStore.getState().setIssueStatus("linear", issue, "Bogus");
    expect(err).toBe("Unknown status");

    expect(useIssuesStore.getState().issuesByTracker.linear[0]).toBe(issue);
  });
});

describe("issues-store fetchTrackers change reporting (planning#323)", () => {
  const originalFetchLocal = globalThis.fetch;

  function stub(trackers: TrackerInfo[]): void {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ trackers }), { status: 200 }),
    ) as typeof fetch;
  }

  const gh: TrackerInfo = { id: "github", label: "GitHub", configured: true, kind: "github" };

  beforeEach(() => {
    useIssuesStore.setState({ trackers: [], infoByTracker: {} });
  });

  afterEach(() => {
    globalThis.fetch = originalFetchLocal;
    vi.restoreAllMocks();
  });

  it("reports a change when a declaration is added", async () => {
    useIssuesStore.setState({ trackers: [gh] });
    stub([gh, { id: "github:acme/planning", label: "planning", configured: true, kind: "github", name: "planning", binding: { key: "acme/planning", name: "acme/planning" } }]);
    await expect(useIssuesStore.getState().fetchTrackers()).resolves.toBe(true);
  });

  it("reports a change when a name is re-pointed at another destination", async () => {
    useIssuesStore.setState({
      trackers: [{ id: "linear:SHI", label: "roadmap", configured: true, kind: "linear", name: "roadmap", binding: { key: "SHI", name: "ShipIt" } }],
    });
    stub([{ id: "linear:PLAT", label: "roadmap", configured: true, kind: "linear", name: "roadmap", binding: { key: "PLAT", name: "Platform" } }]);
    await expect(useIssuesStore.getState().fetchTrackers()).resolves.toBe(true);
  });

  it("reports no change when the same declarations come back", async () => {
    useIssuesStore.setState({ trackers: [gh] });
    stub([gh]);
    await expect(useIssuesStore.getState().fetchTrackers()).resolves.toBe(false);
  });

  it("reports no change when the request fails", async () => {
    useIssuesStore.setState({ trackers: [gh] });
    globalThis.fetch = vi.fn(async () => new Response("nope", { status: 500 })) as typeof fetch;
    await expect(useIssuesStore.getState().fetchTrackers()).resolves.toBe(false);

    expect(useIssuesStore.getState().trackers).toEqual([gh]);
  });
});

// `trackers` is what inline issue badges resolve against, so a late answer from the previous
// session must be dropped.
describe("issues-store fetchTrackers drops responses that outlived their scope", () => {
  const originalFetchLocal = globalThis.fetch;
  const ownRepo: TrackerInfo = { id: "github", label: "GitHub", configured: true, kind: "github" };
  const planning: TrackerInfo = {
    id: "github:acme/planning",
    label: "planning",
    configured: true,
    kind: "github",
    name: "planning",
    binding: { key: "acme/planning", name: "acme/planning" },
  };

  function deferredFetch(): (index: number, trackers: TrackerInfo[]) => void {
    const pending: ((body: TrackerInfo[]) => void)[] = [];
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          pending.push((trackers) =>
            resolve(new Response(JSON.stringify({ trackers }), { status: 200 })),
          );
        }),
    ) as unknown as typeof fetch;
    return (index, trackers) => pending[index](trackers);
  }

  beforeEach(() => {
    useIssuesStore.setState({ trackers: [], infoByTracker: {}, declarationsPending: false, repoScope: "repo-a" });
    useSessionStore.setState({ sessionId: "sess-a" });
  });

  afterEach(() => {
    globalThis.fetch = originalFetchLocal;
    vi.restoreAllMocks();
  });

  it("keeps the current repository's declarations when the previous one's response lands last", async () => {
    const respond = deferredFetch();
    const forRepoA = useIssuesStore.getState().fetchTrackers();

    useSessionStore.setState({ sessionId: "sess-b" });
    useIssuesStore.getState().setRepoScope("repo-b");
    const forRepoB = useIssuesStore.getState().fetchTrackers();

    respond(1, [ownRepo, planning]);                    
    await forRepoB;
    respond(0, [ownRepo]);                                                     
    await expect(forRepoA).resolves.toBe(false);

    expect(useIssuesStore.getState().trackers.map((t) => t.id)).toEqual([
      "github",
      "github:acme/planning",
    ]);
  });

  it("drops a response whose session changed under it, even within one repository", async () => {
    const respond = deferredFetch();
    const inFlight = useIssuesStore.getState().fetchTrackers();

    useSessionStore.setState({ sessionId: "sess-b" });
    respond(0, [ownRepo, planning]);
    await expect(inFlight).resolves.toBe(false);
    expect(useIssuesStore.getState().trackers).toEqual([]);
  });

  it("writes the response when nothing moved under it", async () => {
    const respond = deferredFetch();
    const inFlight = useIssuesStore.getState().fetchTrackers();
    respond(0, [ownRepo, planning]);
    await expect(inFlight).resolves.toBe(true);
    expect(useIssuesStore.getState().trackers.map((t) => t.id)).toEqual([
      "github",
      "github:acme/planning",
    ]);
  });
});

describe("issues-store warmTrackers retries while declarations are unreadable", () => {
  const originalFetchLocal = globalThis.fetch;
  const gh: TrackerInfo = { id: "github", label: "GitHub", configured: true, kind: "github" };
  const planning: TrackerInfo = {
    id: "github:acme/planning",
    label: "planning",
    configured: true,
    kind: "github",
    name: "planning",
    binding: { key: "acme/planning", name: "acme/planning" },
  };

  function stubPendingThenDeclared(pendingResponses: number): ReturnType<typeof vi.fn> {
    let call = 0;
    const impl = vi.fn(async () => {
      const pending = call++ < pendingResponses;
      return new Response(
        JSON.stringify(pending ? { trackers: [gh], declarationsPending: true } : { trackers: [gh, planning] }),
        { status: 200 },
      );
    });
    globalThis.fetch = impl as unknown as typeof fetch;
    return impl;
  }

  beforeEach(() => {
    useIssuesStore.setState({ trackers: [], infoByTracker: {}, declarationsPending: false });
    useSessionStore.setState({ sessionId: "sess-a" });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetchLocal;
    vi.restoreAllMocks();
  });

  it("keeps asking until the checkout is readable, then stops", async () => {
    const fetchMock = stubPendingThenDeclared(2);
    await useIssuesStore.getState().warmTrackers();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(useIssuesStore.getState().trackers.map((t) => t.id)).toEqual(["github", "github:acme/planning"]);
    expect(useIssuesStore.getState().declarationsPending).toBe(false);
  });

  it("resolves on the first answer rather than blocking on the retries", async () => {
    const fetchMock = stubPendingThenDeclared(Number.MAX_SAFE_INTEGER);
    await useIssuesStore.getState().warmTrackers();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks exactly once when the answer is available immediately", async () => {
    const fetchMock = stubPendingThenDeclared(0);
    await useIssuesStore.getState().warmTrackers();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up rather than retrying forever", async () => {
    const fetchMock = stubPendingThenDeclared(Number.MAX_SAFE_INTEGER);
    await useIssuesStore.getState().warmTrackers();
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(useIssuesStore.getState().declarationsPending).toBe(true);
  });

  it("stops issuing retries once the session changes under it", async () => {
    const fetchMock = stubPendingThenDeclared(Number.MAX_SAFE_INTEGER);
    await useIssuesStore.getState().warmTrackers();
    useSessionStore.setState({ sessionId: "sess-b" });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a newer warm-up supersedes the older loop's retries", async () => {
    const fetchMock = stubPendingThenDeclared(Number.MAX_SAFE_INTEGER);
    await useIssuesStore.getState().warmTrackers();
    await useIssuesStore.getState().warmTrackers();
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(fetchMock).toHaveBeenCalledTimes(9);
  });
});

describe("issues-store answers that outlived what they were asked for", () => {
  const issueA = makeIssue({ id: "12", title: "A's 12", url: "https://github.com/acme/a/issues/12" });
  const issueB = makeIssue({ id: "12", title: "B's 12", url: "https://github.com/acme/b/issues/12" });

  function deferredFetch() {
    const pending: ((body: unknown, status?: number) => void)[] = [];
    globalThis.fetch = vi.fn(() => new Promise<Response>((resolve) => {
      pending.push((body, status = 200) => resolve(new Response(JSON.stringify(body), { status })));
    })) as unknown as typeof fetch;
    return pending;
  }

  beforeEach(() => {
    useIssuesStore.getState().reset();
    useIssuesStore.setState({ repoScope: "repo-a", activeTracker: "github", includeDone: false });
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    useIssuesStore.getState().reset();
    useIssuesStore.setState({ repoScope: null, includeDone: false });
    localStorage.clear();
  });

  it("keeps the new repository's list when the previous one's answers last", async () => {
    const pending = deferredFetch();
    const forA = useIssuesStore.getState().fetchIssues();
    useIssuesStore.getState().setRepoScope("repo-b");
    const forB = useIssuesStore.getState().fetchIssues();
    pending[1]({ issues: [issueB] });
    await forB;
    pending[0]({ issues: [issueA] });
    await forA;
    expect(useIssuesStore.getState().issuesByTracker.github).toEqual([issueB]);
  });

  it("stays loading when the previous repository's answer lands before the new one is asked", async () => {
    const pending = deferredFetch();
    const forA = useIssuesStore.getState().fetchIssues();
    useIssuesStore.getState().setRepoScope("repo-b");
    pending[0]({ error: "nope" }, 502);
    await forA;
    expect(useIssuesStore.getState()).toMatchObject({ loading: true, error: null, issuesByTracker: {} });
  });

  it("shows the set last asked for when 'Show done' is toggled twice", async () => {
    const pending = deferredFetch();
    useIssuesStore.getState().toggleIncludeDone();
    useIssuesStore.getState().toggleIncludeDone();
    pending[1]({ issues: [issueB] });
    pending[0]({ issues: [issueA, issueB] });
    await vi.waitFor(() => expect(useIssuesStore.getState().loading).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useIssuesStore.getState().issuesByTracker.github).toEqual([issueB]);
  });

  it("keeps the list of a tracker that was left before it answered", async () => {
    const pending = deferredFetch();
    const forGitHub = useIssuesStore.getState().fetchIssues("github");
    const forLinear = useIssuesStore.getState().fetchIssues("linear:SHI");
    pending[0]({ issues: [issueA] });
    await forGitHub;
    expect(useIssuesStore.getState()).toMatchObject({ issuesByTracker: { github: [issueA] }, loading: true });
    pending[1]({ issues: [] });
    await forLinear;
    expect(useIssuesStore.getState().loading).toBe(false);
  });

  it("shows only the error of the tracker on screen", async () => {
    const pending = deferredFetch();
    const ask = () => [useIssuesStore.getState().fetchIssues("github"), useIssuesStore.getState().fetchIssues("linear:SHI")];
    const first = ask();
    pending[1]({ issues: [] });
    pending[0]({ error: "GitHub is down" }, 502);
    await Promise.all(first);
    expect(useIssuesStore.getState()).toMatchObject({ error: "GitHub is down", loading: false });

    const second = ask();
    pending[3]({ error: "Linear is down" }, 502);
    await second[1];
    expect(useIssuesStore.getState().error).toBeNull();
    pending[2]({ issues: [issueA] });
    await second[0];
    expect(useIssuesStore.getState()).toMatchObject({ error: null, loading: false });
  });

  it("drops labels of the previous repository", async () => {
    const pending = deferredFetch();
    const forA = useIssuesStore.getState().fetchLabels();
    useIssuesStore.getState().setRepoScope("repo-b");
    pending[0]({ labels: [{ name: "a-only" }] });
    await forA;
    expect(useIssuesStore.getState().labelsByTracker).toEqual({});
  });

  it("does not patch the new repository's issue with the result of a write to the previous one's", async () => {
    const pending = deferredFetch();
    const write = useIssuesStore.getState().setIssueStatus("github", issueA, "Done");
    useIssuesStore.setState({ issuesByTracker: { github: [issueB] }, detail: issueB });
    pending[0]({ issue: issueA });
    await expect(write).resolves.toBeNull();
    expect(useIssuesStore.getState().issuesByTracker.github).toEqual([issueB]);
    expect(useIssuesStore.getState().detail).toEqual(issueB);
  });
});

describe("issues-store saved filters", () => {
  afterEach(() => {
    useIssuesStore.getState().reset();
    useIssuesStore.setState({ repoScope: null });
    localStorage.clear();
  });

  it("survive the first scoping after a page load", () => {
    useIssuesStore.setState({ repoScope: null });
    useIssuesStore.getState().togglePriority("urgent");
    useIssuesStore.getState().setRepoScope("https://github.com/acme/app.git");
    expect(useIssuesStore.getState().filters.priorities).toEqual(new Set(["urgent"]));
    expect(localStorage.getItem("shipit-issue-filters")).toContain("urgent");
  });

  it("are cleared when one repository replaces another", () => {
    useIssuesStore.setState({ repoScope: "https://github.com/acme/app.git" });
    useIssuesStore.getState().togglePriority("urgent");
    useIssuesStore.getState().setRepoScope("https://github.com/acme/other.git");
    expect(useIssuesStore.getState().filters.priorities.size).toBe(0);
  });
});

// planning#327, docs/248-declared-issue-trackers req 11: an undeclared destination fails
// closed.
describe("issues-store repo scoping (planning#327)", () => {
  const roadmap: TrackerInfo = {
    id: "linear:SHI",
    label: "roadmap",
    configured: true,
    kind: "linear",
    name: "roadmap",
    binding: { key: "SHI", name: "ShipIt" },
  };
  const gh: TrackerInfo = { id: "github", label: "GitHub", configured: true, kind: "github" };

  function openOnRoadmap(repoUrl: string | null = "https://github.com/acme/app.git"): void {
    useIssuesStore.setState({
      repoScope: repoUrl,
      trackers: [roadmap, gh],
      infoByTracker: { "linear:SHI": roadmap, github: gh },
      activeTracker: "linear:SHI",
      issuesByTracker: { "linear:SHI": [makeIssue()], github: [makeIssue({ id: "gh-1" })] },
      statusesByTracker: { "linear:SHI": [{ name: "Todo" }] },
      labelsByTracker: { "linear:SHI": [{ name: "bug" }] },
      selected: { tracker: "linear:SHI", id: "SHI-1", identifier: "SHI-1" },
      detail: makeIssue(),
      comments: [],
    });
  }

  function stubTrackers(trackers: TrackerInfo[]): void {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ trackers }), { status: 200 }),
    ) as typeof fetch;
  }

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    useIssuesStore.getState().reset();
    useIssuesStore.setState({ repoScope: null, trackers: [], infoByTracker: {}, activeTracker: "github" });
  });

  it("drops the open issue and the declarations when the repository changes", () => {
    openOnRoadmap();
    useIssuesStore.getState().setRepoScope("https://github.com/acme/other.git");

    const s = useIssuesStore.getState();
    expect(s.selected).toBeNull();
    expect(s.detail).toBeNull();
    expect(s.comments).toBeNull();

    expect(s.trackers).toEqual([]);

    expect(s.issuesByTracker).toEqual({});
    expect(s.statusesByTracker).toEqual({});
    expect(s.labelsByTracker).toEqual({});

    expect(s.loading).toBe(true);
  });

  it("keeps the open issue when switching between sessions of the same repository", () => {
    openOnRoadmap("https://github.com/acme/app.git");
    useIssuesStore.getState().setRepoScope("https://github.com/acme/app.git");

    const s = useIssuesStore.getState();
    expect(s.selected?.identifier).toBe("SHI-1");
    expect(s.detail).not.toBeNull();
    expect(s.issuesByTracker["linear:SHI"]).toHaveLength(1);
    expect(s.trackers).toHaveLength(2);
  });

  it("fetchTrackers closes the open issue when its tracker is no longer declared", async () => {
    openOnRoadmap();
    stubTrackers([gh]);

    await useIssuesStore.getState().fetchTrackers();

    const s = useIssuesStore.getState();
    expect(s.selected).toBeNull();
    expect(s.detail).toBeNull();
    expect(s.issuesByTracker["linear:SHI"]).toBeUndefined();
    expect(s.statusesByTracker["linear:SHI"]).toBeUndefined();
    expect(s.labelsByTracker["linear:SHI"]).toBeUndefined();
    expect(s.infoByTracker["linear:SHI"]).toBeUndefined();
    expect(s.issuesByTracker.github).toHaveLength(1);

    expect(s.activeTracker).toBe("github");
  });

  it("fetchTrackers closes the open issue when its tracker id now names another destination", async () => {
    const ownRepoA: TrackerInfo = {
      id: "github",
      label: "GitHub",
      configured: true,
      kind: "github",
      binding: { key: "octocat/Hello-World", name: "octocat/Hello-World" },
    };
    const ownRepoB: TrackerInfo = { ...ownRepoA, binding: { key: "acme/todo-list", name: "acme/todo-list" } };
    useIssuesStore.setState({
      repoScope: "https://github.com/octocat/Hello-World",
      trackers: [ownRepoA],
      infoByTracker: { github: ownRepoA },
      activeTracker: "github",
      issuesByTracker: { github: [makeIssue()] },
      selected: { tracker: "github", id: "10756", identifier: "octocat/Hello-World#10756" },
      detail: makeIssue(),
    });
    stubTrackers([ownRepoB]);

    await useIssuesStore.getState().fetchTrackers();

    const s = useIssuesStore.getState();
    expect(s.selected).toBeNull();
    expect(s.detail).toBeNull();

    expect(s.issuesByTracker.github).toBeUndefined();

    expect(s.infoByTracker.github).toEqual(ownRepoB);
  });

  it("fetchTrackers leaves the open issue alone while its tracker is still declared", async () => {
    openOnRoadmap();
    stubTrackers([roadmap, gh]);

    await useIssuesStore.getState().fetchTrackers();

    const s = useIssuesStore.getState();
    expect(s.selected?.identifier).toBe("SHI-1");
    expect(s.detail).not.toBeNull();
    expect(s.issuesByTracker["linear:SHI"]).toHaveLength(1);
  });
});
