import { describe, expect, it, vi } from "vitest";
import type { MergeCheckResult } from "../../shared/merge-check.js";
import { MergeCheckGatekeeper, type MergeCheckAsker } from "./merge-check.js";

const YAML = "agent:\n  install: npm ci\nmerge:\n  check: npm run check\n";
const TARGET = { sessionId: "s1", owner: "Acme", repo: "app", prNumber: 7 };

function setup(over: { yaml?: string | null } = {}) {
  const github = { head: "head-1", base: "base-1", yaml: over.yaml === undefined ? YAML : over.yaml, answers: true, lost: false, mode: 0o100644 };
  const queries: { query: string; variables: Record<string, unknown> }[] = [];
  const pending: { finish: (result: MergeCheckResult) => void; signal: AbortSignal; req: unknown }[] = [];
  const runMergeCheck = vi.fn(async (prepare: () => Promise<unknown>, signal: AbortSignal) => {
    const req = await prepare();
    return new Promise<MergeCheckResult>((finish) => { pending.push({ finish, signal, req }); });
  });
  const git = {
    fetchBranch: vi.fn(async () => {}),
    fetchPullRequest: vi.fn(async () => {}),
    getRefHash: vi.fn(async () => "known"),
    mergedCommit: vi.fn(async (base: string, head: string) => `${base}+${head}`),
  };
  const onRunEnded = vi.fn();
  const gatekeeper = new MergeCheckGatekeeper({
    githubAuthManager: {
      graphqlQuery: (async (query: string, variables: Record<string, unknown>) => {
        queries.push({ query, variables });
        if (!github.answers) return null;
        return { data: { repository: query.includes("MergeCheckBase")
          ? { id: "R_1", pullRequest: { headRefOid: github.head, baseRef: { name: "main", target: { oid: github.base } } } }
          : {
            root: { entries: github.yaml === null && !github.lost ? [] : [{ name: "shipit.yaml", mode: github.mode }] },
            file: github.yaml === null ? null : { __typename: "Blob", text: github.yaml, isTruncated: false },
          } } };
      }) as never,
    },
    createGitManager: () => git,
    runnerFor: async () => ({ sessionDir: "/s1", runMergeCheck }),
    onRunEnded,
  });
  const merge = vi.fn(async (_sha: string | undefined, baseMoved: () => void) => {
    baseMoved();
    return true;
  });
  const ask = (asker: MergeCheckAsker = "command", target: object = {}) => gatekeeper.guard(
    { ...TARGET, headSha: github.head, ...target },
    { gitDir: "/s1", asker, merge },
  );
  const finish = async (index: number, result: MergeCheckResult) => {
    await vi.waitFor(() => { expect(pending.length).toBeGreaterThan(index); });
    pending[index].finish(result);
    await vi.waitFor(() => { expect(onRunEnded).toHaveBeenCalled(); });
  };
  return { gatekeeper, github, queries, pending, runMergeCheck, git, merge, ask, finish, onRunEnded };
}

