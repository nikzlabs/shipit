import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import {
  fetchAndResolveDefaultBranch,
  isGitAuthError,
  isNoAccessError,
  isWorkspaceCloneInSyncWithCache,
  stripUrlCredentials,
  stripRemoteUrlCredentials,
  hasUrlCredentials,
  canonicalRepoKey,
  ownerRepoFromRepoId,
  parseGitHubRemote,
  repoId,
  repoIdFromSpelling,
  repositoryAddress,
  repoUrlToHash,
  syncLocalDefaultBranchToOrigin,
  pushToOrigin,
  type PushSkip,
} from "./git-utils.js";
import { GitManager } from "../shared/git.js";

function git(cwd: string, args: string): string {
  return execSync(`git ${args}`, { cwd, stdio: ["ignore", "pipe", "ignore"] })
    .toString()
    .trim();
}

function commitFile(repoDir: string, name: string, content: string, message: string): string {
  fs.writeFileSync(path.join(repoDir, name), content);
  git(repoDir, "add -A");
  git(repoDir, `commit -m "${message}" --no-gpg-sign`);
  return git(repoDir, "rev-parse HEAD");
}

let tmpDir: string;
let remoteDir: string;
let cacheDir: string;
let workspaceDir: string;

function useRemoteRepo(): void {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-git-utils-"));
    remoteDir = path.join(tmpDir, "remote");
    cacheDir = path.join(tmpDir, "cache");
    workspaceDir = path.join(tmpDir, "workspace");

    fs.mkdirSync(remoteDir, { recursive: true });
    git(remoteDir, "init");
    git(remoteDir, "checkout -b main");
    git(remoteDir, "config user.email test@test");
    git(remoteDir, "config user.name test");
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch { /* ignore */ }
  });
}

describe("stripRemoteUrlCredentials", () => {
  it("removes every shape a credential reaches a stored remote URL in", () => {
    for (const [typed, stored] of [
      ["https://x-access-token:pw@github.com/o/r.git", "https://github.com/o/r.git"],
      ["https://u:pw@github.com/o/r.git", "https://github.com/o/r.git"],
      ["https://github.com/o/r.git?access_token=pw", "https://github.com/o/r.git"],
      ["https://github.com/o/r.git#tok=pw", "https://github.com/o/r.git"],
      ["ssh://git:pw@example.com/o/r.git", "ssh://git@example.com/o/r.git"],
      ["ssh://git@github.com/o/r.git", "ssh://git@github.com/o/r.git"],
    ] as const) {
      expect(stripRemoteUrlCredentials(typed)).toBe(stored);
    }
  });

  it("returns a clean or unparseable URL byte-for-byte", () => {
    for (const url of [
      "https://github.com/o/r.git",
      "https://github.com",
      "git@github.com:acme/shipit.git",
      "  https://github.com/o/r.git  ",
    ]) {
      expect(stripRemoteUrlCredentials(url)).toBe(url.trim());
    }
  });

  it("agrees with hasUrlCredentials on what a credential is", () => {
    expect(hasUrlCredentials("https://u:pw@github.com/o/r.git")).toBe(true);
    expect(hasUrlCredentials("https://github.com/o/r.git?access_token=pw")).toBe(true);
    expect(hasUrlCredentials("ssh://git:pw@example.com/o/r.git")).toBe(true);
    expect(hasUrlCredentials("https://github.com/o/r.git")).toBe(false);
    expect(hasUrlCredentials("git@github.com:acme/shipit.git")).toBe(false);
  });
});

describe("repoUrlToHash", () => {
  it("hashes the two spellings of one repository to the same directory", () => {
    expect(repoUrlToHash("https://x-access-token:pw@github.com/acme/shipit.git"))
      .toBe(repoUrlToHash("https://github.com/acme/shipit.git"));
  });

  it("still separates different repositories", () => {
    expect(repoUrlToHash("https://github.com/acme/a.git"))
      .not.toBe(repoUrlToHash("https://github.com/acme/b.git"));
  });
});

