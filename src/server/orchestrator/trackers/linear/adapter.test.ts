import { describe, it, expect, vi } from "vitest";
import {
  LinearTracker,
  listLinearTeams,
  resolveLinearStateId,
  resolveLinearPriority,
  stripLinearUrlSlug,
  LINEAR_GRAPHQL_ENDPOINT,
} from "./adapter.js";
import { TrackerResolutionError } from "../tracker.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const TEAM_LOOKUP = { match: "TeamByKey", data: { teams: { nodes: [{ id: "team-123", key: "SHI" }] } } };

// `data` may be a function of the request's variables and query, for paged answers.
function routerFetch(routes: { match: string; data: unknown }[]) {
  const all = [TEAM_LOOKUP, ...routes];
  return vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse((init?.body as string) ?? "{}") as { query?: string; variables?: Record<string, unknown> };
    const query = body.query ?? "";
    const route = all.find((r) => query.includes(r.match));
    if (!route) throw new Error(`routerFetch: no route for query starting "${query.trim().slice(0, 30)}"`);
    const data =
      typeof route.data === "function"
        ? (route.data as (variables: Record<string, unknown>, query: string) => unknown)(body.variables ?? {}, query)
        : route.data;
    return jsonResponse({ data });
  });
}

// Answers a paged connection like Linear does: the request whose `after` is `c<i>` gets page i.
// A query that does not bind `after` always gets the first page, and one that does not select
// pageInfo gets none, so a test fails if the adapter stops asking for either.
function cursorPages(pageCount: number, nodesOf: (page: number) => unknown[], wrap: (connection: unknown) => unknown) {
  return (variables: Record<string, unknown>, query: string) => {
    const bindsAfter =
      query.includes("$after: String") && /\( ?first: \d+,? after: \$after/.test(query.replace(/\s+/g, " "));
    const page = bindsAfter && variables.after ? Number((variables.after as string).slice(1)) : 0;
    const hasNextPage = page < pageCount - 1;
    const pageInfo = { hasNextPage, endCursor: hasNextPage ? `c${page + 1}` : null };
    return wrap({ nodes: nodesOf(page), ...(query.includes("pageInfo { hasNextPage endCursor }") ? { pageInfo } : {}) });
  };
}

function callsMatching(fetchImpl: { mock: { calls: readonly (readonly unknown[])[] } }, match: string): Record<string, unknown>[] {
  return fetchImpl.mock.calls
    .map((c) => JSON.parse(((c[1] as RequestInit | undefined)?.body as string) ?? "{}") as { query?: string; variables: Record<string, unknown> })
    .filter((b) => (b.query ?? "").includes(match))
    .map((b) => b.variables);
}

function varsFor(fetchImpl: { mock: { calls: readonly (readonly unknown[])[] } }, match: string): Record<string, unknown> {
  const bodyOf = (c: readonly unknown[]): string => ((c[1] as RequestInit | undefined)?.body as string) ?? "{}";
  const call = fetchImpl.mock.calls.find((c) =>
    ((JSON.parse(bodyOf(c)) as { query?: string }).query ?? "").includes(match),
  );
  if (!call) throw new Error(`varsFor: no call matched "${match}"`);
  return (JSON.parse(bodyOf(call)) as { variables: Record<string, unknown> }).variables;
}

function inputFor(fetchImpl: { mock: { calls: readonly (readonly unknown[])[] } }, match: string): Record<string, unknown> {
  return varsFor(fetchImpl, match).input as Record<string, unknown>;
}

function issueNode(over: Record<string, unknown> = {}) {
  return {
    id: "uuid-1",
    identifier: "SHI-1",
    title: "Thing",
    url: "https://linear.app/x/SHI-1",
    description: "d",
    priority: 1,
    priorityLabel: "Urgent",
    state: { name: "In Progress", type: "started" },
    assignee: { id: "u1", name: "nik", displayName: "Nik", avatarUrl: "http://a" },
    team: { key: "SHI", states: { nodes: [{ id: "s1", name: "Todo", type: "unstarted", position: 0 }] } },
    ...over,
  };
}

const STATES = [
  { id: "s-todo", name: "Todo", type: "unstarted", position: 0 },
  { id: "s-prog", name: "In Progress", type: "started", position: 1 },
  { id: "s-rev", name: "In Review", type: "started", position: 2 },
  { id: "s-done", name: "Done", type: "completed", position: 3 },
];

describe("LinearTracker", () => {
  it("reports unconfigured without a token or team", () => {
    expect(new LinearTracker({ token: null, teamKey: null }).isConfigured()).toBe(false);
    expect(new LinearTracker({ token: "t", teamKey: null }).isConfigured()).toBe(false);
    expect(new LinearTracker({ token: null, teamKey: "SHI" }).isConfigured()).toBe(false);
    expect(new LinearTracker({ token: "t", teamKey: "SHI" }).isConfigured()).toBe(true);
  });

  it("exposes binding info for the sub-tab", () => {
    const info = new LinearTracker({ token: "t", teamKey: "SHI", name: "roadmap" }).info();
    expect(info).toEqual({
      id: "linear:SHI",
      label: "roadmap",
      name: "roadmap",
      kind: "linear",
      configured: true,
      binding: { key: "SHI", name: "SHI" },
    });
  });

  it("lists issues, maps fields, and sorts by priority", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
      ((JSON.parse((init?.body as string) ?? "{}") as { query?: string }).query ?? "").includes(
        "TeamByKey",
      )
        ? jsonResponse({ data: TEAM_LOOKUP.data })
        : jsonResponse({
        data: {
          team: {
            issues: {
              nodes: [
                {
                  id: "i2",
                  identifier: "SHI-2",
                  title: "Low priority thing",
                  url: "https://linear.app/x/SHI-2",
                  description: "desc 2",
                  priority: 4,
                  priorityLabel: "Low",
                  state: { name: "Todo", type: "unstarted" },
                  assignee: { displayName: "Nik", avatarUrl: "http://a/avatar.png" },
                },
                {
                  id: "i1",
                  identifier: "SHI-1",
                  title: "Urgent thing",
                  url: "https://linear.app/x/SHI-1",
                  description: null,
                  priority: 1,
                  priorityLabel: "Urgent",
                  state: { name: "In Progress", type: "started", color: "#f2c94c" },
                  assignee: null,
                },
              ],
            },
          },
        },
      }),
    );

    const tracker = new LinearTracker({ token: "lin_api_x", teamKey: "SHI", fetchImpl });
    const { issues, complete } = await tracker.listIssues();

    expect(complete).toBe(true);
    expect(issues.map((i) => i.identifier)).toEqual(["SHI-1", "SHI-2"]);
    expect(issues[0].priority).toEqual({ level: "urgent", sortOrder: 0, label: "Urgent" });
    expect(issues[0].status).toEqual({ name: "In Progress", type: "started", color: "#f2c94c" });
    expect(issues[0].assignee).toBeUndefined();
    expect(issues[1].priority.level).toBe("low");
    expect(issues[1].assignee).toEqual({ name: "Nik", avatarUrl: "http://a/avatar.png" });
    expect(issues[1].description).toBe("desc 2");

    const [url, init] = fetchImpl.mock.calls[fetchImpl.mock.calls.length - 1];
    expect(url).toBe(LINEAR_GRAPHQL_ENDPOINT);
    expect((init?.headers as Record<string, string>).Authorization).toBe("lin_api_x");
  });

  it("throws a helpful error on 401", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}, 401));
    const tracker = new LinearTracker({ token: "bad", teamKey: "SHI", fetchImpl });
    await expect(tracker.listIssues()).rejects.toThrow(/rejected the API token/);
  });

  it("reports a RATELIMITED GraphQL error body as rate limiting, not a bare 400", async () => {
    const rateLimited = { errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] };
    const on400 = new LinearTracker({
      token: "t",
      teamKey: "SHI",
      fetchImpl: vi.fn(async () => jsonResponse(rateLimited, 400)),
    });
    await expect(on400.listIssues()).rejects.toThrow(/rate-limiting requests/);
    await expect(on400.listIssues()).rejects.toThrow(/not an auth or access failure/);

    const on200 = new LinearTracker({
      token: "t",
      teamKey: "SHI",
      fetchImpl: vi.fn(async () => jsonResponse(rateLimited, 200)),
    });
    await expect(on200.listIssues()).rejects.toThrow(/rate-limiting requests/);
  });

  it("leaves an ordinary GraphQL error and an ordinary 400 alone", async () => {
    const plain400 = new LinearTracker({
      token: "t",
      teamKey: "SHI",
      fetchImpl: vi.fn(async () => jsonResponse({ errors: [{ message: "Bad query" }] }, 400)),
    });
    await expect(plain400.listIssues()).rejects.toThrow(/Linear API returned 400/);
  });

  it("reports a 429 as rate limiting, not as a rejected token", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({}), { status: 429, headers: { "Retry-After": "120" } }),
    );
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    let message = "resolved";
    try {
      await tracker.listIssues();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/rate-limiting requests/);
    expect(message).toMatch(/2 minutes/);
    expect(message).not.toMatch(/Re-connect Linear/);
  });

  it("surfaces GraphQL errors", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ errors: [{ message: "boom" }] }));
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.listIssues()).rejects.toThrow(/boom/);
  });

  it("refuses an issue that belongs to a different team than the declared one", async () => {
    const fetchImpl = routerFetch([
      { match: "query Issue", data: { issue: issueNode({ identifier: "ENG-7", team: { key: "ENG" } }) } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.getIssue("ENG-7")).rejects.toThrow(/belongs to team `ENG`, not to `SHI`/);
  });

  it("refuses a cross-team id on a WRITE, before the mutation runs", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueId", data: { issue: { id: "uuid-eng", team: { key: "ENG" } } } },
      { match: "issueUpdate", data: { issueUpdate: { success: true, issue: issueNode() } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.addComment("ENG-7", "hi")).rejects.toThrow(/not to `SHI`/);
    const wrote = fetchImpl.mock.calls.some((c) =>
      ((JSON.parse(((c[1] as RequestInit | undefined)?.body as string) ?? "{}") as { query?: string }).query ?? "")
        .includes("AddComment"),
    );
    expect(wrote).toBe(false);
  });

  it("refuses an issue whose team the response did not carry", async () => {
    const fetchImpl = routerFetch([
      { match: "query Issue", data: { issue: issueNode({ identifier: "SHI-1", team: null }) } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.getIssue("SHI-1")).rejects.toThrow(/belongs to team `unknown`/);
  });

  it("throws when listing without configuration", async () => {
    await expect(new LinearTracker({ token: null, teamKey: null }).listIssues()).rejects.toThrow(/not configured/);
  });

  it("excludes completed + canceled by default, only canceled when includeDone", async () => {
    const fetchImpl = routerFetch([{ match: "TeamIssues", data: { team: { issues: { nodes: [] } } } }]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });

    await tracker.listIssues();
    expect(varsFor(fetchImpl, "TeamIssues").excludedTypes).toEqual(["completed", "canceled"]);

    fetchImpl.mockClear();
    await tracker.listIssues({ includeDone: true });
    expect(varsFor(fetchImpl, "TeamIssues").excludedTypes).toEqual(["canceled"]);
  });

  describe("paging (a list is not one page)", () => {
    const hundred = (page: number, make: (n: number) => unknown) =>
      Array.from({ length: 100 }, (_, i) => make(page * 100 + i + 1));

    it("follows pageInfo, so issues past the first hundred are listed", async () => {
      const fetchImpl = routerFetch([
        {
          match: "TeamIssues",
          data: cursorPages(
            3,
            (page) => (page < 2 ? hundred(page, (n) => issueNode({ id: `i${n}`, identifier: `SHI-${n}` })) : [issueNode({ id: "i201", identifier: "SHI-201" })]),
            (issues) => ({ team: { issues } }),
          ),
        },
      ]);
      const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });

      const { issues, complete } = await tracker.listIssues();

      expect(complete).toBe(true);
      expect(issues).toHaveLength(201);
      expect(issues.map((i) => i.identifier)).toContain("SHI-201");
      expect(callsMatching(fetchImpl, "TeamIssues").map((v) => v.after)).toEqual([null, "c1", "c2"]);
    });

    it("stops at the ceiling and reports the listing incomplete", async () => {
      const fetchImpl = routerFetch([
        {
          match: "TeamIssues",
          data: cursorPages(1000, (page) => hundred(page, (n) => issueNode({ id: `i${n}`, identifier: `SHI-${n}` })), (issues) => ({
            team: { issues },
          })),
        },
      ]);
      const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });

      const { issues, complete } = await tracker.listIssues();

      expect(complete).toBe(false);
      expect(issues).toHaveLength(2000);
      expect(callsMatching(fetchImpl, "TeamIssues")).toHaveLength(20);
    });

    it("stops at the read deadline and reports the listing incomplete", async () => {
      let now = 1_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const pages = cursorPages(1000, (page) => hundred(page, (n) => issueNode({ id: `i${n}`, identifier: `SHI-${n}` })), (issues) => ({
        team: { issues },
      }));
      const fetchImpl = routerFetch([
        {
          match: "TeamIssues",
          data: (variables: Record<string, unknown>, query: string) => {
            now += 50_000;
            return pages(variables, query);
          },
        },
      ]);
      const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });

      try {
        const { issues, complete } = await tracker.listIssues();
        expect(complete).toBe(false);
        expect(issues).toHaveLength(300);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it("reads a comment thread longer than one page", async () => {
      const fetchImpl = routerFetch([
        {
          match: "IssueComments",
          data: cursorPages(2, (page) => (page === 0 ? hundred(0, (n) => ({ id: `c${n}`, body: `c${n}` })) : [{ id: "c101", body: "last" }]), (comments) => ({
            issue: { team: { key: "SHI" }, comments },
          })),
        },
      ]);
      const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });

      const comments = await tracker.listComments("SHI-1");

      expect(comments).toHaveLength(101);
      expect(comments[100].body).toBe("last");
    });

    it("resolves a label and a user that sit on the second page", async () => {
      const labelPages = (fields: (n: number) => unknown) =>
        cursorPages(2, (page) => (page === 0 ? hundred(0, fields) : [{ id: "lab-zeta", name: "zeta" }]), (issueLabels) => ({ issueLabels }));
      const fetchImpl = routerFetch([
        { match: "IssueId", data: { issue: { id: "uuid-1", team: { key: "SHI" } } } },
        { match: "FindIssueLabels", data: labelPages((n) => ({ id: `lab-${n}`, name: `label-${n}` })) },
        { match: "IssueLabels", data: labelPages((n) => ({ id: `lab-${n}`, name: `label-${n}` })) },
        {
          match: "Users",
          data: cursorPages(2, (page) => (page === 0 ? hundred(0, (n) => ({ id: `u${n}`, name: `user${n}`, displayName: `User ${n}` })) : [{ id: "u-late", name: "late", displayName: "Late Joiner" }]), (users) => ({ users })),
        },
        { match: "issueUpdate", data: { issueUpdate: { success: true, issue: issueNode() } } },
      ]);
      const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });

      expect((await tracker.listLabels()).map((l) => l.name)).toContain("zeta");
      expect(await tracker.findLabel("Zeta")).toMatchObject({ id: "lab-zeta" });
      await tracker.updateIssue("SHI-1", { labels: ["zeta"] });
      expect(inputFor(fetchImpl, "IssueUpdate")).toEqual({ labelIds: ["lab-zeta"] });

      await tracker.setAssignee("SHI-1", "Late Joiner");
      const updates = callsMatching(fetchImpl, "IssueUpdate");
      expect(updates[updates.length - 1].input).toEqual({ assigneeId: "u-late" });
    });
  });

  it("resolves the declared team key to a team id once, then reuses it", async () => {
    const fetchImpl = routerFetch([{ match: "TeamIssues", data: { team: { issues: { nodes: [] } } } }]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });

    await tracker.listIssues();
    await tracker.listIssues();

    expect(varsFor(fetchImpl, "TeamByKey")).toEqual({ key: "SHI" });
    expect(varsFor(fetchImpl, "TeamIssues").teamId).toBe("team-123");
    const lookups = fetchImpl.mock.calls.filter((c) =>
      ((JSON.parse((c[1]?.body as string) ?? "{}") as { query?: string }).query ?? "").includes("TeamByKey"),
    );
    expect(lookups).toHaveLength(1);
  });

  it("fails closed when the declared team is not reachable with the credential", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ data: { teams: { nodes: [] } } }));
    const tracker = new LinearTracker({ token: "t", teamKey: "NOPE", fetchImpl });
    await expect(tracker.listIssues()).rejects.toThrow(/no team `NOPE` reachable/);
  });
});

