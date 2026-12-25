import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { GitManager } from "../../shared/git.js";
import { initGlobalGitConfig, setGitIdentity } from "../git-config.js";
import { forkSession, mergeSession } from "./session-fork-merge.js";
import { handWorkspaceBackToWorker } from "../session-worker-uid.js";
import type { SessionManager } from "../sessions.js";
import type { SessionStatus } from "../../shared/types.js";
import type { GitRemoteCredentialResolver } from "../../shared/git-remote-credential.js";

vi.mock("../session-worker-uid.js", async (importOriginal) => {
  // eslint-disable-next-line no-restricted-syntax -- vitest's importOriginal generic requires an inline import() type
  const actual = await importOriginal<typeof import("../session-worker-uid.js")>();
  return {
    ...actual,
    handWorkspaceBackToWorker: vi.fn(),
    chownTreeToSessionWorker: vi.fn(actual.chownTreeToSessionWorker),
    chownWorkspaceGitToSessionWorker: vi.fn(actual.chownWorkspaceGitToSessionWorker),
  };
});
import { chownTreeToSessionWorker, chownWorkspaceGitToSessionWorker } from "../session-worker-uid.js";
vi.mock("../git-lfs.js", async (importOriginal) => ({
  // eslint-disable-next-line no-restricted-syntax -- vitest's importOriginal generic requires an inline import() type
  ...await importOriginal<typeof import("../git-lfs.js")>(),
  restoreLfsAfterTreeRewrite: vi.fn(() =>
    Promise.resolve({ status: "not-an-lfs-repo" as const, usesLfs: false }),
  ),
  materializeLfsWithWarning: vi.fn(() =>
    Promise.resolve({ status: "not-an-lfs-repo" as const, usesLfs: false }),
  ),
  buildLfsUnresolvedAgentNotice: vi.fn(() => "[System] LFS-UNRESOLVED-NOTICE"),
}));
import { restoreLfsAfterTreeRewrite, materializeLfsWithWarning } from "../git-lfs.js";
vi.mock("../../shared/git-remote-credential.js", async (importOriginal) => {
  // eslint-disable-next-line no-restricted-syntax -- vitest's importOriginal generic requires an inline import() type
  const actual = await importOriginal<typeof import("../../shared/git-remote-credential.js")>();
  return { ...actual, resolveTreeRemoteCredential: vi.fn(actual.resolveTreeRemoteCredential) };
});
import { resolveTreeRemoteCredential } from "../../shared/git-remote-credential.js";

function setupRepoWithRemote(tmpDir: string, name: string) {
  const bareDir = path.join(tmpDir, `${name}.git`);
  const workDir = path.join(tmpDir, name);
  fs.mkdirSync(bareDir, { recursive: true });
  execSync("git init --bare -b main", { cwd: bareDir, stdio: "pipe" });
  execSync(`git clone ${bareDir} ${workDir}`, { stdio: "pipe" });
  fs.writeFileSync(path.join(workDir, "shared.txt"), "v1\n");
  execSync("git add -A && git commit -m Initial", { cwd: workDir, stdio: "pipe" });
  execSync("git push -u origin main", { cwd: workDir, stdio: "pipe" });
  return { bareDir, workDir };
}

function makeStubSessionManager(source: { branch: string; workspaceDir: string }): SessionManager {
  return {
    get: (id: string) => (id === "source-id" ? { sessionId: id, ...source } : undefined),
    list: () => [],
  } as unknown as SessionManager;
}

