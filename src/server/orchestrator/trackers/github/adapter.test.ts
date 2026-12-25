import { describe, it, expect, vi } from "vitest";
import { GitHubTracker, mapGitHubPriority, resolveGitHubState } from "./adapter.js";
import { TrackerResolutionError } from "../tracker.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const REPO = { owner: "octocat", repo: "hello-world" };

describe("mapGitHubPriority", () => {
  it("recognizes priority: prefixes, P0–P3 shorthand, and bare severity words", () => {
    expect(mapGitHubPriority(["priority: high"]).level).toBe("high");
    expect(mapGitHubPriority(["priority/medium"]).level).toBe("medium");
    expect(mapGitHubPriority(["P1"]).level).toBe("high");
    expect(mapGitHubPriority(["critical"]).level).toBe("urgent");
    expect(mapGitHubPriority(["low"]).level).toBe("low");
  });

  it("picks the highest-priority label and falls back to none", () => {
    expect(mapGitHubPriority(["low", "P0", "medium"]).level).toBe("urgent");
    expect(mapGitHubPriority(["bug", "docs"]).level).toBe("none");
    expect(mapGitHubPriority([])).toEqual({ level: "none", sortOrder: 4, label: "No priority" });
  });
});

describe("GitHubTracker", () => {
  it("reports unconfigured without a token or repo", () => {
    expect(new GitHubTracker({ token: null, repo: null }).isConfigured()).toBe(false);
    expect(new GitHubTracker({ token: "t", repo: null }).isConfigured()).toBe(false);
    expect(new GitHubTracker({ token: null, repo: REPO }).isConfigured()).toBe(false);
    expect(new GitHubTracker({ token: "t", repo: REPO }).isConfigured()).toBe(true);
  });

  it("exposes the repo slug as binding info for the sub-tab", () => {
    const info = new GitHubTracker({ token: "t", repo: REPO }).info();
    expect(info).toEqual({
      id: "github",
      label: "GitHub",
      kind: "github",
      configured: true,
      binding: { key: "octocat/hello-world", name: "octocat/hello-world" },
    });
  });

  it("lists issues, derives priority from labels, drops PRs, and sorts by priority", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse([
        {
          id: 1001,
          number: 7,
          title: "Low priority chore",
          html_url: "https://github.com/octocat/hello-world/issues/7",
          body: "details",
          state: "open",
          labels: [{ name: "priority: low" }],
          assignee: { login: "nik", avatar_url: "http://a/avatar.png" },
        },
        {
          id: 1002,
          number: 9,
          title: "Critical bug",
          html_url: "https://github.com/octocat/hello-world/issues/9",
          body: null,
          state: "open",
          labels: ["critical"],
          assignee: null,
        },
        {
          id: 1003,
          number: 11,
          title: "A pull request, not an issue",
          html_url: "https://github.com/octocat/hello-world/pull/11",
          state: "open",
          labels: [],
          pull_request: { url: "…" },
        },
      ]),
    );

    const tracker = new GitHubTracker({ token: "ghp_x", repo: REPO, fetchImpl });
    const { issues, complete } = await tracker.listIssues();

    expect(complete).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(issues.map((i) => i.identifier)).toEqual([
      "octocat/hello-world#9",
      "octocat/hello-world#7",
    ]);
    expect(issues[0].priority.level).toBe("urgent");
    expect(issues[0].status).toEqual({ name: "Open", type: "started", color: "#3fb950" });
    expect(issues[0].assignee).toBeUndefined();
    expect(issues[0].id).toBe("9");
    expect(issues[1].priority.level).toBe("low");
    expect(issues[1].assignee).toEqual({ name: "nik", avatarUrl: "http://a/avatar.png" });
    expect(issues[1].description).toBe("details");

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toContain("/repos/octocat/hello-world/issues");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer ghp_x");
  });

  it("throws a helpful error on 401", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => jsonResponse({}, 401));
    const tracker = new GitHubTracker({ token: "bad", repo: REPO, fetchImpl });
    await expect(tracker.listIssues()).rejects.toThrow(/rejected the token/);
  });

  it("throws when listing without configuration", async () => {
    await expect(new GitHubTracker({ token: null, repo: null }).listIssues()).rejects.toThrow(
      /not configured/,
    );
  });

  describe("paging (a list is not one page)", () => {
    const issueNode = (n: number, pr = false) => ({
      id: n,
      number: n,
      title: `Issue ${n}`,
      html_url: `https://github.com/octocat/hello-world/issues/${n}`,
      state: "open",
      labels: [],
      ...(pr ? { pull_request: { url: "…" } } : {}),
    });
    const pageOf = (url: string): number => Number(new URL(url).searchParams.get("page"));
    // Pages are 1-based and numbered from the newest; `sizes[i]` is page i+1's length.
    const pagedFetch = (sizes: number[], node: (n: number) => unknown) =>
      vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
        const page = pageOf(url as string);
        const size = sizes[page - 1] ?? 0;
        const first = (page - 1) * 100;
        return jsonResponse(Array.from({ length: size }, (_, i) => node(first + i + 1)));
      });

    it("follows every page, so issues past the first hundred are listed", async () => {
      // Every 10th item is a pull request, which still fills a page.
      const fetchImpl = pagedFetch([100, 100, 30], (n) => issueNode(n, n % 10 === 0));
      const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });

      const { issues, complete } = await tracker.listIssues({ includeDone: true });

      expect(complete).toBe(true);
      expect(fetchImpl.mock.calls.map(([u]) => pageOf(u as string))).toEqual([1, 2, 3]);
      expect(issues).toHaveLength(230 - 23);
      expect(issues.map((i) => i.id)).toContain("229");
      const url = new URL(fetchImpl.mock.calls[0][0] as string);
      expect(url.searchParams.get("state")).toBe("all");
      expect(url.searchParams.get("per_page")).toBe("100");
    });

    it("stops at the ceiling and reports the listing incomplete", async () => {
      const fetchImpl = pagedFetch(Array.from({ length: 40 }, () => 100), (n) => issueNode(n));
      const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });

      const { issues, complete } = await tracker.listIssues();

      expect(complete).toBe(false);
      expect(fetchImpl).toHaveBeenCalledTimes(20);
      expect(issues).toHaveLength(2000);
    });

    it("trusts a Link header without rel=next, so exactly 2,000 items are complete", async () => {
      const fetchImpl = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
        const page = pageOf(url as string);
        const nodes = Array.from({ length: 100 }, (_, i) => issueNode((page - 1) * 100 + i + 1));
        const link = page < 20 ? `<https://api.github.com/x?page=${page + 1}>; rel="next"` : `<https://api.github.com/x?page=1>; rel="first"`;
        return new Response(JSON.stringify(nodes), { status: 200, headers: { "Content-Type": "application/json", Link: link } });
      });
      const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });

      const { issues, complete } = await tracker.listIssues();

      expect(complete).toBe(true);
      expect(issues).toHaveLength(2000);
      expect(fetchImpl).toHaveBeenCalledTimes(20);
    });

    it("stops at the read deadline and reports the listing incomplete", async () => {
      let now = 1_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const pages = pagedFetch(Array.from({ length: 20 }, () => 100), (n) => issueNode(n));
      const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        now += 50_000;
        return pages(url, init);
      });
      const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });

      try {
        const { issues, complete } = await tracker.listIssues();
        expect(complete).toBe(false);
        expect(fetchImpl).toHaveBeenCalledTimes(3);
        expect(issues).toHaveLength(300);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it("reads past the list ceiling when the caller asks for a deeper read", async () => {
      const fetchImpl = pagedFetch([...Array.from({ length: 30 }, () => 100), 1], (n) => issueNode(n));
      const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });

      const { issues, complete } = await tracker.listIssues({ maxItems: 10_000 });

      expect(complete).toBe(true);
      expect(issues).toHaveLength(3001);
    });

    it("fails a comment read past the guard instead of returning part of the thread", async () => {
      const fetchImpl = pagedFetch(Array.from({ length: 101 }, () => 100), (n) => ({ id: n, body: `c${n}` }));
      const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });

      await expect(tracker.listComments("7")).rejects.toThrow(/comment thread of #7 has more than 10000 entries/);
    });

    it("reads a comment thread longer than one page", async () => {
      const fetchImpl = pagedFetch([100, 5], (n) => ({ id: n, body: `c${n}`, user: { login: "nik" } }));
      const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });

      const comments = await tracker.listComments("7");

      expect(comments).toHaveLength(105);
      expect(comments[104].body).toBe("c105");
      expect(fetchImpl.mock.calls[1][0] as string).toContain("/issues/7/comments?per_page=100&page=2");
    });

    it("resolves a label that sits on the second page of the repo's labels", async () => {
      const labels = pagedFetch([100, 1], (n) => ({ name: n === 101 ? "zeta" : `label-${n}` }));
      const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) =>
        (init?.method ?? "GET") === "GET" ? labels(url, init) : jsonResponse(issueNode(5)),
      );
      const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });

      expect((await tracker.listLabels()).map((l) => l.name)).toContain("zeta");
      await tracker.createIssue({ title: "x", body: "y", labels: ["Zeta"] });
      const post = fetchImpl.mock.calls.find(([, i]) => i?.method === "POST")!;
      expect(JSON.parse(post[1]!.body as string).labels).toEqual(["zeta"]);
    });
  });

  it("getIssue returns null on 404 and null for a PR number", async () => {
    const notFound = new GitHubTracker({
      token: "t",
      repo: REPO,
      fetchImpl: vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ message: "Not Found" }, 404)),
    });
    expect(await notFound.getIssue("999")).toBeNull();

    const prNumber = new GitHubTracker({
      token: "t",
      repo: REPO,
      fetchImpl: vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({
          id: 1,
          number: 11,
          title: "PR",
          html_url: "https://github.com/octocat/hello-world/pull/11",
          state: "open",
          pull_request: {},
        }),
      ),
    });
    expect(await prNumber.getIssue("11")).toBeNull();
  });

  it("getIssue surfaces the fixed Open/Closed availableStatuses + login as assigneeId", async () => {
    const tracker = new GitHubTracker({
      token: "t",
      repo: REPO,
      fetchImpl: vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({
          id: 1,
          number: 42,
          title: "Bug",
          html_url: "https://github.com/octocat/hello-world/issues/42",
          state: "open",
          assignee: { login: "nik" },
        }),
      ),
    });
    const issue = await tracker.getIssue("42");
    expect(issue?.assigneeId).toBe("nik");
    expect(issue?.availableStatuses).toEqual([
      { name: "Open", type: "started", color: "#3fb950" },
      { name: "Closed", type: "completed", color: "#8957e5" },
    ]);
  });

  it("maps created_at onto the tracker-neutral createdAt (docs/247-shipit-private-planning req 9)", async () => {
    const tracker = new GitHubTracker({
      token: "t",
      repo: REPO,
      fetchImpl: vi.fn(async () =>
        jsonResponse({
          id: 1,
          number: 42,
          title: "Bug",
          html_url: "https://github.com/octocat/hello-world/issues/42",
          state: "open",
          created_at: "2025-11-02T09:15:00Z",
        }),
      ),
    });
    expect((await tracker.getIssue("42"))?.createdAt).toBe("2025-11-02T09:15:00Z");
  });

  it("listStatuses returns the fixed Open/Closed pair without a request (docs/191)", async () => {
    const fetchImpl = vi.fn();
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    expect(await tracker.listStatuses()).toEqual([
      { name: "Open", type: "started", color: "#3fb950" },
      { name: "Closed", type: "completed", color: "#8957e5" },
    ]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("listStatuses throws when unconfigured (no repo)", async () => {
    await expect(new GitHubTracker({ token: "t", repo: null }).listStatuses()).rejects.toThrow();
  });
});

describe("resolveGitHubState (docs/177 status mapping)", () => {
  it("maps native names", () => {
    expect(resolveGitHubState("open")).toEqual({ state: "open" });
    expect(resolveGitHubState("closed")).toEqual({ state: "closed", state_reason: "completed" });
  });

  it("maps normalized types (completed → done, canceled → not_planned)", () => {
    expect(resolveGitHubState("completed")).toEqual({ state: "closed", state_reason: "completed" });
    expect(resolveGitHubState("canceled")).toEqual({ state: "closed", state_reason: "not_planned" });
    expect(resolveGitHubState("started")).toEqual({ state: "open" });
  });

  it("throws with valid options on an unknown status", () => {
    try {
      resolveGitHubState("in review");
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(TrackerResolutionError);
      expect((err as TrackerResolutionError).options).toEqual(["open", "closed", "completed", "canceled"]);
    }
  });
});

describe("GitHubTracker writes (docs/177)", () => {
  const issueResponse = (over: Record<string, unknown> = {}) =>
    jsonResponse({
      id: 1,
      number: 42,
      title: "Bug",
      html_url: "https://github.com/octocat/hello-world/issues/42",
      state: "open",
      ...over,
    });

  it("creates an issue on the session repo (POST issues) (docs/187)", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      issueResponse({ number: 7, title: "New doc", html_url: "https://github.com/octocat/hello-world/issues/7" }),
    );
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    const issue = await tracker.createIssue({ title: "New doc", body: "tracks docs/187" });
    expect(issue.identifier).toBe("octocat/hello-world#7");
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toContain("/repos/octocat/hello-world/issues");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(init?.body as string)).toEqual({ title: "New doc", body: "tracks docs/187" });
  });

  it("creates with labels validated against the repo's labels (planning#94)", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = url as string;
      if ((init?.method ?? "GET") === "GET" && u.includes("/labels")) {
        return jsonResponse([{ name: "security" }, { name: "backend" }]);
      }
      return issueResponse({ number: 7, ...JSON.parse(init?.body as string) });
    });
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await tracker.createIssue({ title: "New", body: "", labels: ["Security"] });
    const post = fetchImpl.mock.calls.find((c) => c[1]?.method === "POST")!;
    expect(JSON.parse(post[1]?.body as string).labels).toEqual(["security"]);
  });

  it("rejects an unknown label with the repo's candidate list (planning#94)", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) =>
      (url as string).includes("/labels") ? jsonResponse([{ name: "security" }]) : issueResponse(),
    );
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await expect(tracker.createIssue({ title: "New", body: "", labels: ["nope"] })).rejects.toMatchObject({
      kind: "label",
      options: ["security"],
    });
  });

  it("rejects --priority on GitHub (no native priority field) (planning#94)", async () => {
    const fetchImpl = vi.fn(async () => issueResponse());
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await expect(tracker.createIssue({ title: "New", body: "", priority: "high" })).rejects.toMatchObject({
      kind: "priority",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects --parent on GitHub (issues are flat, no sub-issues) (planning#208)", async () => {
    const fetchImpl = vi.fn(async () => issueResponse());
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await expect(tracker.createIssue({ title: "New", body: "", parent: "octo/repo#1" })).rejects.toMatchObject({
      kind: "parent",
    });
    await expect(tracker.updateIssue("42", { parent: null })).rejects.toMatchObject({ kind: "parent" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces labels with normalized colors on a read (planning#94 + foundation)", async () => {
    const tracker = new GitHubTracker({
      token: "t",
      repo: REPO,
      fetchImpl: vi.fn(async () =>
        jsonResponse({
          id: 1,
          number: 42,
          title: "Bug",
          html_url: "https://github.com/octocat/hello-world/issues/42",
          state: "open",
          labels: [{ name: "security", color: "d73a4a" }, { name: "backend" }, "infra"],
        }),
      ),
    });
    const issue = await tracker.getIssue("42");
    expect(issue?.labels).toEqual([
      { name: "security", color: "#d73a4a" },
      { name: "backend" },
      { name: "infra" },
    ]);
  });

  it("listLabels returns the repo's labels with normalized colors", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse([
        { name: "bug", color: "d73a4a" },
        { name: "design", color: "#a2eeef" },
        { name: "no-color" },
      ]),
    );
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    expect(await tracker.listLabels()).toEqual([
      { name: "bug", color: "#d73a4a" },
      { name: "design", color: "#a2eeef" },
      { name: "no-color" },
    ]);
    expect(fetchImpl.mock.calls[0][0] as string).toContain("/repos/octocat/hello-world/labels");
  });

  it("creates a repo label with a #-stripped color and name-as-id (planning#232)", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({ name: "t3code", color: "0ea5e9" }),
    );
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    const label = await tracker.createLabel({ name: "t3code", color: "#0ea5e9", description: "T3 code area" });
    expect(label).toEqual({ id: "t3code", name: "t3code", color: "#0ea5e9" });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toContain("/repos/octocat/hello-world/labels");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(init?.body as string)).toEqual({ name: "t3code", color: "0ea5e9", description: "T3 code area" });
  });

  it("finds a label by name case-insensitively, carrying its description (planning#88)", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse([{ name: "Bug", color: "d73a4a", description: "Something broken" }]),
    );
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    expect(await tracker.findLabel("bug")).toEqual({
      id: "Bug",
      name: "Bug",
      color: "#d73a4a",
      description: "Something broken",
    });
    expect(await tracker.findLabel("nope")).toBeNull();
  });

  it("renames a label in place via new_name, with a #-stripped color (planning#88)", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({ name: "Bug", color: "d73a4a", description: "Broken" }),
    );
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    const label = await tracker.updateLabel("bug", { name: "Bug", color: "#d73a4a", description: "Broken" });
    expect(label).toEqual({ id: "Bug", name: "Bug", color: "#d73a4a", description: "Broken" });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toContain("/repos/octocat/hello-world/labels/bug");
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(init?.body as string)).toEqual({ new_name: "Bug", color: "d73a4a", description: "Broken" });
  });

  it("sends only the fields a label edit touched (planning#88)", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({ name: "Feature", color: "8b5cf6" }),
    );
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await tracker.updateLabel("Feature", { color: "8b5cf6" });
    expect(JSON.parse(fetchImpl.mock.calls[0][1]?.body as string)).toEqual({ color: "8b5cf6" });
  });

  it("deletes an unused label on undo (planning#232)", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") {
        expect(url as string).toContain("issues?labels=t3code&state=all&per_page=1");
        return jsonResponse([]);
      }
      return new Response(null, { status: 204 });
    });
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await tracker.deleteUnusedLabel("t3code", "t3code");
    const del = fetchImpl.mock.calls.find((c) => c[1]?.method === "DELETE")!;
    expect(del[0]).toContain("/labels/t3code");
  });

  it("refuses to delete a label that issues now carry, naming a carrier (planning#232)", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse([{ number: 42 }]),
    );
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await expect(tracker.deleteUnusedLabel("t3code", "t3code")).rejects.toThrow(/in use.*#42/);
    expect(fetchImpl.mock.calls.every((c) => (c[1]?.method ?? "GET") === "GET")).toBe(true);
  });

  it("adds a comment and returns its id for undo", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({ id: 555, html_url: "https://github.com/octocat/hello-world/issues/42#c", body: "hi" }),
    );
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    const comment = await tracker.addComment("42", "hi");
    expect(comment).toEqual({ id: "555", url: "https://github.com/octocat/hello-world/issues/42#c", body: "hi" });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toContain("/repos/octocat/hello-world/issues/42/comments");
    expect(init?.method).toBe("POST");
  });

  it("enriches a created comment with author + timestamp when present", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({
        id: 556,
        html_url: "https://github.com/octocat/hello-world/issues/42#c2",
        body: "hi",
        created_at: "2026-06-01T00:00:00Z",
        user: { login: "octocat", avatar_url: "http://a" },
      }),
    );
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    expect(await tracker.addComment("42", "hi")).toEqual({
      id: "556",
      url: "https://github.com/octocat/hello-world/issues/42#c2",
      body: "hi",
      createdAt: "2026-06-01T00:00:00Z",
      author: { name: "octocat", avatarUrl: "http://a" },
    });
  });

  it("lists an issue's comments with author + timestamp (docs/189)", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse([
        {
          id: 1,
          body: "First",
          html_url: "http://c1",
          created_at: "2026-06-01T00:00:00Z",
          user: { login: "octocat", avatar_url: "http://a" },
        },
        { id: 2, body: "Second", html_url: "http://c2", created_at: "2026-06-02T00:00:00Z", user: null },
      ]),
    );
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    expect(await tracker.listComments("42")).toEqual([
      {
        id: "1",
        body: "First",
        url: "http://c1",
        createdAt: "2026-06-01T00:00:00Z",
        author: { name: "octocat", avatarUrl: "http://a" },
      },
      { id: "2", body: "Second", url: "http://c2", createdAt: "2026-06-02T00:00:00Z" },
    ]);
    const [url] = fetchImpl.mock.calls[0];
    expect(url).toContain("/repos/octocat/hello-world/issues/42/comments");
  });

  it("lists the repository's new issue comments, without those on pull requests (docs/350-issue-event-triggers)", async () => {
    const node = (id: number, page: string, issue: number) => ({
      id,
      body: "b",
      html_url: `https://github.com/octocat/hello-world/${page}/${issue}#issuecomment-${id}`,
      issue_url: `https://api.github.com/repos/octocat/hello-world/issues/${issue}`,
      created_at: "2026-06-01T00:00:00Z",
      updated_at: "2026-06-02T00:00:00Z",
      user: { id: 583231, login: "OctoCat" },
    });
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse([node(1, "issues", 42), { ...node(2, "pull", 43), updated_at: "2026-06-03T00:00:00Z" }]),
    );
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl, name: "planning" });
    const { comments, readThrough } = await tracker.listCommentsSince("2026-05-31T10:00:00.123Z");
    expect(comments.map((c) => [c.issueId, c.identifier, c.comment.author])).toEqual([
      ["42", "planning#42", { name: "OctoCat", id: "583231" }],
    ]);
    // Past the pull request comment too, or a busy repository is read from the start each time.
    expect(readThrough).toBe("2026-06-03T00:00:00Z");
    expect(fetchImpl.mock.calls[0][0]).toContain("/issues/comments?since=2026-05-31T10%3A00%3A00Z&sort=updated");
  });

  it("loses no comment when an edit moves an earlier one to the end between two pages", async () => {
    const iso = (s: number) => new Date(Date.UTC(2026, 5, 1) + s * 1000).toISOString().replace(".000Z", "Z");
    const all = Array.from({ length: 150 }, (_, i) => ({
      id: i + 1, body: "b", created_at: iso(i), updated_at: iso(i), user: { id: 1, login: "a" },
      html_url: `https://github.com/octocat/hello-world/issues/42#issuecomment-${i + 1}`,
      issue_url: "https://api.github.com/repos/octocat/hello-world/issues/42",
    }));
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const params = new URL(input as string).searchParams;
      const from = Date.parse(params.get("since")!);
      const page = Number(params.get("page"));
      const rows = all.filter((c) => Date.parse(c.updated_at) >= from).sort((a, b) => a.updated_at.localeCompare(b.updated_at));
      const answer = rows.slice((page - 1) * 100, page * 100).map((c) => ({ ...c }));
      all[0].updated_at = iso(900);
      return jsonResponse(answer);
    });
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    const { comments, readThrough } = await tracker.listCommentsSince(iso(0));
    expect(new Set(comments.map((c) => c.comment.id)).size).toBe(150);
    expect(readThrough).toBe(iso(900));
  });

  describe("label and status changes (docs/350-issue-event-triggers reqs 35-38)", () => {
    const at = (minute: number) => `2026-06-01T10:${String(minute).padStart(2, "0")}:00Z`;
    const event = (id: number, kind: string, minute: number, over: Record<string, unknown> = {}) => ({
      id, event: kind, created_at: at(minute), actor: { id: 1, login: "Me" }, issue: { number: 42 }, ...over,
    });
    const changesFetch = (events: unknown[], created: unknown[] = [], closers: Record<string, unknown> = {}) =>
      vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
        const url = input as string;
        if (url.endsWith("/graphql")) return jsonResponse({ data: { repository: closers }, errors: [{ message: "one issue is gone" }] });
        return jsonResponse(url.includes("/issues/events") ? events : created);
      });
    const both = { labels: true, statuses: true };

    it("lists them with who made them, on issues only", async () => {
      const tracker = new GitHubTracker({
        token: "t", repo: REPO, name: "planning",
        fetchImpl: changesFetch(
          [
            event(6, "closed", 9), event(5, "unlabeled", 8, { label: { name: "bug" } }), event(4, "assigned", 7),
            event(3, "labeled", 6, { label: { name: "agent" }, issue: { number: 43, pull_request: {} } }),
            event(2, "labeled", 5, { label: { name: "agent" } }), event(1, "labeled", 1, { label: { name: "old" } }),
          ],
          [
            { number: 44, created_at: at(7), user: { id: 2, login: "Ann" } },
            { number: 45, created_at: at(6), user: { id: 2, login: "Ann" }, pull_request: {} },
            { number: 40, created_at: at(0), user: { id: 2, login: "Ann" } },
          ],
        ),
      });
      const { changes, readThrough } = await tracker.listChangesSince(at(2), both);
      expect(changes.map((c) => [c.id, c.identifier, c.event, c.actor?.name])).toEqual([
        ["event:6", "planning#42", { kind: "status", status: "Closed" }, "Me"],
        ["event:5", "planning#42", { kind: "label", label: "bug", change: "removed" }, "Me"],
        ["event:2", "planning#42", { kind: "label", label: "agent", change: "added" }, "Me"],
        ["created:44", "planning#44", { kind: "status", status: "Open" }, "Ann"],
      ]);
      expect(readThrough).toBe(at(9));
    });

    it("names nobody for a closing that a merged pull request made", async () => {
      const fetchImpl = changesFetch([event(2, "closed", 9), event(1, "closed", 5)], [], {
        i42: { timelineItems: { nodes: [
          { createdAt: at(5), closer: { __typename: "PullRequest" } }, { createdAt: at(9), closer: null },
        ] } },
        i7: null,
      });
      const { changes } = await new GitHubTracker({ token: "t", repo: REPO, fetchImpl }).listChangesSince(at(2), both);
      expect(changes.map((c) => [c.id, c.actor?.name])).toEqual([["event:2", "Me"], ["event:1", undefined]]);
    });

    it("asks for no new issues and no closings when no rule waits for a status", async () => {
      const fetchImpl = changesFetch([event(2, "closed", 9)]);
      const { changes } = await new GitHubTracker({ token: "t", repo: REPO, fetchImpl }).listChangesSince(at(2), { labels: true, statuses: false });
      expect(changes).toEqual([]);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("reads past the changes no rule wants, or a busy repository is read from the same point each time", async () => {
      const fetchImpl = changesFetch(
        [event(3, "labeled", 9, { issue: { number: 43, pull_request: {} } }), event(2, "assigned", 8)],
        [{ number: 45, created_at: at(12), user: { id: 2, login: "Ann" }, pull_request: {} }],
      );
      const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
      expect(await tracker.listChangesSince(at(2), { labels: true, statuses: false })).toEqual({ changes: [], readThrough: at(9) });
      expect(await tracker.listChangesSince(at(2), both)).toEqual({ changes: [], readThrough: at(12) });
      expect(await tracker.listChangesSince(at(30), both)).toEqual({ changes: [], readThrough: null });
    });

    it("reads back page by page to the last read, and no further", async () => {
      const row = (i: number) => ({ ...event(1000 - i, "labeled", 0, { label: { name: "a" } }), created_at: new Date(Date.parse(at(30)) - i * 1000).toISOString() });
      const fetchImpl = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
        const page = Number(new URL(input as string).searchParams.get("page"));
        return jsonResponse(Array.from({ length: 100 }, (_, i) => row((page - 1) * 100 + i)));
      });
      const { changes } = await new GitHubTracker({ token: "t", repo: REPO, fetchImpl })
        .listChangesSince(new Date(Date.parse(at(30)) - 149_000).toISOString(), { labels: true, statuses: false });
      expect(changes).toHaveLength(150);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
  });

  it("resolves an account to its user id, and refuses one it does not have", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = input as string;
      return url.endsWith("/user") ? jsonResponse({ id: 1, login: "Me" })
      : url.endsWith("/users/alice") ? jsonResponse({ id: 2, login: "Alice" })
      : jsonResponse({ message: "Not Found" }, 404);
    });
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    expect(await tracker.resolveAccount("me")).toEqual({ id: "1", name: "Me" });
    expect(await tracker.resolveAccount("@alice")).toEqual({ id: "2", name: "Alice" });
    await expect(tracker.resolveAccount("ghost")).rejects.toThrow(/no account "ghost"/);
  });

  it("throws listComments when unconfigured", async () => {
    await expect(new GitHubTracker({ token: null, repo: null }).listComments("42")).rejects.toThrow(
      /not configured/,
    );
  });

  it("deletes a comment (DELETE issues/comments/:id, 204)", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 }));
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await expect(tracker.deleteComment("555")).resolves.toBeUndefined();
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toContain("/repos/octocat/hello-world/issues/comments/555");
    expect(init?.method).toBe("DELETE");
  });

  const commentResponse = (over: Record<string, unknown> = {}) =>
    jsonResponse({
      id: 555,
      body: "old text",
      html_url: "https://github.com/octocat/hello-world/issues/42#c",
      issue_url: "https://api.github.com/repos/octocat/hello-world/issues/42",
      user: { login: "octocat" },
      ...over,
    });

  const commentEditFetch = (over: { comment?: Record<string, unknown>; viewer?: string } = {}) =>
    vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = url as string;
      if (u.endsWith("/user")) return jsonResponse({ login: over.viewer ?? "octocat" });
      if (u.includes("/issues/comments/") && (init?.method ?? "GET") === "GET") {
        return commentResponse(over.comment);
      }
      return jsonResponse({ id: 555, body: JSON.parse(init?.body as string).body, html_url: "http://c" });
    });

  it("edits a comment via PATCH and returns the body it replaced (planning#88)", async () => {
    const fetchImpl = commentEditFetch();
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    const { comment, previousBody } = await tracker.updateComment("42", "555", "new text");
    expect(comment).toMatchObject({ id: "555", body: "new text" });
    expect(previousBody).toBe("old text");
    const patch = fetchImpl.mock.calls.find((c) => c[1]?.method === "PATCH")!;
    expect(patch[0]).toContain("/repos/octocat/hello-world/issues/comments/555");
    expect(JSON.parse(patch[1]?.body as string)).toEqual({ body: "new text" });
  });

  it("refuses to edit a comment on a different issue than the one named (planning#88)", async () => {
    const fetchImpl = commentEditFetch({
      comment: { issue_url: "https://api.github.com/repos/octocat/hello-world/issues/99" },
    });
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await expect(tracker.updateComment("42", "555", "new")).rejects.toThrow(/not on issue #42.*#99/s);
    expect(fetchImpl.mock.calls.some((c) => c[1]?.method === "PATCH")).toBe(false);
  });

  it("refuses to edit a comment written by someone else (planning#88)", async () => {
    const fetchImpl = commentEditFetch({ comment: { user: { login: "some-human" } } });
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await expect(tracker.updateComment("42", "555", "new")).rejects.toMatchObject({
      name: "TrackerPermissionError",
    });
    expect(fetchImpl.mock.calls.some((c) => c[1]?.method === "PATCH")).toBe(false);
  });

  it("matches the author case-insensitively (GitHub logins are case-preserving)", async () => {
    const fetchImpl = commentEditFetch({ comment: { user: { login: "OctoCat" } }, viewer: "octocat" });
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await expect(tracker.updateComment("42", "555", "new")).resolves.toMatchObject({ previousBody: "old text" });
  });

  it("reports a missing comment as missing, not as an unreachable repo (planning#88)", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 404 }));
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await expect(tracker.updateComment("42", "555", "new")).rejects.toThrow(
      /Comment 555 not found in octocat\/hello-world/,
    );
  });

  it("edits title/body via PATCH", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => issueResponse({ title: "New" }));
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    const issue = await tracker.updateIssue("42", { title: "New", description: "body" });
    expect(issue.title).toBe("New");
    const [, init] = fetchImpl.mock.calls[0];
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(init?.body as string)).toEqual({ title: "New", body: "body" });
  });

  it("sets status by closing with a state_reason", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => issueResponse({ state: "closed" }));
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await tracker.setStatus("42", "completed");
    expect(JSON.parse(fetchImpl.mock.calls[0][1]?.body as string)).toEqual({
      state: "closed",
      state_reason: "completed",
    });
  });

  it("resolves assignee `me` via GET /user then PATCHes the login", async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) =>
      (url as string).endsWith("/user") ? jsonResponse({ login: "octo" }) : issueResponse(),
    );
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await tracker.setAssignee("42", "me");
    const patchCall = fetchImpl.mock.calls.find((c) => c[1]?.method === "PATCH")!;
    expect(JSON.parse(patchCall[1]?.body as string)).toEqual({ assignees: ["octo"] });
  });

  it("assigns a login directly and unassigns with null", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => issueResponse());
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await tracker.setAssignee("42", "nik");
    expect(JSON.parse(fetchImpl.mock.calls[0][1]?.body as string)).toEqual({ assignees: ["nik"] });
    await tracker.setAssignee("42", null);
    expect(JSON.parse(fetchImpl.mock.calls[1][1]?.body as string)).toEqual({ assignees: [] });
  });

  it("surfaces GitHub's error message on a failed write", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ message: "Validation Failed: not a collaborator" }, 422));
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl });
    await expect(tracker.setAssignee("42", "stranger")).rejects.toThrow(/not a collaborator/);
  });
});