describe("MergeCheckGatekeeper", () => {
  it("merges at once when the base branch names no command", async () => {
    const s = setup({ yaml: null });
    expect(await s.ask()).toEqual({ gate: "open", result: true });
    expect(s.merge).toHaveBeenCalledWith(undefined, expect.any(Function));
    expect(s.runMergeCheck).not.toHaveBeenCalled();
  });

  it("reads the command from the base commit, never from the branch", async () => {
    const s = setup();
    await s.ask();
    expect(s.queries.map((q) => q.variables.file).filter(Boolean)).toEqual(["base-1:shipit.yaml"]);
  });

  it("runs the command on the merge of head and base, and merges that head when it succeeded", async () => {
    const s = setup();
    expect(await s.ask()).toMatchObject({ gate: "running", command: "npm run check" });
    await s.finish(0, { ok: true });
    expect(s.pending[0].req).toEqual({ repoSubdir: "", commit: "base-1+head-1", command: "npm run check", install: ["npm ci"] });
    expect(s.merge).not.toHaveBeenCalled();
    expect(await s.ask()).toEqual({ gate: "open", result: true });
    expect(s.merge).toHaveBeenCalledWith("head-1", expect.any(Function));
    expect(s.runMergeCheck).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the base moved", (g: { base: string; head: string }) => { g.base = "base-2"; }],
    ["the head moved", (g: { base: string; head: string }) => { g.head = "head-2"; }],
  ])("does not use a success after %s", async (_name, move) => {
    const s = setup();
    await s.ask();
    await s.finish(0, { ok: true });
    move(s.github);
    expect(await s.ask()).toMatchObject({ gate: "running" });
    expect(s.merge).not.toHaveBeenCalled();
    await vi.waitFor(() => { expect(s.runMergeCheck).toHaveBeenCalledTimes(2); });
  });

  it("stops a run that the base has made useless", async () => {
    const s = setup();
    await s.ask();
    await vi.waitFor(() => { expect(s.pending).toHaveLength(1); });
    s.github.base = "base-2";
    await s.ask();
    expect(s.pending[0].signal.aborted).toBe(true);
  });

  it("does not merge after a failure, tells each asker once, and then runs again", async () => {
    const s = setup();
    await s.ask("command");
    await s.ask("card");
    await s.finish(0, { ok: false, reason: "failed (exit code 1)", output: "2 tests failed" });
    const failed = { gate: "failed", headSha: "head-1", output: "2 tests failed", summary: expect.stringContaining("exit code 1") };
    expect(await s.ask("command")).toMatchObject(failed);
    expect(await s.ask("card")).toMatchObject(failed);
    expect(await s.ask("command")).toMatchObject({ gate: "running" });
    expect(s.merge).not.toHaveBeenCalled();
  });

  it("counts a command that could not be handed to the session as failed", async () => {
    const s = setup();
    s.runMergeCheck.mockRejectedValueOnce(new Error("no container"));
    await s.ask();
    await vi.waitFor(() => { expect(s.onRunEnded).toHaveBeenCalled(); });
    expect(await s.ask()).toMatchObject({ gate: "failed", summary: expect.stringContaining("no container") });
  });

  it("does not merge when GitHub does not answer, or the command cannot be read", async () => {
    const s = setup();
    s.github.answers = false;
    expect(await s.ask()).toMatchObject({ gate: "unreadable" });
    const lost = setup({ yaml: null });
    lost.github.lost = true;
    expect(await lost.ask()).toMatchObject({ gate: "unreadable" });
    const broken = setup({ yaml: "merge: {" });
    expect(await broken.ask()).toMatchObject({ gate: "failed" });
    expect(s.merge).not.toHaveBeenCalled();
    expect(broken.merge).not.toHaveBeenCalled();
  });

  it("lets the second of two merges see the base that the first one made", async () => {
    const s = setup();
    const order: string[] = [];
    await s.ask();
    await s.ask("command", { sessionId: "s2", prNumber: 8 });
    await vi.waitFor(() => { expect(s.pending).toHaveLength(2); });
    s.pending.forEach((p) => { p.finish({ ok: true }); });
    await vi.waitFor(() => { expect(s.onRunEnded).toHaveBeenCalledTimes(2); });
    s.merge.mockImplementation(async () => {
      order.push("merge");
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      s.github.base = "base-2";
      return true;
    });
    const [first, second] = await Promise.all([s.ask(), s.ask("command", { sessionId: "s2", prNumber: 8 })]);
    expect(first).toMatchObject({ gate: "open" });
    expect(second).toMatchObject({ gate: "running" });
    expect(order).toEqual(["merge"]);
  });

  it("does not read a symbolic link as a file without a command", async () => {
    const s = setup({ yaml: "#config/shipit.yaml" });
    s.github.mode = 0o120000;
    expect(await s.ask()).toMatchObject({ gate: "failed", summary: expect.stringContaining("symbolic link") });
  });

  it("knows a renamed repository by both of its names", async () => {
    const s = setup();
    await s.ask("card", { owner: "former" });
    expect(await s.ask("card")).toMatchObject({ gate: "running" });
    await s.finish(0, { ok: true });
    expect(s.runMergeCheck).toHaveBeenCalledTimes(1);
    expect(await s.ask("card")).toMatchObject({ gate: "open" });
    expect(await s.ask("command", { owner: "former", prNumber: 8 })).toMatchObject({ gate: "unreadable" });
  });

  it("still tells a failure to the one that another one's new run overtook", async () => {
    const s = setup();
    await s.ask("card");
    await s.ask("command");
    await s.finish(0, { ok: false, reason: "failed (exit code 1)", output: "flaky" });
    await s.ask("command");
    expect(await s.ask("command")).toMatchObject({ gate: "running" });
    await vi.waitFor(() => { expect(s.pending).toHaveLength(2); });
    s.pending[1].finish({ ok: true });
    await vi.waitFor(() => { expect(s.onRunEnded).toHaveBeenCalledTimes(2); });
    expect(await s.ask("card")).toMatchObject({ gate: "failed", output: "flaky" });
    expect(s.merge).not.toHaveBeenCalled();
  });

  it("gives a failure once, without starting anything, and only to one that waits", async () => {
    const s = setup();
    await s.ask("card");
    const take = (asker: MergeCheckAsker, head = "head-1") => s.gatekeeper.takeFailure("s1", asker, 7, head);
    expect(take("card")).toBeNull();
    await s.finish(0, { ok: false, reason: "failed (exit code 1)", output: "no" });
    expect(take("request")).toBeNull();
    expect(take("card", "head-2")).toBeNull();
    expect(take("card")).toMatchObject({ output: "no" });
    expect(take("card")).toBeNull();
    expect(s.pending).toHaveLength(1);
  });

  it("tells one that waited how its own run failed, not another repository's, and not that it was stopped", async () => {
    const s = setup();
    const waited = async () => {
      const gate = await s.ask();
      if (gate.gate !== "running") throw new Error(gate.gate);
      return gate;
    };
    const stopped = await waited();
    s.github.base = "base-2";
    const failed = await waited();
    await stopped.done;
    expect(stopped.failure()).toBeNull();
    await vi.waitFor(() => { expect(s.pending.length).toBeGreaterThan(0); });
    s.pending.at(-1)?.finish({ ok: false, reason: "failed (exit code 1)", output: "no" });
    await failed.done;
    expect(stopped.failure()).toBeNull();
    expect(failed.failure()).toMatchObject({ output: "no" });
    expect(failed.failure()).toBeNull();
  });

  it("does not tell a failure to one that left and came back", async () => {
    const s = setup();
    await s.ask("card");
    await s.ask("command");
    await s.finish(0, { ok: false, reason: "failed (exit code 1)", output: "flaky" });
    await s.ask("command");
    await s.ask("command");
    s.gatekeeper.leave("s1", "card");
    expect(await s.ask("card")).toMatchObject({ gate: "running" });
  });

  it("stops the run of a command that the base branch no longer names", async () => {
    const s = setup();
    await s.ask();
    await vi.waitFor(() => { expect(s.pending).toHaveLength(1); });
    s.github.base = "base-2";
    s.github.yaml = null;
    s.merge.mockResolvedValueOnce(false);
    await s.ask();
    expect(s.pending[0].signal.aborted).toBe(true);
  });

  it("lets the next merge go as soon as GitHub accepted the one before", async () => {
    const s = setup({ yaml: null });
    let record = (): void => {};
    s.merge.mockImplementationOnce(async (_sha, baseMoved) => {
      baseMoved();
      await new Promise<void>((resolve) => { record = resolve; });
      return true;
    });
    const first = s.ask();
    await vi.waitFor(() => { expect(s.merge).toHaveBeenCalled(); });
    expect(await s.ask("command", { sessionId: "s2", prNumber: 8 })).toMatchObject({ gate: "open" });
    record();
    await first;
  });

  it("lets a pull request that adds the command count for the one that waits behind it", async () => {
    const s = setup({ yaml: null });
    s.merge.mockImplementationOnce(async () => {
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      s.github.base = "base-2";
      s.github.yaml = YAML;
      return true;
    });
    const [first, second] = await Promise.all([s.ask(), s.ask("command", { sessionId: "s2", prNumber: 8 })]);
    expect(first).toMatchObject({ gate: "open" });
    expect(second).toMatchObject({ gate: "running" });
    expect(s.merge).toHaveBeenCalledTimes(1);
  });

  it("keeps the runs of two pull requests of one session apart", async () => {
    const s = setup();
    await s.ask();
    await s.ask("command", { prNumber: 8 });
    await vi.waitFor(() => { expect(s.pending).toHaveLength(2); });
    await s.ask();
    expect(s.pending.every((p) => !p.signal.aborted)).toBe(true);
    expect(s.runMergeCheck).toHaveBeenCalledTimes(2);
  });

  it("ends a run whose preparation hangs when it is stopped", async () => {
    const s = setup();
    s.git.fetchBranch.mockReturnValue(new Promise(() => {}));
    const asked = await s.ask("card");
    s.gatekeeper.leave("s1", "card");
    await (asked as { done: Promise<void> }).done;
    expect(s.pending).toHaveLength(0);
  });

  it("does not trust a base from before its merges, also when what follows the merge fails", async () => {
    const s = setup();
    await s.ask();
    await s.finish(0, { ok: true });
    s.merge.mockImplementationOnce(async (_sha, baseMoved) => {
      baseMoved();
      throw new Error("could not record it");
    });
    await expect(s.ask()).rejects.toThrow("could not record it");
    const other = { sessionId: "s2", prNumber: 8 };
    expect(await s.ask("command", other)).toMatchObject({ gate: "unreadable" });
    s.github.base = "base-2";
    expect(await s.ask("command", other)).toMatchObject({ gate: "running" });
    await vi.waitFor(() => { expect(s.pending).toHaveLength(2); });
    s.pending[1].finish({ ok: true });
    await vi.waitFor(async () => { expect(await s.ask("command", other)).toMatchObject({ gate: "open" }); });
    s.github.base = "base-1";
    expect(await s.ask("command", { sessionId: "s3", prNumber: 9 })).toMatchObject({ gate: "unreadable" });
  });

  it("stops a run when the last one that waits for it leaves", async () => {
    const s = setup();
    await s.ask("request");
    await s.ask("card");
    await vi.waitFor(() => { expect(s.pending).toHaveLength(1); });
    s.gatekeeper.leaveEndedRequests(new Set());
    expect(s.pending[0].signal.aborted).toBe(false);
    s.gatekeeper.leave("s1", "card");
    expect(s.pending[0].signal.aborted).toBe(true);
  });
});