describe("stripUrlCredentials", () => {
  it("removes embedded userinfo from an HTTPS URL", () => {
    expect(
      stripUrlCredentials("https://x-access-token:github_pat_ABC@github.com/acme/shipit.git"),
    ).toBe("https://github.com/acme/shipit.git");
  });

  it("leaves a clean HTTPS URL untouched", () => {
    expect(stripUrlCredentials("https://github.com/acme/shipit.git")).toBe(
      "https://github.com/acme/shipit.git",
    );
  });

  it("leaves an scp-style SSH remote untouched", () => {
    expect(stripUrlCredentials("git@github.com:acme/shipit.git")).toBe(
      "git@github.com:acme/shipit.git",
    );
  });
});

describe("repoIdFromSpelling", () => {
  it("reads the shorthand and every spelling repoId reads", () => {
    for (const text of ["Acme/ShipIt", "acme/shipit.git", " acme/shipit/ ", "git@github.com:acme/shipit.git", "https://github.com/acme/shipit"]) {
      expect(repoIdFromSpelling(text), text).toBe("github:acme/shipit");
    }
    for (const text of ["", "shipit", "a/b/c", "https://evil.example/github.com/acme/shipit"]) {
      expect(repoIdFromSpelling(text), text).toBeNull();
    }
  });
});

describe("repoId", () => {
  it("collapses the spellings canonicalRepoKey does not", () => {
    const id = "github:acme/shipit";
    expect(repoId("https://github.com/acme/shipit")).toBe(id);
    expect(repoId("https://github.com/Acme/ShipIt")).toBe(id);
    expect(repoId("https://github.com/acme/shipit.git")).toBe(id);
    expect(repoId("https://github.com/acme/shipit/")).toBe(id);
    expect(repoId("git@github.com:acme/shipit.git")).toBe(id);
    expect(repoId("ssh://git@github.com/acme/shipit.git")).toBe(id);
    expect(new Set([
      canonicalRepoKey("https://github.com/Acme/ShipIt"),
      canonicalRepoKey("https://github.com/acme/shipit"),
      canonicalRepoKey("git@github.com:acme/shipit.git"),
    ]).size).toBe(3);
  });

  it("keeps dots inside a repository name", () => {
    expect(repoId("https://github.com/acme/my.git.tools")).toBe("github:acme/my.git.tools");
    expect(repoId("https://github.com/acme/foo.bar.git")).toBe("github:acme/foo.bar");
  });

  it("refuses anything it cannot parse with certainty", () => {
    expect(repoId("https://evil.example.com/github.com/acme/shipit")).toBeNull();
    expect(repoId("https://github.com.evil.example/acme/shipit")).toBeNull();
    expect(repoId("https://gitlab.com/acme/shipit")).toBeNull();
    expect(repoId("https://github.com/acme")).toBeNull();
    expect(repoId("https://github.com/acme/shipit/extra")).toBeNull();
    expect(repoId("")).toBeNull();
    expect(repoId("not a url")).toBeNull();
  });

  it("accepts a host spelled in any case — DNS is case-insensitive", () => {
    const id = "github:acme/shipit";
    expect(repoId("https://GitHub.com/acme/shipit.git")).toBe(id);
    expect(repoId("https://GITHUB.COM/Acme/ShipIt")).toBe(id);
    expect(repoId("git@GitHub.com:acme/shipit.git")).toBe(id);
    expect(repoId("https://github.com/acme/shipit.GIT")).toBe(id);
    expect(repoId("https://GitHub.com.evil.example/acme/shipit")).toBeNull();
  });

  it("reads http, userinfo and a query as the same repository — deliberately", () => {
    const id = "github:acme/shipit";
    expect(repoId("http://github.com/acme/shipit")).toBe(id);
    expect(repoId("https://github.com/acme/shipit?x=1")).toBe(id);
    expect(repoId("https://github.com/acme/shipit#readme")).toBe(id);
  });

  it("does not collapse distinct repositories", () => {
    expect(repoId("https://github.com/acme/shipit")).not.toBe(
      repoId("https://github.com/acme/other"),
    );
    expect(repoId("https://github.com/acme/shipit")).not.toBe(
      repoId("https://github.com/other/shipit"),
    );
  });
});

