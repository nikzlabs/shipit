import { afterAll, describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CredentialStore } from "../credential-store.js";
import type { GitHubTrackerContext } from "../trackers/index.js";
import type { IssueWriteOutcome } from "./issues.js";
import {
  createIssueForTracker,
  getIssueForTracker,
  setIssueStatusForTracker,
  undoIssueWrite,
  updateIssueForTracker,
} from "./issues.js";
import type { LinkRequest, RelationRequest } from "./issue-relations.js";

const CTX: GitHubTrackerContext = {
  token: "ghp_test",
  repo: { owner: "octocat", repo: "app" },
  declared: [
    { kind: "linear", name: "roadmap", team: "SHI" },
    { kind: "linear", name: "ops", team: "OPS" },
    { kind: "github", name: "planning", owner: "octocat", repo: "planning" },
  ],
};

const credentialsDir = fs.mkdtempSync(path.join(os.tmpdir(), "iss-rel-"));
const credentials = new CredentialStore(credentialsDir);
credentials.setLinearToken("lin_test");
const store = (): CredentialStore => credentials;
afterAll(() => fs.rmSync(credentialsDir, { recursive: true, force: true }));

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const add = (type: RelationRequest["type"], tracker: string, id: string): RelationRequest => ({ op: "add", type, tracker, id });
const remove = (type: RelationRequest["type"], tracker: string, id: string): RelationRequest => ({ op: "remove", type, tracker, id });

interface LinearRow { id: string; type: string; from: string; to: string }

/** Holds state like Linear does, including that a new relation replaces the pair's old one. */
class FakeLinear {
  relations: LinearRow[] = [];
  links: { id: string; issue: string; url: string; title: string }[] = [];
  mutations: string[] = [];
  failOn: string | null = null;
  refuseView = false;
  requests: string[] = [];
  storedUrl = (url: string): string => url;
  private next = 1;

  private issue(key: string) {
    return {
      id: `uuid-${key}`,
      identifier: key,
      title: `Title of ${key}`,
      url: `https://linear.app/x/issue/${key}/slug`,
      priority: 0,
      state: { name: "In Progress", type: "started" },
      team: { key: key.split("-")[0], states: { nodes: [{ id: "s", name: "Canceled", type: "canceled" }] } },
    };
  }

  relate(type: string, from: string, to: string): void {
    this.relations = this.relations.filter(
      (r) => !(r.from === from && r.to === to) && !(r.from === to && r.to === from),
    );
    this.relations.push({ id: `rel-${this.next++}`, type, from, to });
  }