describe("resolveLinearStateId (docs/177 status mapping)", () => {
  it("matches a native state name case-insensitively", () => {
    expect(resolveLinearStateId("in review", STATES)).toBe("s-rev");
  });

  it("matches a normalized type", () => {
    expect(resolveLinearStateId("completed", STATES)).toBe("s-done");
  });

  it("picks the earliest-by-position state when several share a type", () => {
    expect(resolveLinearStateId("started", STATES)).toBe("s-prog");
  });

  it("throws with the valid options on an unknown status", () => {
    try {
      resolveLinearStateId("frobnicate", STATES);
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(TrackerResolutionError);
      expect((err as TrackerResolutionError).kind).toBe("status");
      expect((err as TrackerResolutionError).options).toContain("In Review");
    }
  });
});

describe("LinearTracker writes (docs/177)", () => {
  it("creates a comment and returns its id for undo", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueId", data: { issue: { id: "uuid-1", team: { key: "SHI" } } } },
      { match: "commentCreate", data: { commentCreate: { success: true, comment: { id: "c1", url: "http://c", body: "hi" } } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    expect(await tracker.addComment("SHI-1", "hi")).toEqual({ id: "c1", url: "http://c", body: "hi" });
  });

  it("enriches a created comment with author + timestamp when present", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueId", data: { issue: { id: "uuid-1", team: { key: "SHI" } } } },
      {
        match: "commentCreate",
        data: {
          commentCreate: {
            success: true,
            comment: {
              id: "c2",
              url: "http://c2",
              body: "hi",
              createdAt: "2026-06-01T00:00:00.000Z",
              user: { name: "nik", displayName: "Nik", avatarUrl: "http://a" },
            },
          },
        },
      },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    expect(await tracker.addComment("SHI-1", "hi")).toEqual({
      id: "c2",
      url: "http://c2",
      body: "hi",
      createdAt: "2026-06-01T00:00:00.000Z",
      author: { name: "Nik", avatarUrl: "http://a" },
    });
  });

  it("deletes a comment", async () => {
    const fetchImpl = routerFetch([
      { match: "CommentTeam", data: { comment: { issue: { team: { key: "SHI" } } } } },
      { match: "commentDelete", data: { commentDelete: { success: true } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.deleteComment("c1")).resolves.toBeUndefined();
  });

  it("refuses to delete a comment belonging to another team", async () => {
    const fetchImpl = routerFetch([
      { match: "CommentTeam", data: { comment: { issue: { team: { key: "OPS" } } } } },
      { match: "commentDelete", data: { commentDelete: { success: true } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.deleteComment("c1")).rejects.toThrow(/belongs to team `OPS`/);
    expect(
      fetchImpl.mock.calls.some((c) => (c[1] as { body: string }).body.includes("commentDelete")),
    ).toBe(false);
  });

  it("treats a missing comment as already deleted", async () => {
    const fetchImpl = routerFetch([{ match: "CommentTeam", data: { comment: null } }]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.deleteComment("gone")).resolves.toBeUndefined();
  });

  const commentOwner = (over: Record<string, unknown> = {}) => ({
    viewer: { id: "u-shipit", displayName: "ShipIt" },
    comment: {
      id: "c1",
      body: "old text",
      user: { id: "u-shipit", displayName: "ShipIt" },
      issue: { id: "uuid-1", identifier: "SHI-1", team: { key: "SHI" } },
      ...over,
    },
  });

  const commentEditRoutes = (over: Record<string, unknown> = {}) => [
    { match: "IssueId", data: { issue: { id: "uuid-1", team: { key: "SHI" } } } },
    { match: "CommentOwner", data: commentOwner(over) },
    {
      match: "commentUpdate",
      data: { commentUpdate: { success: true, comment: { id: "c1", url: "http://c", body: "new text" } } },
    },
  ];

  it("updates a comment and returns the body it replaced (planning#88)", async () => {
    const fetchImpl = routerFetch(commentEditRoutes());
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    expect(await tracker.updateComment("SHI-1", "c1", "new text")).toEqual({
      comment: { id: "c1", url: "http://c", body: "new text" },
      previousBody: "old text",
    });
  });

  it("refuses to edit a comment on a different issue than the one named (planning#88)", async () => {
    const fetchImpl = routerFetch(
      commentEditRoutes({ issue: { id: "uuid-9", identifier: "SHI-9", team: { key: "SHI" } } }),
    );
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.updateComment("SHI-1", "c1", "new")).rejects.toThrow(/not on SHI-1.*SHI-9/s);
    expect(
      fetchImpl.mock.calls.some((c) => (c[1] as { body: string }).body.includes("commentUpdate")),
    ).toBe(false);
  });

  it("refuses to edit a comment written by someone else (planning#88)", async () => {
    const fetchImpl = routerFetch(
      commentEditRoutes({ user: { id: "u-human", displayName: "Nik Zherebtsov" } }),
    );
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.updateComment("SHI-1", "c1", "new")).rejects.toMatchObject({
      name: "TrackerPermissionError",
    });
    expect(
      fetchImpl.mock.calls.some((c) => (c[1] as { body: string }).body.includes("commentUpdate")),
    ).toBe(false);
  });

  it("refuses to edit a comment on another team's issue (docs/248-declared-issue-trackers req 17)", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueId", data: { issue: { id: "uuid-1", team: { key: "OPS" } } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.updateComment("SHI-1", "c1", "new")).rejects.toThrow(/belongs to team `OPS`/);
  });

  it("lists an issue's comments oldest-first with author + timestamp (docs/189)", async () => {
    const fetchImpl = routerFetch([
      {
        match: "IssueComments",
        data: {
          issue: {
            team: { key: "SHI" },
            comments: {
              nodes: [
                {
                  id: "c1",
                  body: "First",
                  url: "http://c1",
                  createdAt: "2026-06-01T00:00:00.000Z",
                  user: { name: "nik", displayName: "Nik", avatarUrl: "http://a" },
                },
                { id: "c2", body: "Second (no author)", url: null, createdAt: null, user: null },
              ],
            },
          },
        },
      },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    expect(await tracker.listComments("SHI-1")).toEqual([
      {
        id: "c1",
        body: "First",
        url: "http://c1",
        createdAt: "2026-06-01T00:00:00.000Z",
        author: { name: "Nik", avatarUrl: "http://a" },
      },
      { id: "c2", body: "Second (no author)" },
    ]);
  });

  it("lists the team's new comments with the author's id (docs/350-issue-event-triggers)", async () => {
    let asked: Record<string, unknown> = {};
    const fetchImpl = routerFetch([
      {
        match: "RecentComments",
        data: (variables: Record<string, unknown>) => {
          asked = variables;
          return {
            comments: {
              nodes: [
                { id: "c1", body: "Yes", createdAt: "2026-06-01T00:00:00.000Z", user: { id: "u1", displayName: "Nik" }, issue: { identifier: "SHI-4" } },
                { id: "c2", body: "On a project", createdAt: "2026-06-01T00:00:00.000Z", user: { id: "u1", displayName: "Nik" }, issue: null },
              ],
            },
          };
        },
      },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "shi", name: "roadmap", fetchImpl });
    expect(await tracker.listCommentsSince("2026-05-31T00:00:00.000Z")).toEqual({
      comments: [{
        issueId: "SHI-4",
        identifier: "roadmap#SHI-4",
        comment: { id: "c1", body: "Yes", createdAt: "2026-06-01T00:00:00.000Z", author: { name: "Nik", id: "u1" } },
      }],
      readThrough: "2026-06-01T00:00:00.000Z",
    });
    expect(asked.filter).toEqual({
      createdAt: { gte: "2026-05-31T00:00:00.000Z" },
      issue: { team: { key: { eq: "SHI" } } },
    });
  });

  it("reads on past the page ceiling, so a long downtime loses no comment (docs/350-issue-event-triggers req 17)", async () => {
    const start = Date.parse("2026-06-01T00:00:00.000Z");
    const total = 10_150;
    const all = Array.from({ length: total }, (_, i) => ({
      id: `c${total - i}`, body: "x", createdAt: new Date(start + (total - i) * 1000).toISOString(),
      user: { id: "u1", displayName: "Nik" }, issue: { identifier: "SHI-4" },
    }));
    const fetchImpl = routerFetch([{
      match: "RecentComments",
      data: ({ filter, after }: { filter: { createdAt: { lte?: string } }; after: string | null }) => {
        const { lte } = filter.createdAt;
        const matching = lte ? all.filter((c) => c.createdAt <= lte) : all;
        const from = Number(after ?? 0);
        const hasNextPage = from + 100 < matching.length;
        return { comments: { nodes: matching.slice(from, from + 100), pageInfo: { hasNextPage, endCursor: hasNextPage ? String(from + 100) : null } } };
      },
    }]);
    const read = await new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl }).listCommentsSince("2026-05-31T00:00:00.000Z");
    expect(new Set(read.comments.map((c) => c.comment.id)).size).toBe(total);
    expect(read.readThrough).toBe(all[0].createdAt);
  });

  describe("label and status changes (docs/350-issue-event-triggers reqs 35-38)", () => {
    const T = (minute: number) => `2026-06-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
    const me = { id: "u1", displayName: "Nik" };
    const entry = (id: string, minute: number, over: Record<string, unknown>) => ({
      id, createdAt: T(minute), updatedAt: T(minute), actor: me, botActor: null, ...over,
    });
    const changed = (over: Record<string, unknown>) => ({
      id: "uuid-4", identifier: "SHI-4", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: T(9), creator: { id: "u2", displayName: "Ann" },
      state: { name: "Doing" }, labels: { nodes: [] }, history: { nodes: [] }, ...over,
    });
    const read = async (issue: unknown, more: unknown[] = [], since = T(2)) => {
      const fetchImpl = routerFetch([
        { match: "RecentChanges", data: { issues: { nodes: [issue] } } },
        { match: "IssueHistory", data: { issue: { history: { nodes: more } } } },
      ]);
      return new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl }).listChangesSince(since, { labels: true, statuses: true });
    };

    it("lists them with who made them, and names nobody for an automation", async () => {
      const { changes, readThrough } = await read(changed({ history: { nodes: [
        entry("h3", 8, { fromState: { name: "Todo" }, toState: { name: "Doing" }, botActor: { type: "github" } }),
        entry("h2", 7, { addedLabels: [{ name: "agent" }, { name: "bug" }], removedLabels: [{ name: "idea" }] }),
        entry("h1", 1, { addedLabels: [{ name: "old" }] }),
      ] } }));
      expect(changes.map((c) => [c.id, c.issueId, c.event, c.actor?.name])).toEqual([
        ["h3:Doing", "SHI-4", { kind: "status", status: "Doing" }, undefined],
        ["h2:added:agent", "SHI-4", { kind: "label", label: "agent", change: "added" }, "Nik"],
        ["h2:added:bug", "SHI-4", { kind: "label", label: "bug", change: "added" }, "Nik"],
        ["h2:removed:idea", "SHI-4", { kind: "label", label: "idea", change: "removed" }, "Nik"],
      ]);
      expect(readThrough).toBe(T(9));
    });

    it("works out the labels and the status that a new issue was created with (req 38)", async () => {
      const { changes } = await read(changed({
        createdAt: T(3),
        labels: { nodes: [{ name: "agent" }, { name: "bug" }] },
        history: { nodes: [
          entry("h2", 8, { fromState: { name: "Todo" }, toState: { name: "Doing" } }),
          entry("h1", 7, { addedLabels: [{ name: "bug" }], removedLabels: [{ name: "idea" }] }),
        ] },
      }));
      expect(changes.filter((c) => c.id.startsWith("created")).map((c) => [c.event, c.actor?.name])).toEqual([
        [{ kind: "label", label: "agent", change: "added" }, "Ann"],
        [{ kind: "label", label: "idea", change: "added" }, "Ann"],
        [{ kind: "status", status: "Todo" }, "Ann"],
      ]);
    });

    it("reads the rest of a long history", async () => {
      const { changes } = await read(
        changed({ history: { nodes: [entry("h2", 8, { addedLabels: [{ name: "b" }] })], pageInfo: { hasNextPage: true, endCursor: "c" } } }),
        [entry("h1", 7, { addedLabels: [{ name: "a" }] })],
      );
      expect(changes.map((c) => c.id)).toEqual(["h2:added:b", "h1:added:a"]);
    });
  });

  it("resolves an account to its user id", async () => {
    const fetchImpl = routerFetch([
      { match: "ViewerAccount", data: { viewer: { id: "u1", displayName: "Nik" } } },
      { match: "query Users", data: { users: { nodes: [{ id: "u2", name: "Ann Lee", displayName: "ann", email: "ann@x.y" }] } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    expect(await tracker.resolveAccount("me")).toEqual({ id: "u1", name: "Nik" });
    expect(await tracker.resolveAccount("Ann Lee")).toEqual({ id: "u2", name: "ann" });
    await expect(tracker.resolveAccount("bob")).rejects.toThrow(/No Linear user matches "bob"/);
  });

  it("throws listComments when no token is configured", async () => {
    await expect(new LinearTracker({ token: null, teamKey: "SHI" }).listComments("SHI-1")).rejects.toThrow(
      /not configured/,
    );
  });

  it("creates an issue against the bound team (docs/187)", async () => {
    const fetchImpl = routerFetch([
      { match: "issueCreate", data: { issueCreate: { success: true, issue: issueNode({ identifier: "SHI-9", title: "New doc" }) } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    const issue = await tracker.createIssue({ title: "New doc", body: "tracks docs/187" });
    expect(issue.identifier).toBe("SHI-9");
    const input = inputFor(fetchImpl, "IssueCreate");
    expect(input).toEqual({ teamId: "team-123", title: "New doc", description: "tracks docs/187" });
  });

  it("returns a slug-free issue URL on create (no title leak)", async () => {
    const fetchImpl = routerFetch([
      {
        match: "issueCreate",
        data: {
          issueCreate: {
            success: true,
            issue: issueNode({
              identifier: "SHI-9",
              title: "Redesign the secret auth flow",
              url: "https://linear.app/shipit/issue/SHI-9/redesign-the-secret-auth-flow",
            }),
          },
        },
      },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    const issue = await tracker.createIssue({ title: "Redesign the secret auth flow", body: "" });
    expect(issue.url).toBe("https://linear.app/shipit/issue/SHI-9");
  });

  it("throws creating an issue without a team binding", async () => {
    const tracker = new LinearTracker({ token: "t", teamKey: null });
    await expect(tracker.createIssue({ title: "x", body: "" })).rejects.toThrow(/missing declared team/);
  });

  it("creates with resolved labelIds and a mapped priority (planning#94)", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueLabels", data: { issueLabels: { nodes: [{ id: "lab-sec", name: "security" }, { id: "lab-be", name: "backend" }] } } },
      { match: "issueCreate", data: { issueCreate: { success: true, issue: issueNode({ identifier: "SHI-9" }) } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await tracker.createIssue({ title: "New", body: "", labels: ["security"], priority: "high" });
    const input = JSON.parse(
      fetchImpl.mock.calls.find(([, i]) => ((JSON.parse((i?.body as string) ?? "{}").query as string) ?? "").includes("issueCreate"))![1]?.body as string,
    ).variables.input;
    expect(input).toMatchObject({ teamId: "team-123", title: "New", labelIds: ["lab-sec"], priority: 2 });
  });

  it("rejects an unknown label with the candidate list (no create) (planning#94)", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueLabels", data: { issueLabels: { nodes: [{ id: "lab-sec", name: "security" }] } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.createIssue({ title: "New", body: "", labels: ["nope"] })).rejects.toMatchObject({
      kind: "label",
      options: ["security"],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("creates a sub-issue with a resolved parentId (planning#208)", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueId", data: { issue: { id: "uuid-parent", team: { key: "SHI" } } } },
      { match: "issueCreate", data: { issueCreate: { success: true, issue: issueNode({ identifier: "SHI-9" }) } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await tracker.createIssue({ title: "Child", body: "", parent: "SHI-204" });
    const input = JSON.parse(
      fetchImpl.mock.calls.find(([, i]) => ((JSON.parse((i?.body as string) ?? "{}").query as string) ?? "").includes("issueCreate"))![1]?.body as string,
    ).variables.input;
    expect(input).toMatchObject({ teamId: "team-123", title: "Child", parentId: "uuid-parent" });
  });

  it("reparents via issueUpdate with a resolved parentId (planning#208)", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueId", data: { issue: { id: "uuid-1", team: { key: "SHI" } } } },
      { match: "issueUpdate", data: { issueUpdate: { success: true, issue: issueNode() } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await tracker.updateIssue("SHI-1", { parent: "SHI-204" });
    const input = JSON.parse((fetchImpl.mock.calls.at(-1)![1]?.body as string)).variables.input;
    expect(input).toEqual({ parentId: "uuid-1" });
  });

  it("detaches a sub-issue with parentId: null on --parent none (planning#208)", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueId", data: { issue: { id: "uuid-1", team: { key: "SHI" } } } },
      { match: "issueUpdate", data: { issueUpdate: { success: true, issue: issueNode() } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await tracker.updateIssue("SHI-1", { parent: null });
    const input = inputFor(fetchImpl, "IssueUpdate");
    expect(input).toEqual({ parentId: null });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("surfaces labels with their colors on a read (planning#94 + foundation)", async () => {
    const fetchImpl = routerFetch([
      {
        match: "query Issue",
        data: {
          issue: issueNode({
            labels: { nodes: [{ name: "security", color: "#d73a4a" }, { name: "backend" }] },
          }),
        },
      },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    const issue = await tracker.getIssue("SHI-1");
    expect(issue?.labels).toEqual([{ name: "security", color: "#d73a4a" }, { name: "backend" }]);
  });

  it("listLabels returns the workspace labels with their colors", async () => {
    const fetchImpl = routerFetch([
      {
        match: "query IssueLabels",
        data: {
          issueLabels: {
            nodes: [
              { name: "security", color: "#d73a4a" },
              { name: "backend", color: "#0e8a16" },
              { name: "no-color" },
            ],
          },
        },
      },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    expect(await tracker.listLabels()).toEqual([
      { name: "security", color: "#d73a4a" },
      { name: "backend", color: "#0e8a16" },
      { name: "no-color" },
    ]);
  });

  it("creates a team-scoped label and returns its id for undo (planning#232)", async () => {
    const fetchImpl = routerFetch([
      {
        match: "issueLabelCreate",
        data: { issueLabelCreate: { success: true, issueLabel: { id: "lbl-1", name: "t3code", color: "#0ea5e9" } } },
      },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    const label = await tracker.createLabel({ name: "t3code", color: "0ea5e9", description: "T3 code area" });
    expect(label).toEqual({ id: "lbl-1", name: "t3code", color: "#0ea5e9" });
    const input = inputFor(fetchImpl, "LabelCreate");
    expect(input).toEqual({ teamId: "team-123", name: "t3code", color: "#0ea5e9", description: "T3 code area" });
  });

  it("throws creating a label without a team binding (planning#232)", async () => {
    const tracker = new LinearTracker({ token: "t", teamKey: null, fetchImpl: routerFetch([]) });
    await expect(tracker.createLabel({ name: "x" })).rejects.toThrow(/missing declared team/);
  });

  it("finds a label by name case-insensitively, preferring the declared team (planning#88)", async () => {
    const fetchImpl = routerFetch([
      {
        match: "FindIssueLabels",
        data: {
          issueLabels: {
            nodes: [
              { id: "lbl-other", name: "Bug", color: "#111111", team: { key: "OPS" } },
              { id: "lbl-ours", name: "bug", color: "#d73a4a", description: "Broken", team: { key: "SHI" } },
            ],
          },
        },
      },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    expect(await tracker.findLabel("BUG")).toEqual({
      id: "lbl-ours",
      name: "bug",
      color: "#d73a4a",
      description: "Broken",
    });
  });

  it("returns null for a label the workspace doesn't have (planning#88)", async () => {
    const fetchImpl = routerFetch([{ match: "FindIssueLabels", data: { issueLabels: { nodes: [] } } }]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    expect(await tracker.findLabel("nope")).toBeNull();
  });

  it("updates a label's name/color via issueLabelUpdate (planning#88)", async () => {
    const fetchImpl = routerFetch([
      { match: "LabelOwner", data: { issueLabel: { team: { key: "SHI" } } } },
      {
        match: "issueLabelUpdate",
        data: { issueLabelUpdate: { success: true, issueLabel: { id: "lbl-1", name: "Bug", color: "#d73a4a" } } },
      },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    expect(await tracker.updateLabel("lbl-1", { name: "Bug", color: "d73a4a" })).toEqual({
      id: "lbl-1",
      name: "Bug",
      color: "#d73a4a",
    });
    expect(inputFor(fetchImpl, "LabelUpdate")).toEqual({ name: "Bug", color: "#d73a4a" });
  });

  it("refuses to edit a label belonging to another team (planning#88)", async () => {
    const fetchImpl = routerFetch([{ match: "LabelOwner", data: { issueLabel: { team: { key: "OPS" } } } }]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.updateLabel("lbl-other", { color: "#000000" })).rejects.toThrow(/not to `SHI`/);
    for (const call of fetchImpl.mock.calls) {
      expect(JSON.parse(call[1]?.body as string).query).not.toContain("issueLabelUpdate");
    }
  });

  it("edits a workspace-level label (no team) without refusing (planning#88)", async () => {
    const fetchImpl = routerFetch([
      { match: "LabelOwner", data: { issueLabel: { team: null } } },
      {
        match: "issueLabelUpdate",
        data: { issueLabelUpdate: { success: true, issueLabel: { id: "lbl-w", name: "Feature", color: "#8b5cf6" } } },
      },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.updateLabel("lbl-w", { color: "#8b5cf6" })).resolves.toMatchObject({ name: "Feature" });
  });

  it("deletes an unused label on undo (planning#232)", async () => {
    const fetchImpl = routerFetch([
      { match: "LabelUsage", data: { issueLabel: { issues: { nodes: [] } } } },
      { match: "issueLabelDelete", data: { issueLabelDelete: { success: true } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await tracker.deleteUnusedLabel("lbl-1", "t3code");
    const deleteCall = fetchImpl.mock.calls.find((c) =>
      (JSON.parse(c[1]?.body as string).query as string).includes("issueLabelDelete"),
    );
    expect(deleteCall).toBeDefined();
  });

  it("refuses to delete a label that issues now carry, naming a carrier (planning#232)", async () => {
    const fetchImpl = routerFetch([
      { match: "LabelUsage", data: { issueLabel: { issues: { nodes: [{ identifier: "SHI-9" }] } } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.deleteUnusedLabel("lbl-1", "t3code")).rejects.toThrow(/in use.*SHI-9/);
    for (const call of fetchImpl.mock.calls) {
      expect(JSON.parse(call[1]?.body as string).query).not.toContain("issueLabelDelete");
    }
  });

  it("treats an already-deleted label as an idempotent undo no-op (planning#232)", async () => {
    const fetchImpl = routerFetch([{ match: "LabelUsage", data: { issueLabel: null } }]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.deleteUnusedLabel("lbl-gone", "old")).resolves.toBeUndefined();
  });

  it("edits title/description via issueUpdate", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueId", data: { issue: { id: "uuid-1", team: { key: "SHI" } } } },
      { match: "issueUpdate", data: { issueUpdate: { success: true, issue: issueNode({ title: "New" }) } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    const issue = await tracker.updateIssue("SHI-1", { title: "New", description: "d2" });
    expect(issue.title).toBe("New");
    const input = inputFor(fetchImpl, "IssueUpdate");
    expect(input).toEqual({ title: "New", description: "d2" });
  });

  it("sets status by normalized type → resolved stateId", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueStates", data: { issue: { id: "uuid-1", team: { key: "SHI", states: { nodes: STATES } } } } },
      { match: "issueUpdate", data: { issueUpdate: { success: true, issue: issueNode() } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await tracker.setStatus("SHI-1", "completed");
    const input = inputFor(fetchImpl, "IssueUpdate");
    expect(input).toEqual({ stateId: "s-done" });
  });

  it("rejects an unknown status with the valid options (no write)", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueStates", data: { issue: { id: "uuid-1", team: { key: "SHI", states: { nodes: STATES } } } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.setStatus("SHI-1", "frobnicate")).rejects.toThrow(TrackerResolutionError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("resolves assignee `me` to the viewer id", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueId", data: { issue: { id: "uuid-1", team: { key: "SHI" } } } },
      { match: "Viewer", data: { viewer: { id: "me-id" } } },
      { match: "issueUpdate", data: { issueUpdate: { success: true, issue: issueNode() } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await tracker.setAssignee("SHI-1", "me");
    const input = inputFor(fetchImpl, "IssueUpdate");
    expect(input).toEqual({ assigneeId: "me-id" });
  });

  it("resolves assignee by display name to an assigneeId", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueId", data: { issue: { id: "uuid-1", team: { key: "SHI" } } } },
      { match: "Users", data: { users: { nodes: [{ id: "u9", name: "nik", displayName: "Nik Z", email: "n@x" }] } } },
      { match: "issueUpdate", data: { issueUpdate: { success: true, issue: issueNode() } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await tracker.setAssignee("SHI-1", "Nik Z");
    const input = inputFor(fetchImpl, "IssueUpdate");
    expect(input).toEqual({ assigneeId: "u9" });
  });

  it("returns candidates when an assignee name has no match", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueId", data: { issue: { id: "uuid-1", team: { key: "SHI" } } } },
      { match: "Users", data: { users: { nodes: [{ id: "u9", name: "nik", displayName: "Nik Z", email: "n@x" }] } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await expect(tracker.setAssignee("SHI-1", "Nobody")).rejects.toMatchObject({
      kind: "assignee",
      options: ["Nik Z"],
    });
  });

  it("unassigns with null (no name resolution)", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueId", data: { issue: { id: "uuid-1", team: { key: "SHI" } } } },
      { match: "issueUpdate", data: { issueUpdate: { success: true, issue: issueNode() } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await tracker.setAssignee("SHI-1", null);
    const input = inputFor(fetchImpl, "IssueUpdate");
    expect(input).toEqual({ assigneeId: null });
  });

  it("assigns a raw internal id verbatim (undo replay — no resolution)", async () => {
    const fetchImpl = routerFetch([
      { match: "IssueId", data: { issue: { id: "uuid-1", team: { key: "SHI" } } } },
      { match: "issueUpdate", data: { issueUpdate: { success: true, issue: issueNode() } } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    await tracker.setAssignee("SHI-1", "raw-uuid-7", { raw: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const input = inputFor(fetchImpl, "IssueUpdate");
    expect(input).toEqual({ assigneeId: "raw-uuid-7" });
  });

  it("getIssue surfaces assigneeId and availableStatuses for the agent", async () => {
    const fetchImpl = routerFetch([
      { match: "query Issue", data: { issue: issueNode({ team: { key: "SHI", states: { nodes: STATES } } }) } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    const issue = await tracker.getIssue("SHI-1");
    expect(issue?.assigneeId).toBe("u1");
    expect(issue?.availableStatuses?.map((s) => s.name)).toContain("In Review");
  });

  it("getIssue selects and surfaces the issue's createdAt (docs/247-shipit-private-planning req 9)", async () => {
    const fetchImpl = routerFetch([
      { match: "query Issue", data: { issue: issueNode({ createdAt: "2025-11-02T09:15:00.000Z" }) } },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    const issue = await tracker.getIssue("SHI-1");
    expect(issue?.createdAt).toBe("2025-11-02T09:15:00.000Z");
    const queries = fetchImpl.mock.calls.map(
      (c) =>
        (JSON.parse(((c[1] as RequestInit | undefined)?.body as string) || "{}") as { query?: string }).query ?? "",
    );
    expect(queries.find((q) => q.includes("query Issue"))).toContain("createdAt");
  });

  it("omits createdAt when the tracker returns none", async () => {
    const fetchImpl = routerFetch([{ match: "query Issue", data: { issue: issueNode() } }]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    expect(await tracker.getIssue("SHI-1")).not.toHaveProperty("createdAt");
  });

  it("listStatuses returns the team's workflow states in board order (docs/191)", async () => {
    const fetchImpl = routerFetch([
      {
        match: "TeamStates",
        data: {
          team: {
            states: {
              nodes: [
                { id: "s-done", name: "Done", type: "completed", position: 3 },
                { id: "s-todo", name: "Todo", type: "unstarted", position: 0 },
              ],
            },
          },
        },
      },
    ]);
    const tracker = new LinearTracker({ token: "t", teamKey: "SHI", fetchImpl });
    expect(await tracker.listStatuses()).toEqual([
      { name: "Todo", type: "unstarted" },
      { name: "Done", type: "completed" },
    ]);
  });

  it("listStatuses throws when unconfigured", async () => {
    await expect(new LinearTracker({ token: null, teamKey: null }).listStatuses()).rejects.toThrow();
  });
});

describe("resolveLinearPriority (planning#94)", () => {
  it("maps normalized levels to Linear's numeric field", () => {
    expect(resolveLinearPriority("urgent")).toBe(1);
    expect(resolveLinearPriority("high")).toBe(2);
    expect(resolveLinearPriority("medium")).toBe(3);
    expect(resolveLinearPriority("low")).toBe(4);
    expect(resolveLinearPriority("none")).toBe(0);
  });

  it("accepts native names case-insensitively (incl. 'No priority')", () => {
    expect(resolveLinearPriority("High")).toBe(2);
    expect(resolveLinearPriority("No priority")).toBe(0);
  });

  it("throws with the valid options on an unknown priority", () => {
    try {
      resolveLinearPriority("frobnicate");
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(TrackerResolutionError);
      expect((err as TrackerResolutionError).kind).toBe("priority");
      expect((err as TrackerResolutionError).options).toContain("high");
    }
  });
});

describe("stripLinearUrlSlug", () => {
  it("strips a title slug, keeping …/issue/<IDENTIFIER>", () => {
    expect(stripLinearUrlSlug("https://linear.app/shipit/issue/SHI-28/redesign-the-auth-flow")).toBe(
      "https://linear.app/shipit/issue/SHI-28",
    );
  });

  it("leaves an already slug-free URL unchanged", () => {
    expect(stripLinearUrlSlug("https://linear.app/shipit/issue/SHI-28")).toBe(
      "https://linear.app/shipit/issue/SHI-28",
    );
  });

  it("drops a trailing slash but keeps the identifier", () => {
    expect(stripLinearUrlSlug("https://linear.app/shipit/issue/SHI-28/")).toBe(
      "https://linear.app/shipit/issue/SHI-28",
    );
  });

  it("returns a non-matching URL untouched", () => {
    expect(stripLinearUrlSlug("https://example.com/whatever")).toBe("https://example.com/whatever");
    expect(stripLinearUrlSlug("https://linear.app/shipit/team/SHI/all")).toBe(
      "https://linear.app/shipit/team/SHI/all",
    );
  });
});

describe("listLinearTeams", () => {
  it("returns the workspace teams", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ data: { teams: { nodes: [{ id: "team-123", key: "SHI", name: "ShipIt" }, { id: "t2", key: "ENG", name: "Engineering" }] } } }),
    );
    const teams = await listLinearTeams("tok", fetchImpl);
    expect(teams).toEqual([{ id: "team-123", key: "SHI", name: "ShipIt" }, { id: "t2", key: "ENG", name: "Engineering" }]);
  });
});