describe("repositoryAddress", () => {
  it("gives every spelling of a GitHub repository one address, and no login of another one", () => {
    for (const url of [
      "git@github.com:Acme/ShipIt.git", "ssh://git@github.com/acme/shipit", "https://x:token@github.com/Acme/ShipIt.git",
    ]) expect(repositoryAddress(url)).toBe("https://github.com/acme/shipit");
    expect(repositoryAddress("https://user:token@git.example/Team/Repo.git")).toBe("https://git.example/Team/Repo");
    expect(repositoryAddress("git@git.example:Team/API.git")).toBe("git@git.example:Team/API");
    expect(repositoryAddress("ssh://alice:pw@git.example/~/api.git")).toBe("ssh://alice@git.example/~/api");
  });
});

describe("canonicalRepoKey", () => {
  it("collapses credentialed, cased, and .git-suffixed forms to one key", () => {
    const clean = canonicalRepoKey("https://github.com/acme/shipit.git");
    expect(canonicalRepoKey("https://x:github_pat_X@github.com/acme/shipit")).toBe(clean);
    expect(canonicalRepoKey("https://GitHub.com/acme/shipit.git")).toBe(clean);
    expect(canonicalRepoKey("https://github.com/acme/shipit/")).toBe(clean);
  });

  it("does not collapse distinct repos", () => {
    expect(canonicalRepoKey("https://github.com/acme/shipit.git")).not.toBe(
      canonicalRepoKey("https://github.com/acme/other.git"),
    );
  });
});

describe("fetchAndResolveDefaultBranch", () => {
  useRemoteRepo();

  it("resolves to the remote's latest commit after fetching — not the stale clone's HEAD", async () => {
    const c1 = commitFile(remoteDir, "shipit.yaml", "agent:\n  memory: 1024\n", "c1");

    git(tmpDir, `clone "${remoteDir}" "${workspaceDir}"`);
    expect(git(workspaceDir, "rev-parse HEAD")).toBe(c1);

    const c2 = commitFile(remoteDir, "shipit.yaml", "agent:\n  memory: 3072\n", "c2");
    expect(c2).not.toBe(c1);

    vi.stubEnv("PAGER", "cat");
    vi.stubEnv("GIT_PAGER", "cat");
    let result: Awaited<ReturnType<typeof fetchAndResolveDefaultBranch>>;
    try {
      result = await fetchAndResolveDefaultBranch(workspaceDir);
    } finally {
      vi.unstubAllEnvs();
    }
    const { resetTarget, fetched } = result;

    expect(fetched).toBe(true);
    expect(resetTarget).toBe(c2);
    expect(git(workspaceDir, `rev-parse ${resetTarget}`)).toBe(c2);
  });

  it("skipFetch resolves from local refs without hitting the network (docs/145)", async () => {
    const c1 = commitFile(remoteDir, "shipit.yaml", "agent:\n  memory: 1024\n", "c1");
    git(tmpDir, `clone "${remoteDir}" "${workspaceDir}"`);
    expect(git(workspaceDir, "rev-parse HEAD")).toBe(c1);

    const c2 = commitFile(remoteDir, "shipit.yaml", "agent:\n  memory: 3072\n", "c2");
    expect(c2).not.toBe(c1);

    const { resetTarget, fetched, authError } = await fetchAndResolveDefaultBranch(
      workspaceDir,
      undefined,
      { skipFetch: true },
    );

    expect(fetched).toBe(false);
    expect(authError).toBe(false);
    expect(resetTarget).toBeDefined();
    expect(git(workspaceDir, `rev-parse ${resetTarget}`)).toBe(c1);
  });

  it("falls back to local origin refs when the remote is unreachable (fetched: false)", async () => {
    const c1 = commitFile(remoteDir, "shipit.yaml", "agent:\n  memory: 1024\n", "c1");
    git(tmpDir, `clone "${remoteDir}" "${workspaceDir}"`);

    git(workspaceDir, `remote set-url origin "${path.join(tmpDir, "does-not-exist")}"`);

    const { resetTarget, fetched, authError } = await fetchAndResolveDefaultBranch(workspaceDir);

    expect(fetched).toBe(false);
    expect(authError).toBe(false);
    expect(resetTarget).toBeDefined();
    expect(git(workspaceDir, `rev-parse ${resetTarget}`)).toBe(c1);
  });
});