  fetch = (async (_url: string, init: { body: string }) => {
    const { query, variables: v } = JSON.parse(init.body) as { query: string; variables: Record<string, any> };
    this.requests.push(/(?:query|mutation) (\w+)/.exec(query)?.[1] ?? query);
    const key = String(v.id ?? v.issueId ?? "").replace(/^uuid-/, "");
    const mutation = /mutation (\w+)/.exec(query)?.[1];
    if (mutation) {
      if (this.failOn === mutation) return json({ errors: [{ message: "Linear is down" }] });
      this.mutations.push(mutation);
    }
    const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
    if (query.includes("TeamByKey")) return json({ data: { teams: { nodes: [{ id: "team", key: v.key }] } } });
    if (query.includes("query Issue_relations")) {
      const nodes = this.relations.filter((r) => r.from === key).slice(Number(v.after ?? 0)).map((r) => ({ id: r.id, type: r.type, other: this.issue(r.to) }));
      return json({ data: { issue: { connection: page(nodes) } } });
    }
    if (query.includes("query Issue_inverseRelations")) {
      const nodes = this.relations.filter((r) => r.to === key).map((r) => ({ id: r.id, type: r.type, other: this.issue(r.from) }));
      return json({ data: { issue: { connection: page(nodes) } } });
    }
    if (query.includes("query IssueView")) {
      if (this.refuseView) return json({ errors: [{ message: "relations are off" }] });
      const row = (r: LinearRow, other: string) => ({ id: r.id, type: r.type, other: this.issue(other) });
      const first = (nodes: unknown[]) => ({ nodes: nodes.slice(0, 50), pageInfo: { hasNextPage: nodes.length > 50, endCursor: "50" } });
      return json({
        data: {
          issue: {
            ...this.issue(key),
            relations: first(this.relations.filter((r) => r.from === key).map((r) => row(r, r.to))),
            inverseRelations: first(this.relations.filter((r) => r.to === key).map((r) => row(r, r.from))),
            attachments: first(this.links.filter((l) => l.issue === key)),
            ...(query.includes("comments(") ? { comments: page([{ id: "c1", body: "hello" }]) } : {}),
          },
        },
      });
    }
    if (query.includes("query IssueLinks")) {
      return json({ data: { issue: { ...this.issue(key), attachments: page(this.links.filter((l) => l.issue === key)) } } });
    }
    if (mutation === "RelationCreate") {
      this.relate(v.input.type, v.input.issueId.replace("uuid-", ""), v.input.relatedIssueId.replace("uuid-", ""));
      return json({ data: { issueRelationCreate: { success: true } } });
    }
    if (mutation === "RelationDelete") {
      this.relations = this.relations.filter((r) => r.id !== v.id);
      return json({ data: { issueRelationDelete: { success: true } } });
    }
    if (mutation === "LinkUrl") {
      const link = { id: `link-${this.next++}`, issue: key, url: this.storedUrl(v.url), title: v.title };
      this.links.push(link);
      return json({ data: { attachmentLinkURL: { success: true, attachment: link } } });
    }
    if (mutation === "LinkDelete") {
      this.links = this.links.filter((l) => l.id !== v.id);
      return json({ data: { attachmentDelete: { success: true } } });
    }
    if (mutation === "IssueCreate") return json({ data: { issueCreate: { success: true, issue: this.issue("SHI-50") } } });
    if (mutation === "IssueUpdate") return json({ data: { issueUpdate: { success: true, issue: this.issue(key) } } });
    if (query.includes("query IssueStates")) {
      return json({ data: { issue: { id: `uuid-${key}`, team: { key: "SHI", states: { nodes: [{ id: "s", name: "Canceled", type: "canceled" }] } } } } });
    }
    return json({ data: { issue: this.issue(key) } });
  }) as unknown as typeof fetch;

  pairs(): string[] {
    return this.relations.map((r) => `${r.from} ${r.type} ${r.to}`);
  }
}

function edit(
  linear: FakeLinear,
  relations: RelationRequest[],
  links: LinkRequest[] = [],
  patch: { title?: string } = {},
): Promise<IssueWriteOutcome> {
  return updateIssueForTracker(store(), "linear:SHI", "SHI-1", patch, linear.fetch, CTX, { linkRequests: { relations, links } });
}

const undo = (outcome: IssueWriteOutcome, fetchImpl: typeof fetch, tracker = "linear:SHI", ctx = CTX) =>
  undoIssueWrite(store(), { tracker: tracker as "linear:SHI", issueId: outcome.issue.id, undo: outcome.undo }, fetchImpl, ctx);