describe("session-fork-merge: mergeSession ownership handoff (planning#146 analog)", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;
  let origGitEditor: string | undefined;

  beforeEach(() => {
    vi.mocked(handWorkspaceBackToWorker).mockClear();
    vi.mocked(restoreLfsAfterTreeRewrite).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fork-merge-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    origGitEditor = process.env.GIT_EDITOR;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
    process.env.GIT_EDITOR = "true";
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    if (origGitEditor !== undefined) process.env.GIT_EDITOR = origGitEditor;
    else delete process.env.GIT_EDITOR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("hands BOTH .git and the worktree back to the worker uid after a clean merge", async () => {
    const { bareDir, workDir: activeDir } = setupRepoWithRemote(tmpDir, "active");
    const sourceDir = path.join(tmpDir, "source");
    execSync(`git clone ${bareDir} ${sourceDir}`, { stdio: "pipe" });
    execSync("git checkout -b feature", { cwd: sourceDir, stdio: "pipe" });
    fs.writeFileSync(path.join(sourceDir, "feature.txt"), "feature\n");
    execSync("git add -A && git commit -m Feature", { cwd: sourceDir, stdio: "pipe" });

    const result = await mergeSession(
      makeStubSessionManager({ branch: "feature", workspaceDir: sourceDir }),
      (dir) => new GitManager(dir),
      activeDir,
      "source-id",
    );

    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(activeDir, "feature.txt"))).toBe(true);
    expect(handWorkspaceBackToWorker).toHaveBeenCalledWith(activeDir);
    expect(restoreLfsAfterTreeRewrite).toHaveBeenCalledWith(
      activeDir,
      expect.any(String),
      expect.any(Function),
    );
  });

  it("merges from origin when the source session's checkout has been evicted", async () => {
    // The disk janitor reclaims an idle session's tree, and only ever after its branch
    // reached the remote. `new GitManager(<absent dir>)` throws synchronously, so an
    // unguarded construction turned this whole merge into an HTTP 500.
    const { bareDir, workDir: activeDir } = setupRepoWithRemote(tmpDir, "active");
    const sourceDir = path.join(tmpDir, "source");
    execSync(`git clone ${bareDir} ${sourceDir}`, { stdio: "pipe" });
    execSync("git checkout -b feature", { cwd: sourceDir, stdio: "pipe" });
    fs.writeFileSync(path.join(sourceDir, "feature.txt"), "feature\n");
    execSync("git add -A && git commit -m Feature", { cwd: sourceDir, stdio: "pipe" });
    execSync("git push -u origin feature", { cwd: sourceDir, stdio: "pipe" });
    fs.rmSync(sourceDir, { recursive: true, force: true });

    const result = await mergeSession(
      makeStubSessionManager({ branch: "feature", workspaceDir: sourceDir }),
      (dir) => new GitManager(dir),
      activeDir,
      "source-id",
    );

    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(activeDir, "feature.txt"), "utf8")).toBe("feature\n");
  });

  it("hands ownership back even when the merge throws (finally runs)", async () => {
    const { bareDir, workDir: activeDir } = setupRepoWithRemote(tmpDir, "active");
    const sourceDir = path.join(tmpDir, "source");
    execSync(`git clone ${bareDir} ${sourceDir}`, { stdio: "pipe" });
    execSync("git checkout -b feature", { cwd: sourceDir, stdio: "pipe" });
    fs.writeFileSync(path.join(sourceDir, "feature.txt"), "from-source\n");
    execSync("git add -A && git commit -m Feature", { cwd: sourceDir, stdio: "pipe" });
    fs.writeFileSync(path.join(activeDir, "feature.txt"), "untracked-local\n");

    await expect(
      mergeSession(
        makeStubSessionManager({ branch: "feature", workspaceDir: sourceDir }),
        (dir) => new GitManager(dir),
        activeDir,
        "source-id",
      ),
    ).rejects.toThrow();

    expect(handWorkspaceBackToWorker).toHaveBeenCalledWith(activeDir);
  });
});