describe("isWorkspaceCloneInSyncWithCache", () => {
  useRemoteRepo();

  it("returns true when the clone was just cut from the bare cache (HEADs agree)", async () => {
    commitFile(remoteDir, "README.md", "# c1\n", "c1");

    git(tmpDir, `clone --bare "${remoteDir}" "${cacheDir}"`);
    git(tmpDir, `clone --local "${cacheDir}" "${workspaceDir}"`);

    expect(await isWorkspaceCloneInSyncWithCache(workspaceDir, cacheDir)).toBe(true);
  });

  it("returns false after the cache advances past the warm clone (the long-idle-pool regression)", async () => {
    commitFile(remoteDir, "README.md", "# c1\n", "c1");
    git(tmpDir, `clone --bare "${remoteDir}" "${cacheDir}"`);
    git(tmpDir, `clone --local "${cacheDir}" "${workspaceDir}"`);

    commitFile(remoteDir, "README.md", "# c2\n", "c2");
    git(cacheDir, "fetch --force origin main:main");

    expect(await isWorkspaceCloneInSyncWithCache(workspaceDir, cacheDir)).toBe(false);
  });

  it("returns false when the cache directory is missing", async () => {
    commitFile(remoteDir, "README.md", "# c1\n", "c1");
    git(tmpDir, `clone "${remoteDir}" "${workspaceDir}"`);
    expect(await isWorkspaceCloneInSyncWithCache(workspaceDir, path.join(tmpDir, "missing-cache"))).toBe(false);
  });

  it("falls back to origin/main when the clone has no origin/HEAD symbolic ref", async () => {
    commitFile(remoteDir, "README.md", "# c1\n", "c1");
    git(tmpDir, `clone --bare "${remoteDir}" "${cacheDir}"`);
    git(tmpDir, `clone --local "${cacheDir}" "${workspaceDir}"`);

    git(workspaceDir, "symbolic-ref -d refs/remotes/origin/HEAD");

    expect(await isWorkspaceCloneInSyncWithCache(workspaceDir, cacheDir)).toBe(true);
  });
});