describe("GitHubTracker rate limits (docs/247)", () => {
  function errorResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    });
  }

  async function rejection(call: Promise<unknown>): Promise<string> {
    try {
      await call;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    throw new Error("expected the call to reject, but it resolved");
  }

  const SECONDARY_BODY = {
    message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
    documentation_url: "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api",
  };

  function trackerReturning(res: () => Response): GitHubTracker {
    return new GitHubTracker({ token: "t", repo: REPO, fetchImpl: vi.fn(async () => res()) });
  }

  it("names a secondary rate limit as a throttle, with how long to wait", async () => {
    const tracker = trackerReturning(() =>
      errorResponse(SECONDARY_BODY, 403, { "Retry-After": "60", "x-ratelimit-remaining": "4287" }),
    );
    const message = await rejection(tracker.listIssues());
    expect(message).toMatch(/secondary rate limit/);
    expect(message).toMatch(/60 seconds/);
    expect(message).not.toMatch(/does not exist/);
  });

  it("classifies a throttle on the write path too — the one the migration hit", async () => {
    const tracker = trackerReturning(() => errorResponse(SECONDARY_BODY, 403, { "Retry-After": "900" }));
    const message = await rejection(tracker.addComment("42", "hi"));
    expect(message).toMatch(/secondary rate limit/);
    expect(message).toMatch(/15 minutes/);
    expect(message).not.toMatch(/does not exist/);
  });

  it("treats a Retry-After on an otherwise unrecognized 403 as a throttle", async () => {
    const tracker = trackerReturning(() => errorResponse({ message: "Forbidden" }, 403, { "Retry-After": "30" }));
    const message = await rejection(tracker.listIssues());
    expect(message).toMatch(/throttling requests/);
    expect(message).toMatch(/30 seconds/);
  });

  it("reports a spent primary quota as a quota, with the reset time", async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 600);
    const tracker = trackerReturning(() =>
      errorResponse({ message: "API rate limit exceeded for user ID 1." }, 403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": reset,
      }),
    );
    const message = await rejection(tracker.listIssues());
    expect(message).toMatch(/quota for the connected credential is exhausted/);
    expect(message).toMatch(/resets in 10 minutes/);
    expect(message).not.toMatch(/does not exist/);
  });

  it("treats a bare 429 as a throttle even with no corroborating signal", async () => {
    const tracker = trackerReturning(() => errorResponse({ message: "Too Many Requests" }, 429));
    const message = await rejection(tracker.listIssues());
    expect(message).toMatch(/throttling requests/);
    expect(message).toMatch(/a few minutes/);
  });

  it("REGRESSION: a plain access 403 keeps the repository-missing-or-inaccessible message", async () => {
    const accessDenied = () =>
      errorResponse(
        {
          message: "Resource not accessible by integration",
          documentation_url: "https://docs.github.com/rest/issues/issues#create-an-issue",
        },
        403,
        { "x-ratelimit-remaining": "4999", "x-ratelimit-reset": "9999999999" },
      );
    const read = await rejection(trackerReturning(accessDenied).listIssues());
    expect(read).toMatch(/either does not exist or/);
    expect(read).not.toMatch(/rate limit/);
    expect(await rejection(trackerReturning(accessDenied).addComment("42", "hi"))).toMatch(
      /either does not exist or/,
    );
  });

  it("REGRESSION: 401 and 404 are untouched by the throttle classification", async () => {
    expect(await rejection(trackerReturning(() => errorResponse({}, 401)).listIssues())).toMatch(
      /rejected the token/,
    );
    expect(await rejection(trackerReturning(() => errorResponse({}, 404)).listIssues())).toMatch(
      /either does not exist or/,
    );
  });

  it("leaves a non-throttle failed write on GitHub's own message", async () => {
    const tracker = trackerReturning(() => errorResponse({ message: "Validation Failed: bad label" }, 422));
    expect(await rejection(tracker.addComment("42", "hi"))).toMatch(/Validation Failed: bad label/);
  });

  it("classifies on the body alone, with no rate-limit headers at all", async () => {
    const tracker = trackerReturning(() => errorResponse(SECONDARY_BODY, 403));
    const message = await rejection(tracker.listIssues());
    expect(message).toMatch(/secondary rate limit/);
    expect(message).toMatch(/a few minutes/);
    expect(message).not.toMatch(/does not exist/);
  });

  it("classifies on the headers alone, with no message it recognizes", async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 1800);
    const tracker = trackerReturning(() =>
      errorResponse({ message: "Forbidden" }, 403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": reset,
      }),
    );
    const message = await rejection(tracker.listIssues());
    expect(message).toMatch(/quota for the connected credential is exhausted/);
    expect(message).toMatch(/resets in 30 minutes/);
  });

  it("reads a non-JSON body rather than giving up on it", async () => {
    const tracker = trackerReturning(
      () =>
        new Response("You have exceeded a secondary rate limit. Please wait a few minutes.", {
          status: 403,
          headers: { "Content-Type": "text/plain" },
        }),
    );
    expect(await rejection(tracker.listIssues())).toMatch(/secondary rate limit/);
  });

  it("reports the LONGER wait when Retry-After and a spent quota disagree", async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 1200);
    const tracker = trackerReturning(() =>
      errorResponse(SECONDARY_BODY, 403, {
        "Retry-After": "60",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": reset,
      }),
    );
    const message = await rejection(tracker.listIssues());
    expect(message).toMatch(/secondary rate limit/);
    expect(message).toMatch(/20 minutes/);
    expect(message).not.toMatch(/60 seconds/);
  });

  it("does not read x-ratelimit-reset while the quota still has requests left", async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 2400);
    const tracker = trackerReturning(() =>
      errorResponse(SECONDARY_BODY, 403, {
        "Retry-After": "60",
        "x-ratelimit-remaining": "4287",
        "x-ratelimit-reset": reset,
      }),
    );
    expect(await rejection(tracker.listIssues())).toMatch(/60 seconds/);
  });

  it("does not claim access is healthy when a spent quota accompanies a permission body", async () => {
    const tracker = trackerReturning(() =>
      errorResponse({ message: "Resource not accessible by integration" }, 403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 300),
      }),
    );
    const message = await rejection(tracker.listIssues());
    expect(message).toMatch(/quota for the connected credential is exhausted/);
    expect(message).toMatch(/only if it still fails check that the credential can access/);
    expect(message).not.toMatch(/credential are fine|nothing to fix/);
  });
});

