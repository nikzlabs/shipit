import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  chownSessionCredentialsTree,
  ensureSessionAccountCredentials,
  perSessionCredentialsDir,
  provisionAgentCredentials,
  provisionSubAgentSpawnHome,
  readSessionAccountMarker,
  releaseSubAgentSpawnHome,
  removeSessionCredentials,
  removeSubAgentSpawnHomesOf,
  subAgentSpawnHomeDir,
  syncProviderAccountTokenIn,
  writeSessionAccountMarker,
} from "./session-credentials.js";
import { abortStagedCredentials } from "./credential-staging.js";
import { revokeSessionProviderCredentials } from "./session-agent-credentials.js";
import { removeDetachedTree } from "./tree-walk.js";
import { sweepCredentialStaging } from "./credential-staging.js";

const SESSION = "s1";
const ACCOUNT = "acct";
const FILES = 200;

describe("credentials copied from a large account directory", () => {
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

  it("goes on when a file of the account is removed during the copy", async () => {
    const plugins = path.join(codexRoot, ".tmp", "plugins", "p");
    const copy = fsp.copyFile.bind(fsp);
    vi.spyOn(fsp, "copyFile").mockImplementation(async (src, dst, mode) => {
      if (String(src).endsWith("/f7")) fs.rmSync(src);
      await copy(src, dst, mode);
    });
    await provisionSubAgentSpawnHome(root, SESSION, "run", "codex", ACCOUNT);
    expect(fs.readdirSync(path.join(home("run"), ".codex", ".tmp", "plugins", "p")).sort()).toEqual(fs.readdirSync(plugins).sort());
  });

  it("gets a token that a sign-in wrote during the copy", async () => {
    fs.rmSync(path.join(codexRoot, "auth.json"));
    duringCopy(() => { fs.writeFileSync(path.join(codexRoot, "auth.json"), "new sign-in"); });
    await provisionSubAgentSpawnHome(root, SESSION, "run", "codex", ACCOUNT);
    expect(fs.readFileSync(path.join(home("run"), ".codex", "auth.json"), "utf8")).toBe("new sign-in");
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
    duringCopy(() => { sweep = sweepCredentialStaging(root); });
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
    await expect(sweepCredentialStaging(root)).resolves.toBeUndefined();
  });

  describe("into the session itself", () => {
    const codex = (...rel: string[]) => path.join(sessionDir(), ".codex", ...rel);
    const read = (...rel: string[]) => fs.readFileSync(codex(...rel), "utf8");
    const provision = (account = ACCOUNT) => ensureSessionAccountCredentials(root, SESSION, "codex", account);

    beforeEach(() => {
      fs.cpSync(path.join(root, "provider-accounts", "codex", ACCOUNT), path.join(root, "provider-accounts", "codex", "second"), { recursive: true });
      fs.writeFileSync(path.join(root, "provider-accounts", "codex", "second", ".codex", "auth.json"), '{"second":1}');
    });

    it("copies while other work runs, and leaves no staging", async () => {
      let ticks = 0;
      const timer = setInterval(() => { ticks += 1; }, 0);
      expect(await provision()).toBe("provisioned");
      clearInterval(timer);

      expect(ticks).toBeGreaterThan(1);
      expect(fs.readdirSync(codex(".tmp", "plugins", "p"))).toHaveLength(FILES);
      expect(readSessionAccountMarker(root, SESSION).codex).toBe(ACCOUNT);
      expect(fs.readdirSync(stagingDir())).toEqual([]);
    });

    it("leaves the first account's credentials and record whole until the switch, and keeps the conversations", async () => {
      await provision();
      fs.mkdirSync(codex("sessions"));
      fs.writeFileSync(codex("sessions", "before.jsonl"), "before");
      fs.writeFileSync(codex("only-first"), "");
      let seen: unknown;
      duringCopy(() => {
        seen = [read("auth.json"), readSessionAccountMarker(root, SESSION).codex];
        fs.writeFileSync(codex("sessions", "during.jsonl"), "during");
      });

      expect(await provision("second")).toBe("replaced");

      expect(seen).toEqual(["{}", ACCOUNT]);
      expect(read("auth.json")).toBe('{"second":1}');
      expect(readSessionAccountMarker(root, SESSION).codex).toBe("second");
      expect(read("sessions", "before.jsonl")).toBe("before");
      expect(read("sessions", "during.jsonl")).toBe("during");
      expect(fs.existsSync(codex("only-first"))).toBe(false);
      await vi.waitFor(() => { expect(fs.readdirSync(stagingDir())).toEqual([]); });
    });

    it("delivers nothing when the account is revoked during the copy", async () => {
      duringCopy(() => { abortStagedCredentials("codex", { accountIds: new Set([ACCOUNT]) }); });
      await expect(provision()).rejects.toThrow(/credentials were removed/);
      expect(fs.existsSync(codex())).toBe(false);
      expect(readSessionAccountMarker(root, SESSION)).toEqual({});
      expect(fs.readdirSync(stagingDir())).toEqual([]);
    });

    it("does not bring back a session that was removed during the copy", async () => {
      duringCopy(() => { removeSessionCredentials(root, SESSION); });
      await expect(provision()).rejects.toThrow(/session was removed/);
      expect(fs.existsSync(sessionDir())).toBe(false);
      expect(fs.readdirSync(stagingDir())).toEqual([]);
    });

    it("keeps a change to another agent's record that was made during the copy", async () => {
      writeSessionAccountMarker(root, SESSION, "claude", "claude-acct");
      duringCopy(() => { writeSessionAccountMarker(root, SESSION, "claude", null); });
      await provision();
      expect(readSessionAccountMarker(root, SESSION)).toEqual({ codex: ACCOUNT });
    });

    it("delivers the token as it is when the copy ends", async () => {
      duringCopy(() => { fs.writeFileSync(path.join(codexRoot, "auth.json"), "signed in again"); });
      await provision();
      expect(read("auth.json")).toBe("signed in again");
    });

    it("delivers no token that was signed out of the flat root during the copy", async () => {
      fs.cpSync(codexRoot, path.join(root, ".codex"), { recursive: true });
      duringCopy(() => { fs.rmSync(path.join(root, ".codex", "auth.json")); });
      await provisionAgentCredentials(root, SESSION, "codex");
      expect(fs.existsSync(codex("auth.json"))).toBe(false);
      expect(fs.readdirSync(codex(".tmp", "plugins", "p"))).toHaveLength(FILES);
    });

    it("a sign-out takes the credentials at once and deletes them later", async () => {
      await provision();
      revokeSessionProviderCredentials(root, SESSION, "codex");
      expect(fs.readdirSync(codex())).toEqual([]);
      await vi.waitFor(() => { expect(fs.readdirSync(stagingDir())).toEqual([]); });
    });

    it("the turn's token sync hands over the token without a walk of the tree", async () => {
      await provision();
      process.env.SHIPIT_SESSION_WORKER_UID = String((process.getuid?.() ?? 0) + 1);
      try {
        const chowned: string[] = [];
        vi.spyOn(fs, "lchownSync").mockImplementation((target) => {
          const at = String(target);
          chowned.push(path.join(fs.realpathSync(path.dirname(at)), path.basename(at)));
        });
        syncProviderAccountTokenIn(root, SESSION, "codex", ACCOUNT);
        expect(chowned).toEqual([sessionDir(), codex(), codex("auth.json")]);
      } finally {
        delete process.env.SHIPIT_SESSION_WORKER_UID;
      }
    });
  });

  describe("removeDetachedTree", () => {
    it("follows no link that takes a directory's place during the delete", async () => {
      const outside = path.join(root, "outside");
      const tree = path.join(root, "bin", "tree");
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, "keep"), "");
      for (const name of ["a", "b"]) {
        fs.mkdirSync(path.join(tree, name), { recursive: true });
        fs.writeFileSync(path.join(tree, name, "keep"), "");
      }
      const readdir = fsp.readdir.bind(fsp) as (dir: string) => Promise<string[]>;
      vi.spyOn(fsp, "readdir").mockImplementation((async (dir: string) => {
        const names = await readdir(dir);
        if (dir === tree) {
          fs.renameSync(path.join(tree, "a"), path.join(root, "elsewhere"));
          fs.symlinkSync(outside, path.join(tree, "a"));
        }
        return names;
      }) as unknown as typeof fsp.readdir);
      await removeDetachedTree(tree);
      expect(fs.readdirSync(outside)).toEqual(["keep"]);
      expect(fs.readdirSync(path.join(root, "bin"))).toEqual([]);
    });
  });
});
