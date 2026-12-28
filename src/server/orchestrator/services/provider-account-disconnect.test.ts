import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CredentialStore } from "../credential-store.js";
import { ProviderAccountManager, providerAccountCredentialRoot } from "../provider-account-manager.js";
import { SessionManager } from "../sessions.js";
import { createTestDatabaseManager } from "../integration_tests/test-helpers.js";
import {
  provisionSubAgentSpawnHome,
  readSessionAccountMarker,
  subAgentSpawnHomeDir,
  writeSessionAccountMarker,
} from "../session-credentials.js";
import { deleteProviderAccount, signOutProvider } from "./settings.js";
import type { SessionRunnerRegistry } from "../session-runner.js";

describe("deleteProviderAccount", () => {
  let root: string;
  let accounts: ProviderAccountManager;
  let sessions: SessionManager;

  interface FakeRunner {
    sessionId: string;
    running: boolean;
    backgroundWorkDescriptions: string[];
    residentRoute: { kind: "account" | "reserved"; id: string } | undefined;
    killed: boolean;
    cleared: boolean;
    hadTokenAtKill?: boolean;
  }
  let runners: Map<string, FakeRunner>;

  const addRunner = (
    sessionId: string,
    over: Partial<Omit<FakeRunner, "sessionId" | "killed" | "cleared">> = {},
  ): FakeRunner => {
    const runner: FakeRunner = {
      sessionId,
      running: false,
      backgroundWorkDescriptions: [],
      residentRoute: undefined,
      killed: false,
      cleared: false,
      ...over,
    };
    runners.set(sessionId, runner);
    return runner;
  };

  const registry = () => ({
    ids: () => [...runners.keys()],
    get: (id: string) => {
      const fake = runners.get(id);
      if (!fake) return undefined;
      return {
        sessionId: fake.sessionId,
        running: fake.running,
        backgroundWorkDescriptions: fake.backgroundWorkDescriptions,
        residentRoute: fake.residentRoute,
        getAgent: () => (fake.residentRoute
          ? { kill: () => { fake.killed = true; fake.hadTokenAtKill = fs.existsSync(sessionTokenPath(id)); } }
          : null),
        setAgent: (agent: unknown) => { if (agent === null) fake.cleared = true; },
      };
    },
  }) as unknown as SessionRunnerRegistry;

  const sessionTokenPath = (sessionId: string): string =>
    path.join(root, "sessions", sessionId, ".claude", ".credentials.json");

  function seedSessionCopy(sessionId: string, accountId: string, token: string): void {
    sessions.track(sessionId, sessionId);
    sessions.setAgentId(sessionId, "claude");
    fs.mkdirSync(path.dirname(sessionTokenPath(sessionId)), { recursive: true });
    fs.writeFileSync(sessionTokenPath(sessionId), token);
    writeSessionAccountMarker(root, sessionId, "claude", accountId);
  }

  function seedAccount(accountId: string, token: string): void {
    const accountRoot = providerAccountCredentialRoot(root, "claude", accountId);
    fs.mkdirSync(path.join(accountRoot, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(accountRoot, ".claude", ".credentials.json"), token);
  }

  const connect = (label: string) => {
    const account = accounts.create("anthropic", label);
    accounts.setAccountStatus("anthropic", account.id, "ready");
    return account;
  };

  const disconnect = (accountId: string) =>
    deleteProviderAccount(accounts, sessions, registry(), "claude", accountId, { credentialsDir: root });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-account-disconnect-"));
    accounts = new ProviderAccountManager({
      credentialsDir: root,
      credentialStore: new CredentialStore(root),
    });
    sessions = new SessionManager(createTestDatabaseManager());
    runners = new Map();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("disconnects the last account even when idle sessions hold its copy (req 3)", () => {
    const a = connect("A");
    seedAccount(a.id, "tok-a");
    seedSessionCopy("s1", a.id, "tok-a");
    seedSessionCopy("s2", a.id, "tok-a");

    const result = disconnect(a.id);

    expect(result).toEqual({ accounts: [] });
    expect(fs.existsSync(sessionTokenPath("s1"))).toBe(false);
    expect(fs.existsSync(sessionTokenPath("s2"))).toBe(false);
    expect(readSessionAccountMarker(root, "s1").claude).toBeUndefined();
  });

  it.each(["disconnect", "sign out of all"])("%s: leaves sessions as they are when the store refuses the write", (action) => {
    const a = connect("A");
    seedAccount(a.id, "tok-a");
    seedSessionCopy("s1", a.id, "tok-a");
    const settings = path.join(root, "sessions", "s1", ".claude", "settings.json");
    fs.writeFileSync(settings, "{}");
    const runner = addRunner("s1", { residentRoute: { kind: "account", id: a.id } });
    const failing = vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("ENOSPC"); });
    expect(() => {
      if (action === "disconnect") disconnect(a.id);
      else signOutProvider(accounts, sessions, registry(), "claude", { credentialsDir: root });
    }).toThrow(/could not write its credential store/);
    failing.mockRestore();

    expect(fs.existsSync(settings)).toBe(true);
    expect(fs.existsSync(sessionTokenPath("s1"))).toBe(true);
    expect(runner.killed).toBe(false);
    expect(accounts.get("anthropic", a.id)?.status).toBe("ready");
  });

  it("leaves other accounts' session copies alone", () => {
    const a = connect("A");
    const b = connect("B");
    seedSessionCopy("sa", a.id, "tok-a");
    seedSessionCopy("sb", b.id, "tok-b");

    disconnect(a.id);

    expect(fs.existsSync(sessionTokenPath("sa"))).toBe(false);
    expect(fs.existsSync(sessionTokenPath("sb"))).toBe(true);
    expect(readSessionAccountMarker(root, "sb").claude).toBe(b.id);
  });

  // A consult's home sets no session marker: its provenance is what names the account.
  it("removes the spawn homes provisioned from the account, and leaves another account's", async () => {
    const a = connect("A");
    const b = connect("B");
    seedAccount(a.id, "tok-a");
    seedAccount(b.id, "tok-b");
    sessions.track("other-harness", "other-harness");
    sessions.setAgentId("other-harness", "codex");
    await provisionSubAgentSpawnHome(root, "other-harness", "run-a", "claude", a.id);
    await provisionSubAgentSpawnHome(root, "other-harness", "run-b", "claude", b.id);

    disconnect(a.id);

    expect(fs.existsSync(subAgentSpawnHomeDir(root, "other-harness", "run-a"))).toBe(false);
    expect(
      fs.readFileSync(
        path.join(subAgentSpawnHomeDir(root, "other-harness", "run-b"), ".claude", ".credentials.json"),
        "utf-8",
      ),
    ).toBe("tok-b");
  });

  // Dictation cleanup runs under an id that no session row has.
  it("stops a copy of the account that is in progress for a run without a session", async () => {
    const a = connect("A");
    seedAccount(a.id, "tok-a");
    const copy = provisionSubAgentSpawnHome(root, "no-session-row", "run", "claude", a.id);

    disconnect(a.id);

    await expect(copy).rejects.toThrow(/credentials were removed/);
    expect(fs.existsSync(subAgentSpawnHomeDir(root, "no-session-row", "run"))).toBe(false);
  });

  it("refuses while a process on the account is running a turn, naming the session", () => {
    const a = connect("A");
    sessions.track("busy", "busy");
    addRunner("busy", { running: true, residentRoute: { kind: "account", id: a.id } });

    expect(() => disconnect(a.id)).toThrow(/still working on it/);
    expect(accounts.list("anthropic").map((x) => x.id)).toContain(a.id);
  });

  it("refuses while a process on the account holds background work (req 13)", () => {
    const a = connect("A");
    sessions.track("consulting", "consulting");
    addRunner("consulting", {
      running: false,
      backgroundWorkDescriptions: ["cross-agent review"],
      residentRoute: { kind: "account", id: a.id },
    });

    expect(() => disconnect(a.id)).toThrow(/still working on it/);
    expect(runners.get("consulting")?.killed).toBe(false);
  });

  it("kills an IDLE resident process on the account before deleting the session's copy", () => {
    const a = connect("A");
    seedSessionCopy("idle", a.id, "tok-a");
    const idle = addRunner("idle", { residentRoute: { kind: "account", id: a.id } });

    sessions.track("no-marker", "no-marker");
    const noMarker = addRunner("no-marker", { residentRoute: { kind: "account", id: a.id } });

    disconnect(a.id);

    expect(noMarker).toMatchObject({ killed: true, cleared: true });
    expect(idle).toMatchObject({ killed: true, cleared: true, hadTokenAtKill: true });
    expect(fs.existsSync(sessionTokenPath("idle"))).toBe(false);
  });

  it("does not touch a busy process on a DIFFERENT account", () => {
    const a = connect("A");
    const b = connect("B");
    sessions.track("other", "other");
    const other = addRunner("other", {
      running: true,
      residentRoute: { kind: "account", id: b.id },
    });

    const result = disconnect(a.id);

    expect(result.accounts.map((x) => x.id)).toEqual([b.id]);
    expect(other.killed).toBe(false);
  });

  it("identifies a re-adopted process by the session marker when the stamp is missing", () => {
    const a = connect("A");
    seedSessionCopy("adopted", a.id, "tok-a");
    addRunner("adopted", { running: true, residentRoute: undefined });

    expect(() => disconnect(a.id)).toThrow(/still working on it/);
  });
});
