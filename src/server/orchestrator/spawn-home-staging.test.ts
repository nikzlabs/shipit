import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  chownSessionCredentialsTree,
  perSessionCredentialsDir,
  provisionSubAgentSpawnHome,
  releaseSubAgentSpawnHome,
  removeSessionCredentials,
  removeSubAgentSpawnHomesOf,
  subAgentSpawnHomeDir,
} from "./session-credentials.js";
import { sweepSpawnHomeStaging } from "./spawn-home-staging.js";

const SESSION = "s1";
const ACCOUNT = "acct";
const FILES = 200;

describe("provisionSubAgentSpawnHome — a large account directory", () => {
  let root: string;
  let codexRoot: string;
  const sessionDir = () => perSessionCredentialsDir(root, SESSION);
  const stagingDir = () => path.join(root, "sub-agent-staging");
  const home = (spawnId: string) => subAgentSpawnHomeDir(root, SESSION, spawnId);
  const homes = () => {
    try {
      return fs.readdirSync(path.join(sessionDir(), "sub-agent-homes"));
    } catch {
      return [];
    }
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-staging-"));
    codexRoot = path.join(root, "provider-accounts", "codex", ACCOUNT, ".codex");
    const plugins = path.join(codexRoot, ".tmp", "plugins", "p");
    fs.mkdirSync(plugins, { recursive: true });
    for (let i = 0; i < FILES; i++) fs.writeFileSync(path.join(plugins, `f${i}`), String(i));
    fs.writeFileSync(path.join(codexRoot, "auth.json"), "{}");
    fs.mkdirSync(sessionDir(), { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Runs `action` once, when the copy is part of the way through. */
  function duringCopy(action: () => void): void {
    const copy = fsp.copyFile.bind(fsp);
    let copied = 0;
    vi.spyOn(fsp, "copyFile").mockImplementation(async (...args) => {
      if (++copied === 20) action();
      await copy(...args);
    });
  }

  it("copies everything while other work runs, and leaves no staging", async () => {
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 0);
    await provisionSubAgentSpawnHome(root, SESSION, "run", "codex", ACCOUNT);
    clearInterval(timer);

    expect(ticks).toBeGreaterThan(1);
    expect(fs.readdirSync(path.join(home("run"), ".codex", ".tmp", "plugins", "p"))).toHaveLength(FILES);
    expect(fs.existsSync(path.join(home("run"), ".codex", "auth.json"))).toBe(true);
    expect(fs.readdirSync(stagingDir())).toEqual([]);
  });

  it("shows the session no part of a home before it is whole", async () => {
    let seen: string[] | undefined;
    duringCopy(() => { seen = homes(); });
    await provisionSubAgentSpawnHome(root, SESSION, "run", "codex", ACCOUNT);
    expect(seen).toEqual([]);
    expect(homes()).toEqual(["run"]);
  });

  it("keeps runs that start together apart", async () => {
    const runs = ["a", "b", "c", "d"];
    await Promise.all(runs.map((run) => provisionSubAgentSpawnHome(root, SESSION, run, "codex", ACCOUNT)));
    expect(homes().sort()).toEqual(runs);
    for (const run of runs) {
      expect(fs.readdirSync(path.join(home(run), ".codex", ".tmp", "plugins", "p"))).toHaveLength(FILES);
    }
  });

  it("gives the session no credentials that were revoked during the copy", async () => {
    duringCopy(() => { removeSubAgentSpawnHomesOf(root, SESSION, "codex", new Set([ACCOUNT])); });
    await expect(provisionSubAgentSpawnHome(root, SESSION, "run", "codex", ACCOUNT)).rejects.toThrow(/credentials were removed/);
    expect(homes()).toEqual([]);
    expect(fs.readdirSync(stagingDir())).toEqual([]);
  });

  it("goes on when another account is revoked", async () => {
    duringCopy(() => { removeSubAgentSpawnHomesOf(root, SESSION, "codex", new Set(["other"])); });
    await provisionSubAgentSpawnHome(root, SESSION, "run", "codex", ACCOUNT);
    expect(homes()).toEqual(["run"]);
  });

  it("does not bring back the directory of a session that was removed during the copy", async () => {
    duringCopy(() => { removeSessionCredentials(root, SESSION); });
    await expect(provisionSubAgentSpawnHome(root, SESSION, "run", "codex", ACCOUNT)).rejects.toThrow(/session was removed/);
    expect(fs.existsSync(sessionDir())).toBe(false);
    expect(fs.readdirSync(stagingDir())).toEqual([]);
  });

  it("stops the copy when the run is cancelled", async () => {
    const controller = new AbortController();
    duringCopy(() => { controller.abort(new Error("cancelled")); });
    await expect(provisionSubAgentSpawnHome(root, SESSION, "run", "codex", ACCOUNT, controller.signal))
      .rejects.toThrow("cancelled");
    expect(vi.mocked(fsp.copyFile).mock.calls.length).toBeLessThan(FILES);
    expect(homes()).toEqual([]);
    expect(fs.readdirSync(stagingDir())).toEqual([]);
  });

  it("sweeps what a stopped orchestrator left, and not a copy in progress", async () => {
    const left = path.join(stagingDir(), "left");
    fs.mkdirSync(path.join(left, ".codex"), { recursive: true });
    let sweep: Promise<void> | undefined;
    duringCopy(() => { sweep = sweepSpawnHomeStaging(root); });
    await provisionSubAgentSpawnHome(root, SESSION, "run", "codex", ACCOUNT);
    await sweep;
    expect(fs.existsSync(left)).toBe(false);
    expect(homes()).toEqual(["run"]);
  });

  it("takes a released home out of the session at once, and deletes it", async () => {
    await provisionSubAgentSpawnHome(root, SESSION, "run", "codex", ACCOUNT);
    releaseSubAgentSpawnHome(root, SESSION, "run");
    expect(homes()).toEqual([]);
    await vi.waitFor(() => { expect(fs.readdirSync(stagingDir())).toEqual([]); });
  });

  it("is left out when the session's other credentials are handed over", async () => {
    process.env.SHIPIT_SESSION_WORKER_UID = String((process.getuid?.() ?? 0) + 1);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await provisionSubAgentSpawnHome(root, SESSION, "run", "codex", ACCOUNT);
      fs.writeFileSync(path.join(sessionDir(), ".claude.json"), "{}");
      const chown = vi.spyOn(fs, "lchownSync").mockImplementation(() => undefined);
      chownSessionCredentialsTree(root, SESSION);
      expect(chown.mock.calls.map(([target]) => target)).toEqual([sessionDir(), path.join(sessionDir(), ".claude.json")]);
    } finally {
      delete process.env.SHIPIT_SESSION_WORKER_UID;
      warn.mockRestore();
    }
  });

  it("has nothing to sweep before the first run", async () => {
    await expect(sweepSpawnHomeStaging(root)).resolves.toBeUndefined();
  });
});