describe("issue relations on Linear", () => {
  it("adds all three relations, across two declared teams, and Undo removes them", async () => {
    const linear = new FakeLinear();
    const outcome = await edit(linear, [
      add("blocks", "linear:SHI", "SHI-2"),
      add("blocked_by", "linear:OPS", "OPS-3"),
      add("related", "linear:SHI", "SHI-4"),
    ]);
    expect(linear.pairs()).toEqual(["SHI-1 blocks SHI-2", "OPS-3 blocks SHI-1", "SHI-1 related SHI-4"]);
    expect(linear.mutations).not.toContain("IssueUpdate");
    expect(outcome.content?.attrs).toBe("blocks roadmap#SHI-2 · blocked by ops#OPS-3 · related to roadmap#SHI-4");

    await undo(outcome, linear.fetch);
    expect(linear.pairs()).toEqual([]);
  });

  it("removes a relation that the other issue owns, and Undo puts it back", async () => {
    const linear = new FakeLinear();
    linear.relate("blocks", "OPS-3", "SHI-1");
    const outcome = await edit(linear, [remove("blocked_by", "linear:OPS", "OPS-3")]);
    expect(linear.pairs()).toEqual([]);
    await undo(outcome, linear.fetch);
    expect(linear.pairs()).toEqual(["OPS-3 blocks SHI-1"]);
  });

  it("refuses a second relation on a pair, names the first, and writes nothing", async () => {
    const linear = new FakeLinear();
    linear.relate("blocks", "SHI-1", "SHI-2");
    await expect(edit(linear, [add("related", "linear:SHI", "SHI-2")], [], { title: "New" })).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/roadmap#SHI-1 blocks roadmap#SHI-2.*--remove-blocks roadmap#SHI-2/),
    });
    expect(linear.mutations).toEqual([]);
  });

  it("swaps a relation in one command, and Undo restores the old one", async () => {
    const linear = new FakeLinear();
    linear.relate("blocks", "SHI-1", "SHI-2");
    const outcome = await edit(linear, [add("related", "linear:SHI", "SHI-2"), remove("blocks", "linear:SHI", "SHI-2")]);
    expect(linear.pairs()).toEqual(["SHI-1 related SHI-2"]);
    await undo(outcome, linear.fetch);
    expect(linear.pairs()).toEqual(["SHI-1 blocks SHI-2"]);
  });

  it("does not replace a duplicate mark, and offers no flag that cannot remove it", async () => {
    const linear = new FakeLinear();
    linear.relate("duplicate", "SHI-1", "SHI-2");
    await expect(edit(linear, [add("blocks", "linear:SHI", "SHI-2")])).rejects.toMatchObject({
      statusCode: 409,
      message: expect.not.stringContaining("--remove-"),
    });
  });

  it("Undo refuses to replace a relation that was made after the write", async () => {
    const linear = new FakeLinear();
    linear.relate("blocks", "SHI-1", "SHI-2");
    const outcome = await edit(linear, [remove("blocks", "linear:SHI", "SHI-2")]);
    linear.relate("related", "SHI-1", "SHI-2");
    await expect(undo(outcome, linear.fetch)).rejects.toMatchObject({ statusCode: 409 });
    expect(linear.pairs()).toEqual(["SHI-1 related SHI-2"]);
  });

  it("undoing two cards in a row, newest first, leaves nothing behind", async () => {
    const linear = new FakeLinear();
    const doc: LinkRequest = { op: "add", url: "https://x.test/d", title: "Doc" };
    const added = await edit(linear, [add("blocks", "linear:SHI", "SHI-2")], [doc]);
    const swapped = await edit(
      linear,
      [remove("blocks", "linear:SHI", "SHI-2"), add("related", "linear:SHI", "SHI-2")],
      [{ op: "remove", url: doc.url }],
    );
    await undo(swapped, linear.fetch);
    expect(linear.pairs()).toEqual(["SHI-1 blocks SHI-2"]);
    expect(linear.links).toHaveLength(1);
    await undo(added, linear.fetch);
    expect(linear.pairs()).toEqual([]);
    expect(linear.links).toEqual([]);
  });

  it("a failed Undo has not touched the title, so a retry cannot overwrite a newer one", async () => {
    const linear = new FakeLinear();
    const outcome = await edit(linear, [add("blocks", "linear:SHI", "SHI-2")], [], { title: "New" });
    linear.mutations = [];
    linear.failOn = "RelationDelete";
    await expect(undo(outcome, linear.fetch)).rejects.toThrow("Linear is down");
    expect(linear.mutations).toEqual([]);
  });

  it("Undo works after the other team's declaration is removed, but not after its name moved", async () => {
    const linear = new FakeLinear();
    const outcome = await edit(linear, [add("blocks", "linear:OPS", "OPS-3")]);
    const [roadmap, ops, planning] = CTX.declared!;
    const moved = { ...CTX, declared: [roadmap, { ...ops, team: "NEW" } as typeof ops, planning] };
    await expect(undo(outcome, linear.fetch, "linear:SHI", moved)).rejects.toMatchObject({ statusCode: 409 });
    expect(linear.pairs()).toHaveLength(1);
    await undo(outcome, linear.fetch, "linear:SHI", { ...CTX, declared: [roadmap, planning] });
    expect(linear.pairs()).toEqual([]);
  });

  it("refuses two relations to one issue in the same command", async () => {
    const linear = new FakeLinear();
    await expect(
      edit(linear, [add("blocks", "linear:SHI", "SHI-2"), add("related", "linear:SHI", "SHI-2")]),
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(linear.mutations).toEqual([]);
  });

  it("refuses an undeclared team, a missing relation, itself, and another service", async () => {
    const linear = new FakeLinear();
    await expect(edit(linear, [add("blocks", "linear:SEC", "SEC-1")])).rejects.toMatchObject({
      statusCode: 404,
      message: expect.stringContaining("linear:SEC"),
    });
    await expect(edit(linear, [remove("blocks", "linear:SHI", "SHI-2")])).rejects.toMatchObject({ statusCode: 404 });
    await expect(edit(linear, [add("related", "linear:SHI", "SHI-1")])).rejects.toMatchObject({ statusCode: 422 });
    await expect(edit(linear, [add("related", "github:octocat/planning", "5")])).rejects.toMatchObject({
      statusCode: 422,
      message: expect.stringContaining("same service"),
    });
    expect(linear.mutations).toEqual([]);
  });

  it("says when there is nothing to change", async () => {
    const linear = new FakeLinear();
    linear.relate("related", "SHI-2", "SHI-1");
    await expect(edit(linear, [add("related", "linear:SHI", "SHI-2")])).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("Nothing to change"),
    });
  });

  it("reports what a half-finished edit did, and Undo covers exactly that part", async () => {
    const linear = new FakeLinear();
    linear.failOn = "LinkUrl";
    const outcome = await edit(linear, [add("blocks", "linear:SHI", "SHI-2")], [{ op: "add", url: "https://x.test/d", title: "Doc" }]);
    expect(outcome.incomplete).toContain("add link https://x.test/d");
    expect(outcome.incomplete).toContain("Linear is down");
    expect(outcome.undo).toMatchObject({ kind: "edit", linkChanges: [{ kind: "relation", op: "add" }] });
  });

  it("creates an issue with a relation and a link; a later failure does not lose the issue", async () => {
    const linear = new FakeLinear();
    const make = () =>
      createIssueForTracker(store(), "linear:SHI", "T", "B", {
        linkRequests: { relations: [add("blocked_by", "linear:OPS", "OPS-3")], links: [{ op: "add", url: "https://x.test/d", title: "Doc" }] },
      }, linear.fetch, CTX);
    const outcome = await make();
    expect(linear.pairs()).toEqual(["OPS-3 blocks SHI-50"]);
    expect(outcome.summary).toContain("blocked by ops#OPS-3");
    await undo(outcome, linear.fetch);
    expect(linear.pairs()).toEqual([]);
    expect(linear.mutations.at(-1)).toBe("IssueUpdate");

    linear.failOn = "RelationCreate";
    const partial = await make();
    expect(partial.issue.identifier).toBe("roadmap#SHI-50");
    expect(partial.incomplete).toContain("ops#OPS-3");
  });

  it("checks a relation before it creates the issue", async () => {
    const linear = new FakeLinear();
    await expect(
      createIssueForTracker(store(), "linear:SHI", "T", "B", { linkRequests: { relations: [add("blocks", "linear:SEC", "SEC-1")] } }, linear.fetch, CTX),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(linear.mutations).toEqual([]);
  });
});