describe("syncLocalDefaultBranchToOrigin", () => {
  useRemoteRepo();

  it("moves local `main` up to origin/main after the branch was cut from a stale snapshot", async () => {
    const c1 = commitFile(remoteDir, "README.md", "# c1\n", "c1");
    git(tmpDir, `clone --bare "${remoteDir}" "${cacheDir}"`);
    git(tmpDir, `clone --local "${cacheDir}" "${workspaceDir}"`);
    git(workspaceDir, `remote set-url origin "${remoteDir}"`);
    expect(git(workspaceDir, "rev-parse main")).toBe(c1);

    const c2 = commitFile(remoteDir, "README.md", "# c2\n", "c2");
    git(workspaceDir, "fetch origin");
    git(workspaceDir, "checkout -b shipit/test origin/main");
    expect(git(workspaceDir, "rev-parse HEAD")).toBe(c2);
    expect(git(workspaceDir, "rev-parse main")).toBe(c1);

    await syncLocalDefaultBranchToOrigin(workspaceDir);

    expect(git(workspaceDir, "rev-parse main")).toBe(c2);
    expect(git(workspaceDir, "log main..HEAD --oneline")).toBe("");
  });

  it("refuses to move the checked-out default branch (no working-tree disturbance)", async () => {
    const c1 = commitFile(remoteDir, "README.md", "# c1\n", "c1");
    git(tmpDir, `clone "${remoteDir}" "${workspaceDir}"`);
    const c2 = commitFile(remoteDir, "README.md", "# c2\n", "c2");
    git(workspaceDir, "fetch origin");
    expect(git(workspaceDir, "rev-parse main")).toBe(c1);
    expect(c2).not.toBe(c1);

    await syncLocalDefaultBranchToOrigin(workspaceDir);

    expect(git(workspaceDir, "rev-parse main")).toBe(c1);
  });

  it("leaves the local default branch alone when it holds commits origin does not", async () => {
    commitFile(remoteDir, "README.md", "# c1\n", "c1");
    git(tmpDir, `clone "${remoteDir}" "${workspaceDir}"`);
    git(workspaceDir, "config user.email test@test");
    git(workspaceDir, "config user.name test");
    const localOnly = commitFile(workspaceDir, "local.txt", "reached no remote\n", "local");
    git(workspaceDir, "checkout -q -b shipit/test");

    commitFile(remoteDir, "README.md", "# c2\n", "c2");
    git(workspaceDir, "fetch origin");

    await syncLocalDefaultBranchToOrigin(workspaceDir);

    expect(git(workspaceDir, "rev-parse main")).toBe(localOnly);
  });

  it("measures the branch, not a tag that shares its name", async () => {
    const c1 = commitFile(remoteDir, "README.md", "# c1\n", "c1");
    git(tmpDir, `clone "${remoteDir}" "${workspaceDir}"`);
    git(workspaceDir, "config user.email test@test");
    git(workspaceDir, "config user.name test");
    const localOnly = commitFile(workspaceDir, "local.txt", "reached no remote\n", "local");
    git(workspaceDir, "checkout -q -b shipit/test");
    // A bare `main` resolves to the tag, so the ahead-count would be measured against
    // c1 while the write would land on the branch — discarding `localOnly`.
    git(workspaceDir, `tag main ${c1}`);

    commitFile(remoteDir, "README.md", "# c2\n", "c2");
    git(workspaceDir, "fetch origin");

    await syncLocalDefaultBranchToOrigin(workspaceDir);

    expect(git(workspaceDir, "rev-parse refs/heads/main")).toBe(localOnly);
  });

  it("creates the local default branch when the checkout has none", async () => {
    commitFile(remoteDir, "README.md", "# c1\n", "c1");
    git(tmpDir, `clone "${remoteDir}" "${workspaceDir}"`);
    git(workspaceDir, "checkout -q -b shipit/test");
    git(workspaceDir, "update-ref -d refs/heads/main");

    const c2 = commitFile(remoteDir, "README.md", "# c2\n", "c2");
    git(workspaceDir, "fetch origin");

    await syncLocalDefaultBranchToOrigin(workspaceDir);

    expect(git(workspaceDir, "rev-parse refs/heads/main")).toBe(c2);
  });

  it("is a no-op when there is no origin default branch to resolve", async () => {
    commitFile(remoteDir, "README.md", "# c1\n", "c1");
    git(tmpDir, `init "${workspaceDir}"`);
    git(workspaceDir, "checkout -b shipit/test");
    git(workspaceDir, "config user.email test@test");
    git(workspaceDir, "config user.name test");
    commitFile(workspaceDir, "a.txt", "a\n", "a");

    const refs = git(workspaceDir, "for-each-ref");

    await syncLocalDefaultBranchToOrigin(workspaceDir);

    expect(refs).toContain("refs/heads/shipit/test");
    expect(git(workspaceDir, "for-each-ref")).toBe(refs);
  });
});

/**
 * The auto-push target is whatever is checked out. Such a push cannot rewind — git
 * declines a non-fast-forward — but it would put a turn's commit on the base under
 * no pull request (docs/312-base-branch-push-protection req 7).
 */
