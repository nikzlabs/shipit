import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseManager } from "../shared/database.js";
import { RepoStore } from "./repo-store.js";
import { SecretStore } from "./secret-store.js";
import { SessionManager } from "./sessions.js";
import {
  clearUnrecordedRepoAddresses,
  failInterruptedClones,
  runRemoteCredentialScrub,
  runRepoMigration,
  retireWarmSessions,
  scheduleStartupTasks,
} from "./startup-tasks.js";
import { repoUrlToHash } from "./git-utils.js";

function legacyHash(repoUrl: string): string {
  return createHash("sha256").update(repoUrl).digest("hex").slice(0, 16);
}

// Use a short fake password to avoid triggering the secret scanner.
const CREDENTIALED = "https://x-access-token:pw@github.com/o/r.git";
const CLEAN = "https://github.com/o/r.git";

let dbManager: DatabaseManager;
let repoStore: RepoStore;
let sessionManager: SessionManager;
let tmpDir: string;

function makeCredentialedCheckout(name: string): string {
  const dir = path.join(tmpDir, name);
  fs.mkdirSync(dir, { recursive: true });
  execSync("git init -b main", { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["-C", dir, "remote", "add", "origin", CREDENTIALED], { stdio: "ignore" });
  return dir;
}

// Bypass the current writers, which strip credentials.
function seedLegacyRows(sessionId: string, workspaceDir?: string): void {
  dbManager.db.prepare(
    "INSERT INTO repos (url, added_at, last_used_at, status) VALUES (?, '2026-01-01', '2026-01-01', 'ready')",
  ).run(CREDENTIALED);
  sessionManager.track(sessionId, "legacy", workspaceDir);
  dbManager.db.prepare("UPDATE sessions SET remote_url = ? WHERE id = ?").run(CREDENTIALED, sessionId);
}

beforeEach(() => {
  dbManager = new DatabaseManager(":memory:");
  repoStore = new RepoStore(dbManager);
  sessionManager = new SessionManager(dbManager);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-cred-scrub-"));
});

afterEach(() => {
  dbManager.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("runRepoMigration", () => {
  const session = (id: string, url: string): void => {
    sessionManager.track(id, id, path.join(tmpDir, id));
    sessionManager.setRemoteUrl(id, url);
    fs.mkdirSync(path.join(tmpDir, repoUrlToHash(url)), { recursive: true });
  };
  const migrate = () => runRepoMigration({
    repoStore, sessionManager, getSharedRepoDir: (url) => path.join(tmpDir, repoUrlToHash(url)),
  });

  it("adds the repository of an existing session to an empty list", async () => {
    session("s1", CLEAN);
    expect(await migrate()).toEqual([CLEAN]);
    expect(repoStore.get(CLEAN)?.status).toBe("ready");
  });

  it("does not bring back a repository the user removed, which archived its sessions", async () => {
    session("s1", CLEAN);
    sessionManager.archive("s1");
    expect(await migrate()).toEqual([]);
    expect(repoStore.list()).toEqual([]);
  });
});

describe("failInterruptedClones", () => {
  it("fails a clone that a restart cut off, and removes its unfinished cache", async () => {
    const ready = "https://github.com/o/ready.git";
    repoStore.add(CLEAN);
    repoStore.add(ready);
    repoStore.setReady(ready);
    const dirFor = (url: string) => path.join(tmpDir, repoUrlToHash(url));
    for (const url of [CLEAN, ready]) {
      fs.mkdirSync(dirFor(url));
      fs.writeFileSync(path.join(dirFor(url), "HEAD"), "ref: refs/heads/main\n");
    }

    await failInterruptedClones({ repoStore, getSharedRepoDir: dirFor });

    expect(repoStore.get(CLEAN)).toMatchObject({
      status: "failed", cloneError: "The clone did not finish before ShipIt restarted.",
    });
    expect(fs.existsSync(dirFor(CLEAN))).toBe(false);
    expect(repoStore.get(ready)?.status).toBe("ready");
    expect(fs.existsSync(dirFor(ready))).toBe(true);
  });
});

describe("runRemoteCredentialScrub", () => {
  it("rewrites the repo row, the session row and the checkout's own config", async () => {
    const workspaceDir = makeCredentialedCheckout("ws");
    seedLegacyRows("s1", workspaceDir);

    const result = await runRemoteCredentialScrub({ repoStore, sessionManager });

    expect(result).toMatchObject({ repoRows: 1, sessionRows: 1, workspaces: 1 });
    expect(repoStore.list().map((r) => r.url)).toEqual([CLEAN]);
    expect(sessionManager.get("s1")?.remoteUrl).toBe(CLEAN);
    const config = fs.readFileSync(path.join(workspaceDir, ".git", "config"), "utf-8");
    expect(config).not.toContain("pw@");
    expect(
      execFileSync("git", ["-C", workspaceDir, "remote", "get-url", "origin"], { encoding: "utf-8" }).trim(),
    ).toBe(CLEAN);
  });

  it("merges rather than deletes when the clean URL is already a row", async () => {
    dbManager.db.prepare(
      `INSERT INTO repos (url, added_at, last_used_at, status, trusted, default_branch, warm_session_id)
       VALUES (?, '2026-01-01', '2026-01-01', 'ready', 1, 'trunk', 'warm-9')`,
    ).run(CREDENTIALED);
    repoStore.add(CLEAN);

    await runRemoteCredentialScrub({ repoStore, sessionManager });

    expect(repoStore.list().map((r) => r.url)).toEqual([CLEAN]);
    const survivor = repoStore.get(CLEAN)!;
    expect(repoStore.isTrusted(CLEAN)).toBe(true);
    expect(survivor.status).toBe("ready");
    expect(survivor.defaultBranch).toBe("trunk");
    expect(survivor.warmSessionId).toBe("warm-9");
  });

  it("scrubs warm sessions, which are not in listAll", async () => {
    const workspaceDir = makeCredentialedCheckout("warm-ws");
    sessionManager.track("warm-1", "Warm session", workspaceDir);
    sessionManager.setWarm("warm-1", true);
    dbManager.db.prepare("UPDATE sessions SET remote_url = ? WHERE id = ?").run(CREDENTIALED, "warm-1");

    const result = await runRemoteCredentialScrub({ repoStore, sessionManager });

    expect(result.sessionRows).toBe(1);
    expect(result.workspaces).toBe(1);
    expect(sessionManager.get("warm-1")?.remoteUrl).toBe(CLEAN);
    expect(fs.readFileSync(path.join(workspaceDir, ".git", "config"), "utf-8")).not.toContain("pw@");
  });

  it("rewrites a credentialed push URL, and adds no pushurl where there was none", async () => {
    const dir = path.join(tmpDir, "pushurl-ws");
    fs.mkdirSync(dir, { recursive: true });
    execSync("git init -b main", { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["-C", dir, "remote", "add", "origin", CLEAN], { stdio: "ignore" });
    execFileSync("git", ["-C", dir, "remote", "set-url", "--push", "origin", CREDENTIALED], { stdio: "ignore" });
    sessionManager.track("s1", "legacy", dir);

    const result = await runRemoteCredentialScrub({ repoStore, sessionManager });

    expect(result.workspaces).toBe(1);
    expect(fs.readFileSync(path.join(dir, ".git", "config"), "utf-8")).not.toContain("pw@");
    expect(
      execFileSync("git", ["-C", dir, "remote", "get-url", "--push", "origin"], { encoding: "utf-8" }).trim(),
    ).toBe(CLEAN);

    const plain = makeCredentialedCheckout("plain-ws");
    sessionManager.track("s2", "legacy", plain);
    await runRemoteCredentialScrub({ repoStore, sessionManager });
    expect(fs.readFileSync(path.join(plain, ".git", "config"), "utf-8")).not.toContain("pushurl");
  });

  it("re-keys stored secrets onto the clean URL", async () => {
    const secretStore = new SecretStore(dbManager);
    dbManager.db.prepare("INSERT INTO secrets (repo_url, key, value) VALUES (?, 'API_KEY', 'v1')")
      .run(CREDENTIALED);
    dbManager.db.prepare("INSERT INTO secrets (repo_url, key, value) VALUES (?, 'OTHER', 'v2')")
      .run(CREDENTIALED);
    secretStore.saveSecrets(CLEAN, { API_KEY: "current" });

    const result = await runRemoteCredentialScrub({ repoStore, sessionManager, secretStore });

    expect(result.secrets).toBe(1);
    expect(secretStore.loadSecrets(CLEAN)).toEqual({ API_KEY: "current", OTHER: "v2" });
    expect(secretStore.loadSecretNames(CREDENTIALED)).toEqual([]);
    expect(
      dbManager.db.prepare("SELECT COUNT(*) as n FROM secrets WHERE repo_url LIKE '%pw@%'").get(),
    ).toEqual({ n: 0 });
  });

  it("carries the directories keyed by the old URL across, and scrubs the cache's own origin", async () => {
    const cacheRoot = path.join(tmpDir, "repo-cache");
    const dirFor = (hash: string): string => path.join(cacheRoot, hash);
    const oldCache = dirFor(legacyHash(CREDENTIALED));
    fs.mkdirSync(oldCache, { recursive: true });
    execSync("git init --bare", { cwd: oldCache, stdio: "ignore" });
    execFileSync("git", ["-C", oldCache, "remote", "add", "origin", CREDENTIALED], { stdio: "ignore" });
    seedLegacyRows("s1");

    const result = await runRemoteCredentialScrub({
      repoStore, sessionManager, repoKeyedDirs: [dirFor],
    });

    expect(result.dirs).toBe(1);
    expect(fs.existsSync(oldCache)).toBe(false);
    const newCache = dirFor(repoUrlToHash(CLEAN));
    expect(fs.existsSync(newCache)).toBe(true);
    expect(fs.readFileSync(path.join(newCache, "config"), "utf-8")).not.toContain("pw@");
  });

  it("leaves a per-repo directory alone when the clean URL already has one", async () => {
    const root = path.join(tmpDir, "dirs");
    const dirFor = (hash: string): string => path.join(root, hash);
    const oldDir = dirFor(legacyHash(CREDENTIALED));
    const newDir = dirFor(repoUrlToHash(CLEAN));
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(newDir, "marker"), "keep me");
    seedLegacyRows("s1");

    const result = await runRemoteCredentialScrub({ repoStore, sessionManager, repoKeyedDirs: [dirFor] });

    expect(result.dirs).toBe(0);
    expect(fs.existsSync(oldDir)).toBe(true);
    expect(fs.readFileSync(path.join(newDir, "marker"), "utf-8")).toBe("keep me");
  });

  it("is a no-op on a clean installation and does not spawn git for it", async () => {
    const dir = path.join(tmpDir, "clean");
    fs.mkdirSync(dir, { recursive: true });
    execSync("git init -b main", { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["-C", dir, "remote", "add", "origin", CLEAN], { stdio: "ignore" });
    repoStore.add(CLEAN);
    sessionManager.track("s1", "clean", dir);
    sessionManager.setRemoteUrl("s1", CLEAN);

    expect(await runRemoteCredentialScrub({ repoStore, sessionManager }))
      .toEqual({ repoRows: 0, sessionRows: 0, workspaces: 0, secrets: 0, dirs: 0 });
    expect(repoStore.list().map((r) => r.url)).toEqual([CLEAN]);
  });

  it("survives a session whose checkout is gone and still fixes the rest", async () => {
    seedLegacyRows("s1", path.join(tmpDir, "reclaimed"));

    const result = await runRemoteCredentialScrub({ repoStore, sessionManager });

    expect(result.workspaces).toBe(0);
    expect(result.repoRows).toBe(1);
    expect(sessionManager.get("s1")?.remoteUrl).toBe(CLEAN);
  });
});

describe("clearUnrecordedRepoAddresses", () => {
  it("clears a stored address on ops and sandbox rows and keeps it on repository sessions", () => {
    for (const [id, kind] of [["ops", "ops"], ["sandbox", "sandbox"], ["repo", undefined]] as const) {
      sessionManager.track(id, id);
      if (kind) sessionManager.setKind(id, kind);
      sessionManager.setRemoteUrl(id, CLEAN);
    }

    expect(clearUnrecordedRepoAddresses(sessionManager)).toBe(2);
    expect(sessionManager.get("ops")?.remoteUrl).toBe("");
    expect(sessionManager.get("sandbox")?.remoteUrl).toBe("");
    expect(sessionManager.get("repo")?.remoteUrl).toBe(CLEAN);
    expect(sessionManager.findAllByRemoteUrl(CLEAN).map((s) => s.id)).toEqual(["repo"]);
  });
});

describe("retireWarmSessions", () => {
  function makeSessionTree(id: string): string {
    const root = path.join(tmpDir, "sessions", id);
    for (const sub of ["workspace", "overlay", "state", "uploads"]) {
      fs.mkdirSync(path.join(root, sub), { recursive: true });
      fs.writeFileSync(path.join(root, sub, "f"), "x");
    }
    return path.join(root, "workspace");
  }

  function seedWarm(id: string, repoUrl?: string): string {
    const workspaceDir = makeSessionTree(id);
    sessionManager.track(id, "Warm session", workspaceDir);
    sessionManager.setWarm(id, true);
    if (repoUrl) {
      sessionManager.setRemoteUrl(id, repoUrl);
      repoStore.setWarmSessionId(repoUrl, id);
    }
    return workspaceDir;
  }

  it("retires the pool session, clears the repo pointer and reclaims the clone", async () => {
    repoStore.add(CLEAN);
    repoStore.setReady(CLEAN);
    const workspaceDir = seedWarm("warm-1", CLEAN);

    const retired = await retireWarmSessions({ repoStore, sessionManager });

    expect(retired).toBe(1);
    expect(sessionManager.get("warm-1")).toBeUndefined();
    expect(sessionManager.allIds()).not.toContain("warm-1");
    expect(repoStore.get(CLEAN)?.warmSessionId).toBeUndefined();
    const root = path.dirname(workspaceDir);
    expect(fs.existsSync(workspaceDir)).toBe(false);
    expect(fs.existsSync(path.join(root, "overlay"))).toBe(false);
    expect(fs.existsSync(path.join(root, "state"))).toBe(false);
    expect(fs.existsSync(path.join(root, "uploads"))).toBe(true);
  });

  it("retires a claimed-but-ungraduated warm session no repo points at", async () => {
    repoStore.add(CLEAN);
    repoStore.setReady(CLEAN);
    seedWarm("warm-pool", CLEAN);
    seedWarm("warm-orphan");

    const retired = await retireWarmSessions({ repoStore, sessionManager });

    expect(retired).toBe(2);
    expect(sessionManager.allIds()).toEqual([]);
  });

  it("leaves real sessions alone", async () => {
    const workspaceDir = makeSessionTree("real-1");
    sessionManager.track("real-1", "Fix the thing", workspaceDir);
    seedWarm("warm-1");

    const retired = await retireWarmSessions({ repoStore, sessionManager });

    expect(retired).toBe(1);
    expect(sessionManager.get("real-1")).toBeDefined();
    expect(fs.existsSync(workspaceDir)).toBe(true);
  });

  it("is a no-op with no warm sessions, and never rejects on a gone checkout", async () => {
    sessionManager.track("warm-gone", "Warm session", path.join(tmpDir, "reclaimed"));
    sessionManager.setWarm("warm-gone", true);

    expect(await retireWarmSessions({ repoStore, sessionManager })).toBe(1);
    expect(await retireWarmSessions({ repoStore, sessionManager })).toBe(0);
  });
});

describe("scheduleStartupTasks — a warm session needs its standby, not just its clone", () => {
  function runBootSweep(containerStatus: string | undefined) {
    const calls: string[] = [];
    const deleted: string[] = [];
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-startup-standby-"));
    const clonePath = path.join(tmpDir, "clone");
    fs.mkdirSync(clonePath);

    const repoStore = {
      list: () => [{ url: "repo", status: "ready" as const, warmSessionId: "warm-1" }],
      setWarmSessionId: () => {},
    } as unknown as Parameters<typeof scheduleStartupTasks>[0]["repoStore"];
    const sessionManager = {
      get: (id: string) => id === "warm-1" ? { workspaceDir: clonePath } : undefined,
      allIds: () => [],
      delete: (id: string) => { deleted.push(id); return true; },
    } as unknown as Parameters<typeof scheduleStartupTasks>[0]["sessionManager"];
    const containerManager = {
      get: () => containerStatus === undefined ? undefined : { status: containerStatus },
      isStandby: () => true,
      destroy: async () => undefined,
    } as unknown as Parameters<typeof scheduleStartupTasks>[0]["containerManager"];

    const noop = () => {};
    const timer = scheduleStartupTasks(
      {
        repoStore,
        sessionManager,
        chatHistoryManager: { delete: noop } as unknown as Parameters<typeof scheduleStartupTasks>[0]["chatHistoryManager"],
        usageManager: { delete: noop } as unknown as Parameters<typeof scheduleStartupTasks>[0]["usageManager"],
        containerManager,
        warmSessionForRepo: async (url: string) => { calls.push(url); },
      },
      [],
    );
    return { calls, deleted, timer, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
  }

  it("re-warms when the clone exists but the standby is not running", async () => {
    const { calls, deleted, timer, cleanup } = runBootSweep("exited");
    await new Promise((r) => setTimeout(r, 0));
    clearTimeout(timer);

    expect(calls).toEqual(["repo"]);
    expect(deleted).toEqual(["warm-1"]);
    cleanup();
  });

  it("re-warms when the clone exists and no container is tracked at all", async () => {
    const { calls, timer, cleanup } = runBootSweep(undefined);
    await new Promise((r) => setTimeout(r, 0));
    clearTimeout(timer);

    expect(calls).toEqual(["repo"]);
    cleanup();
  });

  it("leaves a warm session whose clone and standby are both healthy", async () => {
    const { calls, deleted, timer, cleanup } = runBootSweep("running");
    await new Promise((r) => setTimeout(r, 0));
    clearTimeout(timer);

    expect(calls).toEqual([]);
    expect(deleted).toEqual([]);
    cleanup();
  });
});