describe("web links", () => {
  const doc: LinkRequest = { op: "add", url: "https://x.test/d", title: "Doc" };

  it("attaches a titled link and removes it by address, each with Undo", async () => {
    const linear = new FakeLinear();
    const added = await edit(linear, [], [doc]);
    expect(linear.links).toMatchObject([{ issue: "SHI-1", url: "https://x.test/d", title: "Doc" }]);
    expect(added.content?.attrs).toBe("link added: Doc (https://x.test/d)");

    const removed = await edit(linear, [], [{ op: "remove", url: "https://x.test/d" }]);
    expect(linear.links).toEqual([]);
    await undo(removed, linear.fetch);
    expect(linear.links).toMatchObject([{ url: "https://x.test/d", title: "Doc" }]);
  });

  it("Undo of an added link refuses to remove a link that someone attached again with another title", async () => {
    const linear = new FakeLinear();
    const added = await edit(linear, [], [doc]);
    linear.links = [{ id: "theirs", issue: "SHI-1", url: "https://x.test/d", title: "Theirs" }];
    await expect(undo(added, linear.fetch)).rejects.toMatchObject({ statusCode: 409 });
    expect(linear.links).toHaveLength(1);
  });

  it("a retried Undo of a retitle finishes, although the first try already put the old link back", async () => {
    const linear = new FakeLinear();
    await edit(linear, [], [doc]);
    const retitled = await edit(
      linear,
      [add("blocks", "linear:SHI", "SHI-2")],
      [{ op: "remove", url: doc.url }, { ...doc, title: "New" }],
    );
    linear.failOn = "RelationDelete";
    await expect(undo(retitled, linear.fetch)).rejects.toThrow("Linear is down");
    expect(linear.links).toMatchObject([{ title: "Doc" }]);
    linear.failOn = null;
    await undo(retitled, linear.fetch);
    expect(linear.links).toMatchObject([{ title: "Doc" }]);
    expect(linear.pairs()).toEqual([]);
  });

  it("finds a link again when Linear stores its address in another form", async () => {
    const linear = new FakeLinear();
    linear.storedUrl = (url) => new URL(url).href;
    const bare: LinkRequest = { op: "add", url: "https://x.test", title: "Doc" };
    const added = await edit(linear, [], [bare]);
    await expect(edit(linear, [], [bare])).rejects.toMatchObject({ statusCode: 409 });
    await undo(added, linear.fetch);
    expect(linear.links).toEqual([]);
  });

  it("refuses to retitle silently, and does not print the stored links as its own words", async () => {
    const linear = new FakeLinear();
    await edit(linear, [], [doc]);
    await expect(edit(linear, [], [{ ...doc, title: "Other" }])).rejects.toMatchObject({ statusCode: 409 });
    await expect(edit(linear, [], [{ op: "remove", url: "https://x.test/nope" }])).rejects.toMatchObject({
      statusCode: 404,
      message: expect.not.stringContaining("https://x.test/d"),
    });
  });

  it("is refused on GitHub before anything is written", async () => {
    const fetchImpl = (async () => { throw new Error("no request expected"); }) as unknown as typeof fetch;
    await expect(
      updateIssueForTracker(store(), "github:octocat/planning", "1", { title: "N" }, fetchImpl, CTX, { linkRequests: { links: [doc] } }),
    ).rejects.toMatchObject({ statusCode: 422, message: expect.stringContaining("GitHub has no web links") });
  });
});