describe("pushToOrigin", () => {
  let tmpDir: string;
  let remoteDir: string;
  let workDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-push-origin-"));
    remoteDir = path.join(tmpDir, "remote.git");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(remoteDir, { recursive: true });
    git(tmpDir, `init --bare -b main "${remoteDir}"`);

    const seed = path.join(tmpDir, "seed");
    fs.mkdirSync(seed, { recursive: true });
    git(seed, "init -b main");
    git(seed, "config user.email test@test");
    git(seed, "config user.name test");
    commitFile(seed, "README.md", "# seed\n", "seed");
    git(seed, `push "${remoteDir}" main:main`);

    git(tmpDir, `clone "${remoteDir}" "${workDir}"`);
    git(workDir, "config user.email test@test");
    git(workDir, "config user.name test");
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch { /* ignore */ }
  });

  it("pushes the session's own branch", async () => {
    git(workDir, "checkout -q -b shipit/work");
    commitFile(workDir, "a.txt", "a\n", "a");

    const skips: PushSkip[] = [];
    const branch = await pushToOrigin(new GitManager(workDir), "shipit/work", (s) => skips.push(s));

    expect(branch).toBe("shipit/work");
    expect(skips).toEqual([]);
    expect(git(remoteDir, "rev-parse refs/heads/shipit/work")).toBe(git(workDir, "rev-parse HEAD"));
  });

  /**
   * A template session starts on a local `main` with no recorded branch, and the
   * user points it at an empty repository. `getDefaultBranch()` answers "main"
   * from its own fallback there, so refusing on that guess alone would stop a new
   * project ever publishing. Nothing on that remote can be lost: nothing is on it.
   */
  it("pushes a local `main` when origin has no such branch to be the default", async () => {
    const emptyRemote = path.join(tmpDir, "empty.git");
    const fresh = path.join(tmpDir, "fresh");
    fs.mkdirSync(fresh, { recursive: true });
    git(tmpDir, `init --bare -b main "${emptyRemote}"`);
    git(fresh, "init -b main");
    git(fresh, "config user.email test@test");
    git(fresh, "config user.name test");
    git(fresh, `remote add origin "${emptyRemote}"`);
    commitFile(fresh, "README.md", "# new project\n", "initial");

    const skips: PushSkip[] = [];
    const branch = await pushToOrigin(new GitManager(fresh), undefined, (s) => skips.push(s));

    expect(skips).toEqual([]);
    expect(branch).toBe("main");
    expect(git(emptyRemote, "rev-parse refs/heads/main")).toBe(git(fresh, "rev-parse HEAD"));
  });

  describe("on a branch that the remote already had", () => {
    beforeEach(() => {
      git(remoteDir, "branch stable main");
      git(workDir, "fetch -q origin");
      git(workDir, "checkout -q stable");
      commitFile(workDir, "a.txt", "a\n", "a");
    });

    it("refuses it, reports it, and leaves the remote where it was", async () => {
      const skips: PushSkip[] = [];
      const branch = await pushToOrigin(new GitManager(workDir), "shipit/work", (s) => skips.push(s));

      expect(branch).toBeNull();
      expect(skips).toEqual([{ reason: "shared-branch", message: expect.stringContaining("`stable`") }]);
      expect(git(remoteDir, "rev-parse refs/heads/stable")).toBe(git(remoteDir, "rev-parse refs/heads/main"));
    });

    it("does not restore commits that were removed from it since the last fetch", async () => {
      git(workDir, "push -q origin stable");
      git(workDir, "update-ref -d refs/remotes/origin/stable");
      git(workDir, "fetch -q origin");
      git(remoteDir, "branch -f stable main");

      const skips: PushSkip[] = [];
      expect(await pushToOrigin(new GitManager(workDir), "shipit/work", (s) => skips.push(s))).toBeNull();

      expect(skips).toHaveLength(1);
      expect(git(remoteDir, "rev-parse refs/heads/stable")).toBe(git(remoteDir, "rev-parse refs/heads/main"));
    });

    it("pushes it when it is recorded as the session's own", async () => {
      expect(await pushToOrigin(new GitManager(workDir), "stable")).toBe("stable");
      expect(git(remoteDir, "rev-parse refs/heads/stable")).toBe(git(workDir, "rev-parse HEAD"));
    });
  });

  it("keeps pushing a branch this checkout published, although another one is recorded", async () => {
    git(workDir, "checkout -q -b by-hand");
    commitFile(workDir, "a.txt", "a\n", "a");
    expect(await pushToOrigin(new GitManager(workDir), "shipit/work")).toBe("by-hand");
    commitFile(workDir, "b.txt", "b\n", "b");
    expect(await pushToOrigin(new GitManager(workDir), "shipit/work")).toBe("by-hand");
    expect(git(remoteDir, "rev-parse refs/heads/by-hand")).toBe(git(workDir, "rev-parse HEAD"));
  });

  it("refuses the default branch, reports it, and leaves the remote where it was", async () => {
    const before = git(remoteDir, "rev-parse refs/heads/main");
    commitFile(workDir, "a.txt", "a\n", "a");

    const skips: PushSkip[] = [];
    const branch = await pushToOrigin(new GitManager(workDir), "shipit/work", (s) => skips.push(s));

    expect(branch).toBeNull();
    expect(skips).toHaveLength(1);
    expect(skips[0].reason).toBe("shared-branch");
    expect(skips[0].message).toContain("default branch");
    expect(git(remoteDir, "rev-parse refs/heads/main")).toBe(before);
  });
});