describe("session-fork-merge: forkSession base-branch inheritance", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fork-base-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function setupParentOnFeatureBranch(defaultBranch: string) {
    const bareDir = path.join(tmpDir, "origin.git");
    const seedDir = path.join(tmpDir, "seed");
    const parentDir = path.join(tmpDir, "parent");
    fs.mkdirSync(bareDir, { recursive: true });
    execSync(`git init --bare -b ${defaultBranch}`, { cwd: bareDir, stdio: "pipe" });
    // An empty clone has no origin/HEAD, so seed the remote first.
    execSync(`git clone ${bareDir} ${seedDir}`, { stdio: "pipe" });
    fs.writeFileSync(path.join(seedDir, "shared.txt"), "v1\n");
    execSync("git add -A && git commit -m Initial", { cwd: seedDir, stdio: "pipe" });
    execSync(`git push -u origin ${defaultBranch}`, { cwd: seedDir, stdio: "pipe" });
    execSync(`git clone ${bareDir} ${parentDir}`, { stdio: "pipe" });
    // Push the parent branch so fetch --prune cannot remove the incorrect target.
    execSync("git checkout -b shipit/parent-desc", { cwd: parentDir, stdio: "pipe" });
    fs.writeFileSync(path.join(parentDir, "work.txt"), "parent work\n");
    execSync("git add -A && git commit -m Work", { cwd: parentDir, stdio: "pipe" });
    execSync("git push -u origin shipit/parent-desc", { cwd: parentDir, stdio: "pipe" });
    return { bareDir, parentDir };
  }

  interface StubRow {
    id: string; title: string; workspaceDir?: string; branch?: string; remoteUrl?: string;
    sessionStatus?: SessionStatus;
  }

  function makeForkSessionManager(parent: StubRow) {
    const rows = new Map<string, StubRow>([[parent.id, { ...parent }]]);
    const upsert = (id: string, patch: Partial<StubRow>) =>
      rows.set(id, { id, title: "", ...rows.get(id), ...patch });
    return {
      rows,
      manager: {
        get: (id: string) => rows.get(id),
        list: () => [...rows.values()],
        track: (id: string, title?: string, workspaceDir?: string) =>
          upsert(id, { ...(title ? { title } : {}), ...(workspaceDir ? { workspaceDir } : {}) }),
        setBranch: (id: string, branch: string) => upsert(id, { branch }),
        setRemoteUrl: (id: string, remoteUrl: string) => upsert(id, { remoteUrl }),
        setWarm: () => {},
        rename: (id: string, title: string) => upsert(id, { title }),
        setBranchRenamed: () => {},
        setSessionStatus: (id: string, sessionStatus: SessionStatus | null) =>
          upsert(id, { ...(sessionStatus ? { sessionStatus } : {}) }),
      } as unknown as SessionManager,
    };
  }

  async function fork(
    parentDir: string,
    parentRow: StubRow,
    cacheDir = path.join(tmpDir, "no-such-cache"),
    branchName = "shipit/forkslug",
  ) {
    const { rows, manager } = makeForkSessionManager(parentRow);
    const sessionsRoot = path.join(path.dirname(parentDir), "sessions");
    fs.mkdirSync(sessionsRoot, { recursive: true });
    const result = await forkSession(
      manager,
      () => cacheDir,
      sessionsRoot,
      { authenticated: false, configureGitCredentials: () => {} },
      parentRow.id,
      parentDir,
      branchName,
      undefined,
      "Forked",
      {
        sessionManager: manager,
        runnerRegistry: { get: () => undefined } as never,
        repoStore: { touch: () => {} } as never,
        createGitManager: (dir: string) => new GitManager(dir),
        sseBroadcast: () => {},
      },
    );
    return { result, rows };
  }

  /**
   * The fork is the only path that takes its branch name from the caller, and its
   * clone has no local `main` to collide with — so `checkout -b main` succeeds and
   * leaves the new session aimed at the base (docs/312-base-branch-push-protection
   * req 1). Refused before the clone, so no workspace is left behind either.
   */
  it("refuses to fork onto the repository's default branch", async () => {
    const { bareDir, parentDir } = setupParentOnFeatureBranch("main");
    const sessionsRoot = path.join(path.dirname(parentDir), "sessions");

    await expect(fork(parentDir, {
      id: "parent-id", title: "Parent", workspaceDir: parentDir,
      branch: "shipit/parent-desc", remoteUrl: bareDir,
    }, bareDir, "main")).rejects.toThrow(/default branch/);

    expect(fs.existsSync(sessionsRoot) && fs.readdirSync(sessionsRoot).length > 0).toBe(false);
  });

  /**
   * An older fork's own `origin/HEAD` can point at its parent's feature branch —
   * the reason `inheritOriginHead` prefers the bare cache. The guard must read the
   * same authoritative source, or a fork named `main` slips past a check that the
   * very next step then corrects.
   */
  it("refuses the default branch even when the parent's own origin/HEAD is wrong", async () => {
    const { bareDir, parentDir } = setupParentOnFeatureBranch("main");
    execSync("git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/shipit/parent-desc", {
      cwd: parentDir, stdio: "pipe",
    });
    expect(await new GitManager(parentDir).getDefaultBranch()).toBe("shipit/parent-desc");

    await expect(fork(parentDir, {
      id: "parent-id", title: "Parent", workspaceDir: parentDir,
      branch: "shipit/parent-desc", remoteUrl: bareDir,
    }, bareDir, "main")).rejects.toThrow(/default branch/);
  });

  it.each(["  ", "has spaces", "a..b"])("refuses the branch name %j", async (branchName) => {
    const { bareDir, parentDir } = setupParentOnFeatureBranch("main");
    await expect(fork(parentDir, {
      id: "parent-id", title: "Parent", workspaceDir: parentDir,
      branch: "shipit/parent-desc", remoteUrl: bareDir,
    }, bareDir, branchName)).rejects.toMatchObject({ statusCode: 400 });
  });

  it("targets the repo's default branch, not the parent session's branch", async () => {
    const { bareDir, parentDir } = setupParentOnFeatureBranch("main");
    const { result } = await fork(parentDir, {
      id: "parent-id", title: "Parent", workspaceDir: parentDir,
      branch: "shipit/parent-desc", remoteUrl: bareDir,
    }, bareDir);

    expect(await new GitManager(parentDir).getDefaultBranch()).toBe("main");

    const forkDir = result.session.workspaceDir!;
    const forkGit = new GitManager(forkDir);
    expect(await forkGit.getDefaultBranch()).toBe("main");
    expect(await forkGit.getCurrentBranch()).toBe("shipit/forkslug");
  });

  // docs/303 — the fork's starting point is the parent's card, and only the fork's own
  // next turn can confirm it.
  it("copies the parent's status card, marked stale", async () => {
    const { bareDir, parentDir } = setupParentOnFeatureBranch("main");
    const card: SessionStatus = {
      status: "Routes done.",
      needsYou: ["Add the Stripe key."],
      actions: [{ id: "webhook", label: "Wire it", payload: "Add the route.", offerId: "o-1", offeredAt: "2026-09-15T00:00:00.000Z" }],
      fresh: true,
      writeSeq: 3, turnSeq: 0,
    };
    const { result, rows } = await fork(parentDir, {
      id: "parent-id", title: "Parent", workspaceDir: parentDir,
      branch: "shipit/parent-desc", remoteUrl: bareDir, sessionStatus: card,
    }, bareDir);

    expect(rows.get(result.session.id)?.sessionStatus).toEqual({ ...card, fresh: false });
    // The parent's own card is untouched.
    expect(rows.get("parent-id")?.sessionStatus).toEqual(card);
  });

  it("leaves a fork of a card-less parent with no card at all (req 22)", async () => {
    const { bareDir, parentDir } = setupParentOnFeatureBranch("main");
    const { result, rows } = await fork(parentDir, {
      id: "parent-id", title: "Parent", workspaceDir: parentDir,
      branch: "shipit/parent-desc", remoteUrl: bareDir,
    }, bareDir);

    expect(rows.get(result.session.id)?.sessionStatus).toBeUndefined();
  });

  it("reads the bare cache's HEAD in preference to the parent's, healing a fork of a fork", async () => {
    const { bareDir, parentDir } = setupParentOnFeatureBranch("main");
    execSync("git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/shipit/parent-desc", {
      cwd: parentDir, stdio: "pipe",
    });
    expect(await new GitManager(parentDir).getDefaultBranch()).toBe("shipit/parent-desc");

    const { result } = await fork(parentDir, {
      id: "parent-id", title: "Parent", workspaceDir: parentDir,
      branch: "shipit/parent-desc", remoteUrl: bareDir,
    }, bareDir);

    expect(await new GitManager(result.session.workspaceDir!).getDefaultBranch()).toBe("main");
  });

  it("falls back to the parent's origin/HEAD when no bare cache is on disk", async () => {
    const { bareDir, parentDir } = setupParentOnFeatureBranch("trunk");
    const { result } = await fork(parentDir, {
      id: "parent-id", title: "Parent", workspaceDir: parentDir,
      branch: "shipit/parent-desc", remoteUrl: bareDir,
    });

    expect(await new GitManager(result.session.workspaceDir!).getDefaultBranch()).toBe("trunk");
  });

  it("drops the inherited origin/HEAD when the parent has none (no remote)", async () => {
    const parentDir = path.join(tmpDir, "sandbox");
    fs.mkdirSync(parentDir, { recursive: true });
    execSync("git init -b main", { cwd: parentDir, stdio: "pipe" });
    fs.writeFileSync(path.join(parentDir, "a.txt"), "a\n");
    execSync("git add -A && git commit -m Initial", { cwd: parentDir, stdio: "pipe" });
    execSync("git checkout -b shipit/parent-desc", { cwd: parentDir, stdio: "pipe" });
    fs.writeFileSync(path.join(parentDir, "b.txt"), "b\n");
    execSync("git add -A && git commit -m More", { cwd: parentDir, stdio: "pipe" });

    const { result } = await fork(parentDir, {
      id: "parent-id", title: "Sandbox", workspaceDir: parentDir, branch: "shipit/parent-desc",
    });

    const forkDir = result.session.workspaceDir!;
    expect(() =>
      execSync("git symbolic-ref refs/remotes/origin/HEAD", { cwd: forkDir, stdio: "pipe" }),
    ).toThrow();
    expect(await new GitManager(forkDir).getDefaultBranch()).not.toBe("shipit/parent-desc");
  });
});