/** Issues are `owner/repo#n`; a dependency lives on the blocked issue, as GitHub stores it. */
class FakeGitHub {
  blockedBy: [string, string][] = [];
  related: [string, string][] = [];
  writes: string[] = [];
  transferred: Record<string, string> = {};
  private repos = ["octocat/app", "octocat/planning", "octocat/secret", "octocat/tools"];

  private node(ref: string) {
    const [repo, number] = ref.split("#");
    return {
      id: this.repos.indexOf(repo) * 1000 + Number(number),
      number: Number(number),
      title: `Title of ${ref}`,
      html_url: `https://github.com/${repo}/issues/${number}`,
      repository_url: `https://api.github.com/repos/${repo}`,
      state: "open",
    };
  }

  private byId(id: number): string {
    return `${this.repos[Math.floor(id / 1000)]}#${id % 1000}`;
  }

  fetch = (async (url: string, init?: { method?: string; body?: string }) => {
    const m = /repos\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\/([a-z_/]+?))?(?:\/(\d+))?(?:\?.*)?$/.exec(url)!;
    const ref = `${m[1]}#${m[2]}`;
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      this.writes.push(`${method} ${url.split("/repos/")[1]}`);
      const other = this.byId(method === "POST" ? (JSON.parse(init!.body!) as { issue_id: number }).issue_id : Number(m[4]));
      const list = m[3] === "relates_to" ? "related" : "blockedBy";
      if (method === "POST") this[list].push([ref, other]);
      else this[list] = this[list].filter(([a, b]) => !(a === ref && b === other));
      return json(this.node(ref));
    }
    if (m[3] === "dependencies/blocked_by") return json(this.blockedBy.filter(([a]) => a === ref).map(([, b]) => this.node(b)));
    if (m[3] === "dependencies/blocking") return json(this.blockedBy.filter(([, b]) => b === ref).map(([a]) => this.node(a)));
    if (m[3] === "relates_to") return json(this.related.filter(([a]) => a === ref).map(([, b]) => this.node(b)));
    return json(this.node(this.transferred[ref] ?? ref));
  }) as unknown as typeof fetch;
}