describe("isGitAuthError", () => {
  it("recognizes the standard GitHub credential-failure strings (remote rejection only)", () => {
    expect(isGitAuthError(new Error(
      "remote: Invalid username or token. Password authentication is not supported for Git operations.\n" +
      "fatal: Authentication failed for 'https://github.com/foo/bar.git/'",
    ))).toBe(true);
    expect(isGitAuthError(new Error("Bad credentials"))).toBe(true);
    expect(isGitAuthError(new Error("HTTP/1.1 401 Unauthorized"))).toBe(true);
  });

  it("does NOT match 'no credentials sent' errors — those are client-side config problems, not remote rejection", () => {
    expect(isGitAuthError(new Error("could not read Username for 'https://github.com'"))).toBe(false);
    expect(isGitAuthError(new Error("fatal: could not read Username for 'https://github.com': terminal prompts disabled"))).toBe(false);
  });

  it("does not match unrelated git errors", () => {
    expect(isGitAuthError(new Error("Could not resolve host: github.com"))).toBe(false);
    expect(isGitAuthError(new Error("non-fast-forward update"))).toBe(false);
    expect(isGitAuthError(new Error("merge conflict in foo.ts"))).toBe(false);
    expect(isGitAuthError(undefined)).toBe(false);
  });
});

describe("isNoAccessError", () => {
  it("covers a read that had no credential to send, unlike isGitAuthError", () => {
    expect(isNoAccessError(new Error("fatal: could not read Username for 'https://github.com': terminal prompts disabled"))).toBe(true);
    expect(isNoAccessError(new Error("Could not resolve host: github.com"))).toBe(false);
  });
});

describe("parseGitHubRemote", () => {
  it("keeps a dotted repository name whole, and agrees with repoId", () => {
    expect(parseGitHubRemote("https://github.com/acme/foo.bar.git"))
      .toEqual({ owner: "acme", repo: "foo.bar" });
    expect(parseGitHubRemote("git@github.com:acme/foo.bar.git"))
      .toEqual({ owner: "acme", repo: "foo.bar" });
    expect(repoId("https://github.com/acme/foo.bar.git")).toBe("github:acme/foo.bar");
  });

  it("still strips a terminal .git and stops at a path separator", () => {
    expect(parseGitHubRemote("https://github.com/acme/repo.git")).toEqual({ owner: "acme", repo: "repo" });
    expect(parseGitHubRemote("https://github.com/acme/repo")).toEqual({ owner: "acme", repo: "repo" });
    expect(parseGitHubRemote("https://github.com/acme/repo/pull/3")).toEqual({ owner: "acme", repo: "repo" });
    expect(parseGitHubRemote("git@github.com:acme/repo.git")).toEqual({ owner: "acme", repo: "repo" });
  });

  it("accepts a host spelled in any case, as repoId does", () => {
    expect(parseGitHubRemote("https://GitHub.com/Acme/app")).toEqual({ owner: "Acme", repo: "app" });
    expect(parseGitHubRemote("git@GitHub.com:Acme/app.git")).toEqual({ owner: "Acme", repo: "app" });
  });

  it("answers null for a non-GitHub remote", () => {
    expect(parseGitHubRemote("https://gitlab.com/acme/repo.git")).toBeNull();
  });
});

describe("ownerRepoFromRepoId", () => {
  it("inverts the identity, for the paths that must address a repository the session left", () => {
    expect(ownerRepoFromRepoId("github:acme/foo.bar")).toEqual({ owner: "acme", repo: "foo.bar" });
  });

  it("refuses anything that is not one", () => {
    expect(ownerRepoFromRepoId("github:acme/a/b")).toBeNull();
    expect(ownerRepoFromRepoId("acme/repo")).toBeNull();
    expect(ownerRepoFromRepoId("")).toBeNull();
  });
});