describe("session-fork-merge: forkSession reports unresolved LFS content (planning#426)", () => {
  let tmpDir: string;
  let origGitConfigGlobal: string | undefined;

  beforeEach(() => {
    vi.mocked(materializeLfsWithWarning).mockClear();
    vi.mocked(resolveTreeRemoteCredential).mockClear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fork-lfs-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    initGlobalGitConfig(path.join(tmpDir, "credentials"));
    setGitIdentity("Test User", "test@test.com");
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  interface Row { id: string; title: string; workspaceDir?: string; branch?: string; remoteUrl?: string }

  function setupParent(name = "a"): { parentDir: string; remoteUrl: string } {
    const remoteUrl = path.join(tmpDir, name, "origin.git");
    fs.mkdirSync(path.join(tmpDir, name), { recursive: true });
    execSync(`git init --bare -b main ${remoteUrl}`, { stdio: "pipe" });
    const parentDir = path.join(tmpDir, name, "parent");
    execSync(`git clone ${remoteUrl} ${parentDir}`, { stdio: "pipe" });
    fs.writeFileSync(path.join(parentDir, "a.txt"), "a\n");
    execSync("git add -A && git commit -m Initial", { cwd: parentDir, stdio: "pipe" });
    execSync("git push -u origin main", { cwd: parentDir, stdio: "pipe" });
    execSync("git checkout -b shipit/parent-desc", { cwd: parentDir, stdio: "pipe" });
    return { parentDir, remoteUrl };
  }

  async function forkWithReport(
    parentDir: string,
    remoteUrl: string,
    resolveRemoteCredential?: GitRemoteCredentialResolver,
    bareCacheDir = path.join(tmpDir, "no-such-cache"),
  ) {
    const rows = new Map<string, Row>([[
      "parent-id",
      { id: "parent-id", title: "Parent", workspaceDir: parentDir, branch: "shipit/parent-desc", remoteUrl },
    ]]);
    const upsert = (id: string, patch: Partial<Row>) =>
      rows.set(id, { id, title: "", ...rows.get(id), ...patch });
    const notices: { sessionId: string; notice: string }[] = [];
    const warnings: string[] = [];
    const manager = {
      get: (id: string) => rows.get(id),
      list: () => [...rows.values()],
      track: (id: string, title?: string, workspaceDir?: string) =>
        upsert(id, { ...(title ? { title } : {}), ...(workspaceDir ? { workspaceDir } : {}) }),
      setBranch: (id: string, branch: string) => upsert(id, { branch }),
      setRemoteUrl: (id: string, url: string) => upsert(id, { remoteUrl: url }),
      setWarm: () => {},
      rename: (id: string, title: string) => upsert(id, { title }),
      setBranchRenamed: () => {},
    } as unknown as SessionManager;

    const sessionsRoot = path.join(path.dirname(parentDir), "sessions");
    fs.mkdirSync(sessionsRoot, { recursive: true });
    const result = await forkSession(
      manager,
      () => bareCacheDir,
      sessionsRoot,
      { authenticated: false, configureGitCredentials: () => {} },
      "parent-id",
      parentDir,
      "shipit/forkslug",
      undefined,
      "Forked",
      {
        sessionManager: manager,
        runnerRegistry: { get: () => undefined } as never,
        repoStore: { touch: () => {} } as never,
        createGitManager: (dir: string) => new GitManager(dir),
        sseBroadcast: () => {},
      },
      resolveRemoteCredential,
      {
        warn: (message) => warnings.push(message),
        noticeForAgent: (sessionId, notice) => notices.push({ sessionId, notice }),
      },
    );
    return { result, notices, warnings };
  }

  // The fork has no row when it pulls; its secret must not be looked up by its origin.
  it("names the parent's repository to the pull, for a declared LFS host's secret", async () => {
    const { parentDir, remoteUrl } = setupParent();
    await forkWithReport(parentDir, remoteUrl);
    const call = vi.mocked(materializeLfsWithWarning).mock.calls.at(-1);
    expect(call?.[3]).toEqual({ repoUrl: remoteUrl });
  });

  it("parks a notice on the NEW session when the pull left stubs behind", async () => {
    const { parentDir, remoteUrl } = setupParent();
    vi.mocked(materializeLfsWithWarning).mockResolvedValueOnce({
      status: "failed", usesLfs: true, failure: "no-credential",
      warning: "git lfs pull exited 2: could not read Username",
    });

    const { result, notices } = await forkWithReport(parentDir, remoteUrl);

    expect(result.session.workspaceDir).toBeTruthy();
    expect(notices).toHaveLength(1);
    expect(notices[0].sessionId).toBe(result.session.id);
    expect(notices[0].sessionId).not.toBe("parent-id");
    expect(notices[0].notice).toBe("[System] LFS-UNRESOLVED-NOTICE");
  });

  it("parks a notice for every non-materialized status, not just a failed pull", async () => {
    for (const status of ["disabled", "binary-missing", "failed"] as const) {
      const { parentDir, remoteUrl } = setupParent(status);
      vi.mocked(materializeLfsWithWarning).mockResolvedValueOnce({ status, usesLfs: true });
      const { notices } = await forkWithReport(parentDir, remoteUrl);
      expect(notices, `status ${status} must be reported`).toHaveLength(1);
    }
  });

  it("says nothing when the content materialized, or the repo does not use LFS", async () => {
    for (const result of [
      { status: "materialized" as const, usesLfs: true },
      { status: "not-an-lfs-repo" as const, usesLfs: false },
    ]) {
      const { parentDir, remoteUrl } = setupParent(result.status);
      vi.mocked(materializeLfsWithWarning).mockResolvedValueOnce(result);
      const { notices, warnings } = await forkWithReport(parentDir, remoteUrl);
      expect(notices, `status ${result.status} must stay silent`).toEqual([]);
      expect(warnings).toEqual([]);
    }
  });

  it("links its LFS objects from the shared store, so its pull downloads nothing (docs/232-shared-lfs-object-store)", async () => {
    const { parentDir, remoteUrl } = setupParent("seed");
    // The orchestrator's git skips smudge (docs/231-git-lfs-support §2).
    execSync('git config --global filter.lfs.smudge "git-lfs smudge --skip -- %f"', { stdio: "pipe" });
    execSync('git config --global filter.lfs.process "git-lfs filter-process --skip"', { stdio: "pipe" });
    fs.writeFileSync(path.join(parentDir, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    // Nothing listens here, so a pull that needed any object would fail.
    fs.writeFileSync(path.join(parentDir, ".lfsconfig"), "[lfs]\n\turl = http://127.0.0.1:9/lfs\n");
    const content = Buffer.from("binary asset\n");
    fs.writeFileSync(path.join(parentDir, "art.bin"), content);
    execSync("git add -A && git commit -q -m art", { cwd: parentDir, stdio: "pipe" });
    const pointer = execSync("git cat-file -p HEAD:art.bin", { cwd: parentDir }).toString();
    const oid = /oid sha256:([0-9a-f]{64})/.exec(pointer)?.[1] ?? "";
    const objectIn = (lfsObjects: string) => path.join(lfsObjects, oid.slice(0, 2), oid.slice(2, 4), oid);

    const cacheDir = path.join(tmpDir, "seed", "cache.git");
    execSync(`git clone -q --bare ${remoteUrl} ${cacheDir}`, { stdio: "pipe" });
    const cacheObject = objectIn(path.join(cacheDir, "lfs", "objects"));
    fs.mkdirSync(path.dirname(cacheObject), { recursive: true });
    fs.copyFileSync(objectIn(path.join(parentDir, ".git", "lfs", "objects")), cacheObject);

    // eslint-disable-next-line no-restricted-syntax -- vitest's importActual generic requires an inline import() type
    const actualUid = await vi.importActual<typeof import("../session-worker-uid.js")>("../session-worker-uid.js");
    const objectPresentAt: { call: string; target: string; present: boolean }[] = [];
    const record = (call: string, target: string) => objectPresentAt.push({
      call, target, present: fs.existsSync(objectIn(path.join(target, ".git", "lfs", "objects"))),
    });
    vi.mocked(chownTreeToSessionWorker).mockImplementationOnce((target, owner) => {
      record("full chown", target);
      actualUid.chownTreeToSessionWorker(target, owner);
    });
    vi.mocked(chownWorkspaceGitToSessionWorker).mockImplementationOnce((target, deps) => {
      record("git handback", target);
      actualUid.chownWorkspaceGitToSessionWorker(target, deps);
    });
    // eslint-disable-next-line no-restricted-syntax -- vitest's importActual generic requires an inline import() type
    const actualLfs = await vi.importActual<typeof import("../git-lfs.js")>("../git-lfs.js");
    vi.mocked(materializeLfsWithWarning).mockImplementationOnce(actualLfs.materializeLfsWithWarning);

    const { result, notices, warnings } = await forkWithReport(parentDir, remoteUrl, undefined, cacheDir);

    const forkDir = result.session.workspaceDir ?? "";
    // A recursive chown after the link would take the shared store's inodes, and without the
    // handback the fork could not write into the fanout directories the link created
    // (docs/272-shared-cache-ownership).
    expect(objectPresentAt).toEqual([
      { call: "full chown", target: forkDir, present: false },
      { call: "git handback", target: forkDir, present: true },
    ]);
    expect(fs.statSync(objectIn(path.join(forkDir, ".git", "lfs", "objects"))).ino)
      .toBe(fs.statSync(cacheObject).ino);
    expect(fs.readFileSync(path.join(forkDir, "art.bin"))).toEqual(content);
    expect(warnings).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("resolves a credential for its `fetch origin`, scoped to its own workspace", async () => {
    const { parentDir } = setupParent("cred");
    const remoteUrl = "https://github.com/acme/widgets.git";
    const resolver: GitRemoteCredentialResolver = () => Promise.resolve(null);
    const { result } = await forkWithReport(parentDir, remoteUrl, resolver);

    expect(resolveTreeRemoteCredential).toHaveBeenCalledWith(
      result.session.workspaceDir,
      "origin",
      resolver,
    );
  });

  it("does not show the parent's local branch as a remote one when the refresh fails", async () => {
    const { parentDir } = setupParent("offline");
    const parentGit = (command: string): string =>
      execSync(`git ${command}`, { cwd: parentDir, encoding: "utf8", stdio: "pipe" }).trim();
    parentGit("branch shipit/other-local");
    parentGit("commit --allow-empty -m Unpushed");
    const { result, warnings } = await forkWithReport(parentDir, `file://${path.join(tmpDir, "gone.git")}`);
    const refs = execSync("git for-each-ref --format='%(refname)' refs/remotes/origin", {
      cwd: result.session.workspaceDir, encoding: "utf8",
    });

    expect(warnings.join("\n")).toContain("could not fetch the latest branches");
    expect(refs).toContain("refs/remotes/origin/main");
    expect(refs).not.toContain("shipit/parent-desc");
  });

  it("neither resolves one nor shows remote branches when the parent has no remote at all", async () => {
    const parentDir = path.join(tmpDir, "sandbox");
    fs.mkdirSync(parentDir, { recursive: true });
    execSync("git init -b main", { cwd: parentDir, stdio: "pipe" });
    fs.writeFileSync(path.join(parentDir, "a.txt"), "a\n");
    execSync("git add -A && git commit -m Initial", { cwd: parentDir, stdio: "pipe" });
    execSync("git checkout -b shipit/parent-desc", { cwd: parentDir, stdio: "pipe" });

    const rows = new Map([["parent-id", {
      id: "parent-id", title: "Parent", workspaceDir: parentDir, branch: "shipit/parent-desc",
    }]]);
    const manager = {
      get: (id: string) => rows.get(id),
      list: () => [...rows.values()],
      track: () => {}, setBranch: () => {}, setRemoteUrl: () => {},
      setWarm: () => {}, rename: () => {}, setBranchRenamed: () => {},
    } as unknown as SessionManager;
    const sessionsRoot = path.join(tmpDir, "sandbox-sessions");
    fs.mkdirSync(sessionsRoot, { recursive: true });

    await forkSession(
      manager, () => path.join(tmpDir, "no-such-cache"),
      sessionsRoot, { authenticated: false, configureGitCredentials: () => {} },
      "parent-id", parentDir, "shipit/forkslug", undefined, "Forked",
      {
        sessionManager: manager,
        runnerRegistry: { get: () => undefined } as never,
        repoStore: { touch: () => {} } as never,
        createGitManager: (dir: string) => new GitManager(dir),
        sseBroadcast: () => {},
      },
      () => Promise.resolve(null),
    );

    expect(resolveTreeRemoteCredential).not.toHaveBeenCalled();
    const [forkId] = fs.readdirSync(sessionsRoot);
    expect(execSync("git for-each-ref refs/remotes/origin", {
      cwd: path.join(sessionsRoot, forkId, "workspace"), encoding: "utf8",
    })).toBe("");
  });
});