describe("GitHubTracker server errors", () => {
  const CREATED_ANYWAY = /check whether it was created before you retry/;

  function serverError(): Response {
    return new Response("", {
      status: 500,
      statusText: "Internal Server Error",
      headers: { "x-github-request-id": "C0DE:1234:ABCD" },
    });
  }

  async function rejection(call: Promise<unknown>): Promise<string> {
    try {
      await call;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    throw new Error("expected the call to reject, but it resolved");
  }

  it("sends a comment body to GitHub unchanged, cross-repository references included", async () => {
    const body = "Documents are in PR nikzlabs/shipit#3090.";
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ id: 1, body }));
    await new GitHubTracker({ token: "t", repo: REPO, fetchImpl }).addComment("42", body);
    expect(fetchImpl.mock.calls[0][1]?.body).toBe(JSON.stringify({ body }));
  });

  it("names GitHub's request id and a possible saved write when a comment POST answers 500", async () => {
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl: vi.fn(async () => serverError()) });
    const message = await rejection(tracker.addComment("42", "hi"));
    expect(message).toMatch(/^GitHub API returned 500 Internal Server Error \(GitHub request id C0DE:1234:ABCD\)/);
    expect(message).toMatch(CREATED_ANYWAY);
  });

  it("gives a retry-safe PATCH the request id but not the created-anyway warning", async () => {
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl: vi.fn(async () => serverError()) });
    const message = await rejection(tracker.setStatus("42", "closed"));
    expect(message).toMatch(/GitHub request id C0DE:1234:ABCD/);
    expect(message).not.toMatch(CREATED_ANYWAY);
  });

  it("names the request id on a read that answers 500", async () => {
    const tracker = new GitHubTracker({ token: "t", repo: REPO, fetchImpl: vi.fn(async () => serverError()) });
    expect(await rejection(tracker.getIssue("42"))).toBe(
      "GitHub API returned 500 Internal Server Error (GitHub request id C0DE:1234:ABCD)",
    );
  });

  it("leaves a 4xx without the request id or the warning", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ message: "Validation Failed" }), {
        status: 422,
        headers: { "Content-Type": "application/json", "x-github-request-id": "C0DE:1234:ABCD" },
      }),
    );
    const message = await rejection(new GitHubTracker({ token: "t", repo: REPO, fetchImpl }).addComment("42", "hi"));
    expect(message).toBe("Validation Failed");
  });
});