describe("issue relations on GitHub", () => {
  it("writes \"blocks\" on the blocked issue, in that issue's repository, and Undo reverses it", async () => {
    const gh = new FakeGitHub();
    const outcome = await updateIssueForTracker(store(), "github:octocat/planning", "1", {}, gh.fetch, CTX, {
      linkRequests: { relations: [add("blocks", "github", "7"), add("related", "github:octocat/planning", "2")] },
    });
    expect(gh.writes).toEqual([
      "POST octocat/app/issues/7/dependencies/blocked_by",
      "POST octocat/planning/issues/1/relates_to",
    ]);
    expect(gh.blockedBy).toEqual([["octocat/app#7", "octocat/planning#1"]]);
    await undo(outcome, gh.fetch, "github:octocat/planning");
    expect(gh.blockedBy).toEqual([]);
    expect(gh.related).toEqual([]);
  });

  it("Undo does not write to another issue that took over the name and number", async () => {
    const gh = new FakeGitHub();
    gh.blockedBy = [["octocat/app#7", "octocat/planning#1"]];
    const outcome = await updateIssueForTracker(store(), "github:octocat/planning", "1", {}, gh.fetch, CTX, {
      linkRequests: { relations: [remove("blocks", "github", "7")] },
    });
    gh.writes = [];
    const replaced = (async (url: string, init?: RequestInit) =>
      url.endsWith("octocat/app/issues/7")
        ? json({ id: 4007, number: 7, title: "Other", html_url: "https://github.com/octocat/app/issues/7", state: "open" })
        : gh.fetch(url, init)) as unknown as typeof fetch;
    await expect(undo(outcome, replaced, "github:octocat/planning")).rejects.toThrow("no longer the issue");
    expect(gh.writes).toEqual([]);
    await undo(outcome, gh.fetch, "github:octocat/planning");
    expect(gh.blockedBy).toEqual([["octocat/app#7", "octocat/planning#1"]]);
  });

  it("Undo does not delete the same relation from an issue that took over the name and number", async () => {
    const gh = new FakeGitHub();
    const outcome = await updateIssueForTracker(store(), "github:octocat/planning", "1", {}, gh.fetch, CTX, {
      linkRequests: { relations: [add("blocked_by", "github", "7")] },
    });
    const replaced = (async (url: string, init?: RequestInit) =>
      url.endsWith("octocat/planning/issues/1")
        ? json({ id: 4001, number: 1, title: "Other", html_url: "https://github.com/octocat/planning/issues/1", state: "open" })
        : gh.fetch(url, init)) as unknown as typeof fetch;
    await expect(undo(outcome, replaced, "github:octocat/planning")).rejects.toThrow("no longer the issue");
    expect(gh.blockedBy).toHaveLength(1);
  });

  it("refuses an issue that was transferred to another repository", async () => {
    const gh = new FakeGitHub();
    gh.transferred["octocat/app#7"] = "octocat/secret#99";
    await expect(
      updateIssueForTracker(store(), "github:octocat/planning", "1", {}, gh.fetch, CTX, {
        linkRequests: { relations: [add("blocks", "github", "7")] },
      }),
    ).rejects.toThrow("octocat/app#7 is now octocat/secret#99");
    expect(gh.writes).toEqual([]);
  });

  it("treats a plugin-only repository as undeclared, for writing and for showing", async () => {
    const gh = new FakeGitHub();
    const ctx = { ...CTX, pluginRepos: [{ name: "tools", owner: "octocat", repo: "tools" }] } as GitHubTrackerContext;
    await expect(
      updateIssueForTracker(store(), "github:octocat/planning", "1", {}, gh.fetch, ctx, {
        linkRequests: { relations: [add("blocks", "github:octocat/tools", "7")] },
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
    gh.blockedBy = [["octocat/planning#1", "octocat/tools#7"]];
    const { issue } = await getIssueForTracker(store(), "github:octocat/planning", "1", gh.fetch, ctx, { withLinks: true });
    expect(issue.relations).toEqual([expect.objectContaining({ identifier: "octocat/tools#7", declared: false })]);
    expect(issue.relations![0]).not.toHaveProperty("title");
  });
});

describe("shipit issue view", () => {
  it("lists relations by declared name, and shows only key and status for an undeclared tracker", async () => {
    const gh = new FakeGitHub();
    gh.blockedBy = [["octocat/planning#1", "octocat/secret#9"], ["octocat/app#7", "octocat/planning#1"]];
    const { issue } = await getIssueForTracker(store(), "github:octocat/planning", "1", gh.fetch, CTX, { withLinks: true });
    expect(issue.relations).toEqual([
      { type: "blocked_by", identifier: "octocat/secret#9", status: { name: "Open", type: "started" }, declared: false },
      expect.objectContaining({ type: "blocks", identifier: "octocat/app#7", declared: true, title: "Title of octocat/app#7" }),
    ]);
    expect(issue).not.toHaveProperty("links");
  });

  it("lists Linear web links and leaves the duplicate mark out", async () => {
    const linear = new FakeLinear();
    linear.relate("duplicate", "SHI-1", "SHI-2");
    linear.relate("blocks", "OPS-3", "SHI-1");
    await edit(linear, [], [{ op: "add", url: "https://x.test/d", title: "Doc" }]);
    const { issue } = await getIssueForTracker(store(), "linear:SHI", "SHI-1", linear.fetch, CTX, { withLinks: true });
    expect(issue.relations).toMatchObject([{ type: "blocked_by", identifier: "ops#OPS-3" }]);
    expect(issue.links).toEqual([{ url: "https://x.test/d", title: "Doc" }]);
  });

  it("reads a Linear issue, its relations, links and comments with one request", async () => {
    const linear = new FakeLinear();
    linear.relate("blocks", "SHI-1", "SHI-2");
    const view = await getIssueForTracker(store(), "linear:SHI", "SHI-1", linear.fetch, CTX, { withLinks: true, comments: true });
    expect(linear.requests).toEqual(["IssueView"]);
    expect(view.issue.relations).toHaveLength(1);
    expect(view.issue.links).toEqual([]);
    expect(view.comments).toMatchObject([{ id: "c1", body: "hello" }]);
  });

  it("asks Linear again only for a list that has more than one page", async () => {
    const linear = new FakeLinear();
    for (let n = 2; n <= 61; n++) linear.relate("blocks", "SHI-1", `SHI-${n}`);
    const { issue } = await getIssueForTracker(store(), "linear:SHI", "SHI-1", linear.fetch, CTX, { withLinks: true });
    expect(linear.requests).toEqual(["IssueView", "Issue_relations"]);
    expect(issue.relations).toHaveLength(60);
    expect(new Set(issue.relations!.map((r) => r.identifier)).size).toBe(60);
  });

  it("still shows a Linear issue when the combined query is refused", async () => {
    const linear = new FakeLinear();
    linear.refuseView = true;
    const view = await getIssueForTracker(store(), "linear:SHI", "SHI-1", linear.fetch, CTX, { withLinks: true, comments: true });
    expect(view.issue.title).toBe("Title of SHI-1");
    expect(view.issue.relationsError).toContain("relations are off");
    expect(view).not.toHaveProperty("comments");
  });

  it("does not look a Linear id up twice in one write", async () => {
    const linear = new FakeLinear();
    await edit(linear, [], [], { title: "New" });
    expect(linear.requests).toEqual(["Issue", "IssueUpdate"]);

    linear.requests = [];
    await edit(linear, [add("blocks", "linear:SHI", "SHI-2")]);
    // One endpoint read for each of the two issues.
    expect(linear.requests).toEqual([
      "IssueEndpoint", "Issue_relations", "Issue_inverseRelations", "IssueEndpoint", "Issue", "RelationCreate",
    ]);

    linear.requests = [];
    await setIssueStatusForTracker(store(), "linear:SHI", "SHI-1", "Canceled", linear.fetch, CTX);
    expect(linear.requests).toEqual(["Issue", "IssueUpdate"]);
  });

  it("still shows the issue when its relations cannot be read", async () => {
    const gh = new FakeGitHub();
    const failing = (async (url: string, init?: RequestInit) =>
      url.includes("relates_to") ? json({ message: "boom" }, 500) : gh.fetch(url, init)) as unknown as typeof fetch;
    const { issue } = await getIssueForTracker(store(), "github:octocat/planning", "1", failing, CTX, { withLinks: true });
    expect(issue.title).toBe("Title of octocat/planning#1");
    expect(issue.relationsError).toContain("boom");
  });
});
