import type { LoginIntegrationId } from "../shared/catalogue/types.js";
import { REFUSAL_REPROBE_MS, refusalBlockedUntil } from "../shared/types/domain-types/credential-route.js";
import { ANTIGRAVITY_TOKEN_REL } from "../shared/antigravity-home.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CredentialStore } from "./credential-store.js";
import { accountCredentialHarness, accountServiceForHarness, ProviderAccountManager } from "./provider-account-manager.js";
import { reorderProviderAccounts } from "./services/settings.js";
import type { AgentAuthManager, AgentAuthManagerEvents, AgentAuthStartOptions, AgentAuthScopeOptions } from "./agent-auth-manager.js";

class FakeAuthManager extends EventEmitter<AgentAuthManagerEvents> implements AgentAuthManager {
  startCalls: AgentAuthStartOptions[] = [];
  cancelCalls = 0;
  signOutCalls: AgentAuthScopeOptions[] = [];
  codeCalls: string[] = [];
  configured = false;
  hasSubmitCode = true;
  constructor(readonly loginId: LoginIntegrationId) { super(); }
  activeAccountId: string | null = null;
  startShouldThrow: Error | null = null;
  start(opts: AgentAuthStartOptions): void {
    this.startCalls.push(opts);
    if (this.startShouldThrow) throw this.startShouldThrow;
    this.activeAccountId = opts.accountId;
  }
  cancel(): void { this.cancelCalls++; this.activeAccountId = null; }
  submitCode(code: string): void { this.codeCalls.push(code); }
  signOut(opts?: AgentAuthScopeOptions): void { this.signOutCalls.push(opts ?? {}); }
  isConfigured(): boolean { return this.configured; }
  getActiveAccountId(): string | null { return this.activeAccountId; }
  getPendingPayload() { return null; }
  kill(): void { /* no-op */ }
}

describe("ProviderAccountManager", () => {
  let root: string;
  let store: CredentialStore;
  // Clear the real session ID so migration fixtures behave the same inside ShipIt.
  let savedSessionId: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-provider-accounts-"));
    store = new CredentialStore(root);
    savedSessionId = process.env.SHIPIT_SESSION_ID;
    delete process.env.SHIPIT_SESSION_ID;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    delete process.env.OPENAI_API_KEY;
    if (savedSessionId === undefined) delete process.env.SHIPIT_SESSION_ID;
    else process.env.SHIPIT_SESSION_ID = savedSessionId;
  });

  function mgrWith(
    limits: Record<string, {
      session?: { usedPct: number | null; resetAt: string } | null;
      weekly?: { usedPct: number | null; resetAt: string } | null;
      fetchedAt?: number;
    }>,
    credentialStore = store,
  ): ProviderAccountManager {
    return new ProviderAccountManager({
      credentialsDir: root,
      credentialStore,
      getSubscriptionLimits: () => ({ "anthropic:sub": limits as never }),
    });
  }

  function twoReadyAccounts(): { a: string; b: string } {
    const seed = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
    const a = seed.create("anthropic", "A");
    const b = seed.create("anthropic", "B");
    seed.setAccountStatus("anthropic", a.id, "ready");
    seed.setAccountStatus("anthropic", b.id, "ready");
    return { a: a.id, b: b.id };
  }

  it("quarantines distinct Claude rows that contain the same OAuth token", () => {
    const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
    const first = mgr.create("anthropic", "Claude 1");
    const second = mgr.create("anthropic", "Claude 2");
    const writeToken = (id: string, token: string, filename = ".credentials.json") => {
      const dir = path.join(mgr.resolveCredentialRoot("claude", id), ".claude");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, filename),
        JSON.stringify({ claudeAiOauth: { accessToken: token } }),
      );
      mgr.setAccountStatus("anthropic", id, "ready");
    };
    writeToken(first.id, "shared-token");
    writeToken(second.id, "shared-token", "auth.json");

    expect(mgr.quarantineDuplicateClaudeCredentials()).toEqual([[first.id, second.id]]);
    expect(mgr.get("anthropic", first.id)?.status).toBe("auth_failed");
    expect(mgr.get("anthropic", second.id)?.status).toBe("auth_failed");
  });

  it("does not quarantine independent Claude account tokens", () => {
    const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
    const first = mgr.create("anthropic", "Claude 1");
    const second = mgr.create("anthropic", "Claude 2");
    for (const [id, token] of [[first.id, "token-a"], [second.id, "token-b"]]) {
      const dir = path.join(mgr.resolveCredentialRoot("claude", id), ".claude");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: token } }),
      );
      mgr.setAccountStatus("anthropic", id, "ready");
    }

    expect(mgr.quarantineDuplicateClaudeCredentials()).toEqual([]);
    expect(mgr.list("anthropic").map((account) => account.status)).toEqual(["ready", "ready"]);
  });

  it("migrates legacy Claude credentials into a primary default account", () => {
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(root, ".claude", ".credentials.json"), "{}");
    fs.writeFileSync(path.join(root, ".claude.json"), "{}");

    const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
    mgr.migrateDefaultAccounts();

    const account = mgr.list("anthropic")[0];
    expect(account).toMatchObject({
      id: "claude-default",
      serviceId: "anthropic", billingMode: "sub", via: "account",
      isPrimary: true,
      status: "ready",
    });
    expect(fs.existsSync(path.join(root, "provider-accounts", "claude", "claude-default", ".claude", ".credentials.json"))).toBe(true);
    expect(fs.existsSync(path.join(root, ".claude", ".credentials.json"))).toBe(false);
    expect(fs.lstatSync(path.join(root, ".claude")).isSymbolicLink()).toBe(false);
    expect(fs.readdirSync(path.join(root, ".claude"))).toEqual([]);
    expect(fs.existsSync(path.join(root, ".claude.json"))).toBe(false);
  });

  it("retires an existing legacy alias symlink, leaving a real empty config dir", () => {
    const accountRoot = path.join(root, "provider-accounts", "claude", "claude-default");
    fs.mkdirSync(path.join(accountRoot, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(accountRoot, ".claude", ".credentials.json"), "{}");
    fs.writeFileSync(path.join(accountRoot, ".claude.json"), "{}");
    fs.symlinkSync(path.join(accountRoot, ".claude"), path.join(root, ".claude"));
    fs.symlinkSync(path.join(accountRoot, ".claude.json"), path.join(root, ".claude.json"));
    const now = Date.now();
    store.upsertCredentialRoute({
      id: "claude-default", serviceId: "anthropic", billingMode: "sub", via: "account", label: "Primary Anthropic account",
      isPrimary: true, status: "ready", createdAt: now, updatedAt: now,
    });

    new ProviderAccountManager({ credentialsDir: root, credentialStore: store }).migrateDefaultAccounts();

    expect(fs.lstatSync(path.join(root, ".claude")).isSymbolicLink()).toBe(false);
    expect(fs.readdirSync(path.join(root, ".claude"))).toEqual([]);
    expect(fs.existsSync(path.join(root, ".claude.json"))).toBe(false);
    expect(fs.existsSync(path.join(accountRoot, ".claude", ".credentials.json"))).toBe(true);
    expect(fs.existsSync(path.join(accountRoot, ".claude.json"))).toBe(true);
  });

  it("leaves a real (un-aliased) legacy directory alone", () => {
    fs.mkdirSync(path.join(root, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(root, ".codex", "auth.json"), "{}");
    const now = Date.now();
    store.upsertCredentialRoute({
      id: "acct_other", serviceId: "openai", billingMode: "sub", via: "account", label: "Work",
      isPrimary: true, status: "ready", createdAt: now, updatedAt: now,
    });

    new ProviderAccountManager({ credentialsDir: root, credentialStore: store }).migrateDefaultAccounts();

    expect(fs.readFileSync(path.join(root, ".codex", "auth.json"), "utf8")).toBe("{}");
  });

  it("leaves a symlink pointing outside provider-accounts alone", () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-elsewhere-"));
    try {
      fs.mkdirSync(path.join(elsewhere, "creds"), { recursive: true });
      fs.symlinkSync(path.join(elsewhere, "creds"), path.join(root, ".codex"));
      const now = Date.now();
      store.upsertCredentialRoute({
        id: "acct_other", serviceId: "openai", billingMode: "sub", via: "account", label: "Work",
        isPrimary: true, status: "ready", createdAt: now, updatedAt: now,
      });

      new ProviderAccountManager({ credentialsDir: root, credentialStore: store }).migrateDefaultAccounts();

      expect(fs.lstatSync(path.join(root, ".codex")).isSymbolicLink()).toBe(true);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  describe("live-home safety", () => {
    it("refuses to migrate when running inside a session container", () => {
      process.env.SHIPIT_SESSION_ID = "sess-live-123";
      fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(root, ".claude", ".credentials.json"), '{"token":"live"}');
      fs.writeFileSync(path.join(root, ".claude.json"), '{"conversation":"live"}');

      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      mgr.migrateDefaultAccounts();

      expect(fs.readFileSync(path.join(root, ".claude", ".credentials.json"), "utf8"))
        .toBe('{"token":"live"}');
      expect(fs.readFileSync(path.join(root, ".claude.json"), "utf8"))
        .toBe('{"conversation":"live"}');
      expect(mgr.list("anthropic")[0]).toBeUndefined();
      expect(fs.existsSync(path.join(root, "provider-accounts", "claude", "claude-default")))
        .toBe(false);
    });

    it("migrates normally when not in a session container", () => {
      fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(root, ".claude", ".credentials.json"), '{"token":"orch"}');

      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      mgr.migrateDefaultAccounts();

      expect(mgr.list("anthropic")[0]).toBeDefined();
      const moved = path.join(
        root, "provider-accounts", "claude", "claude-default", ".claude", ".credentials.json",
      );
      expect(fs.readFileSync(moved, "utf8")).toBe('{"token":"orch"}');
    });

    it("never leaves the credential absent from both paths", () => {
      fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(root, ".claude", ".credentials.json"), '{"token":"t"}');

      new ProviderAccountManager({ credentialsDir: root, credentialStore: store })
        .migrateDefaultAccounts();

      const dest = path.join(
        root, "provider-accounts", "claude", "claude-default", ".claude", ".credentials.json",
      );
      const legacy = path.join(root, ".claude", ".credentials.json");
      expect(fs.existsSync(dest) || fs.existsSync(legacy)).toBe(true);
      expect(fs.readFileSync(dest, "utf8")).toBe('{"token":"t"}');
    });
  });

  describe("boot-to-boot idempotence", () => {
    const boot = (): ProviderAccountManager => {
      const mgr = new ProviderAccountManager({
        credentialsDir: root,
        credentialStore: new CredentialStore(root),
      });
      mgr.migrateDefaultAccounts();
      return mgr;
    };

    it("never invents an account on an install that was never signed in", () => {
      boot();
      const second = boot();

      expect(second.list("anthropic")).toEqual([]);
      expect(second.list("openai")).toEqual([]);
      expect(second.hasAnyAuthForProvider("claude")).toBe(false);
      expect(second.hasAnyAuthForProvider("codex")).toBe(false);
    });

    it("writes no placeholder at all before an account exists", () => {
      boot();

      expect(fs.existsSync(path.join(root, ".claude"))).toBe(false);
      expect(fs.existsSync(path.join(root, ".codex"))).toBe(false);
    });

    it("does not re-migrate the placeholder left behind after every account is deleted", () => {
      fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(root, ".claude", ".credentials.json"), '{"accessToken":"live"}');

      const first = boot();
      expect(first.list("anthropic").map((a) => a.id)).toEqual(["claude-default"]);
      expect(fs.readdirSync(path.join(root, ".claude"))).toEqual([]);

      first.delete("anthropic", "claude-default");
      const second = boot();

      expect(second.list("anthropic")).toEqual([]);
    });

    it("does not migrate CLI config with no credentials beside it", () => {
      fs.writeFileSync(path.join(root, ".claude.json"), '{"theme":"dark"}');

      expect(boot().list("anthropic")).toEqual([]);
      expect(fs.existsSync(path.join(root, ".claude.json"))).toBe(true);
    });

    it("does not migrate a zero-byte credentials file", () => {
      fs.mkdirSync(path.join(root, ".codex"), { recursive: true });
      fs.writeFileSync(path.join(root, ".codex", "auth.json"), "");

      expect(boot().list("openai")).toEqual([]);
    });
  });

  it("answers a harness id with nothing — the axis is the service", () => {
    const now = Date.now();
    store.upsertCredentialRoute({
      id: "acct_1",
      serviceId: "anthropic", billingMode: "sub", via: "account",
      label: "Work", isPrimary: false, status: "ready", createdAt: now, updatedAt: now,
    });
    const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });

    expect(mgr.list("claude")).toEqual([]);
    expect(mgr.list(accountServiceForHarness("claude")).map((a) => a.id)).toEqual(["acct_1"]);
    expect(accountServiceForHarness("codex")).toBe("openai");
    expect(accountServiceForHarness("opencode")).toBe("openai");
  });

  it("does not create an account when only reserved env auth exists", () => {
    process.env.ANTHROPIC_AUTH_TOKEN = "token";

    const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
    mgr.migrateDefaultAccounts();

    expect(mgr.list("anthropic")).toEqual([]);
    expect(mgr.hasAnyAuthForProvider("claude")).toBe(true);
    expect(mgr.selectRouteForTurn("anthropic")).toEqual({ kind: "reserved", id: "claude-env-oauth" });
  });

  it("selects the primary stored account before API-key fallbacks", () => {
    process.env.OPENAI_API_KEY = "sk-test";
    const now = Date.now();
    store.upsertCredentialRoute({
      id: "codex-default",
      serviceId: "openai", billingMode: "sub", via: "account",
      label: "Primary ChatGPT account",
      isPrimary: true,
      status: "ready",
      createdAt: now,
      updatedAt: now,
    });

    const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });

    expect(mgr.hasAnyAuthForProvider("codex")).toBe(true);
    expect(mgr.selectRouteForTurn("openai")).toEqual({ kind: "account", id: "codex-default" });
  });

  it("falls back to a healthy secondary account when the primary's auth failed", () => {
    const now = Date.now();
    store.upsertCredentialRoute({
      id: "acct_primary", serviceId: "anthropic", billingMode: "sub", via: "account", label: "Personal",
      isPrimary: true, status: "auth_failed", createdAt: now, updatedAt: now,
    });
    store.upsertCredentialRoute({
      id: "acct_secondary", serviceId: "anthropic", billingMode: "sub", via: "account", label: "Work",
      isPrimary: false, status: "ready", createdAt: now, updatedAt: now,
    });

    const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });

    expect(mgr.selectRouteForTurn("anthropic")).toEqual({ kind: "account", id: "acct_secondary" });
  });

  it("prefers a healthy secondary account over the API-key fallback (docs/150-multiple-provider-subscriptions req 12)", () => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    const now = Date.now();
    store.upsertCredentialRoute({
      id: "acct_primary", serviceId: "anthropic", billingMode: "sub", via: "account", label: "Personal",
      isPrimary: true, status: "auth_failed", createdAt: now, updatedAt: now,
    });
    store.upsertCredentialRoute({
      id: "acct_secondary", serviceId: "anthropic", billingMode: "sub", via: "account", label: "Work",
      isPrimary: false, status: "ready", createdAt: now, updatedAt: now,
    });

    const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });

    expect(mgr.selectRouteForTurn("anthropic")).toEqual({ kind: "account", id: "acct_secondary" });
  });

  it("still falls back to a reserved route when no stored account is usable", () => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    const now = Date.now();
    store.upsertCredentialRoute({
      id: "acct_primary", serviceId: "anthropic", billingMode: "sub", via: "account", label: "Personal",
      isPrimary: true, status: "auth_failed", createdAt: now, updatedAt: now,
    });
    store.upsertCredentialRoute({
      id: "acct_secondary", serviceId: "anthropic", billingMode: "sub", via: "account", label: "Work",
      isPrimary: false, status: "unavailable", createdAt: now, updatedAt: now,
    });

    const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });

    expect(mgr.selectRouteForTurn("anthropic")).toEqual({ kind: "reserved", id: "claude-api-key" });
  });

  it("does not count unavailable or failed stored accounts as configured", () => {
    const now = Date.now();
    store.upsertCredentialRoute({
      id: "claude-default",
      serviceId: "anthropic", billingMode: "sub", via: "account",
      label: "Primary Anthropic account",
      isPrimary: true,
      status: "auth_failed",
      createdAt: now,
      updatedAt: now,
    });

    const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });

    expect(mgr.hasAnyAuthForProvider("claude")).toBe(false);

    process.env.ANTHROPIC_AUTH_TOKEN = "env-token";
    expect(mgr.hasAnyAuthForProvider("claude")).toBe(true);
    expect(mgr.selectRouteForTurn("anthropic")).toEqual({ kind: "reserved", id: "claude-env-oauth" });
  });

  describe("generated account labels", () => {
    it("names the first account after the provider and numbers the rest", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });

      expect(mgr.create("anthropic").label).toBe("Claude");
      expect(mgr.create("anthropic").label).toBe("Claude2");
      expect(mgr.create("anthropic").label).toBe("Claude3");
      expect(mgr.create("openai").label).toBe("Codex");
      expect(mgr.create("openai").label).toBe("Codex2");
    });

    it("skips labels already taken, including user-typed ones", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      const first = mgr.create("anthropic", "Work");
      mgr.rename("anthropic", first.id, "Claude");

      expect(mgr.create("anthropic").label).toBe("Claude2");
    });

    it("leaves a supplied label alone", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      expect(mgr.create("anthropic", "Work").label).toBe("Work");
    });
  });

  describe("account-scoped auth flows (docs/150)", () => {
    function setup() {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      const claude = new FakeAuthManager("anthropic-oauth");
      const codex = new FakeAuthManager("openai-chatgpt");
      mgr.attachAuthManagers(new Map([["anthropic-oauth", claude], ["openai-chatgpt", codex]]));
      const account = mgr.create("anthropic", "Work");
      return { mgr, claude, codex, account };
    }

    it("startAccountAuth marks the row authenticating and drives the manager with the account credential root", () => {
      const { mgr, claude, account } = setup();
      const result = mgr.startAccountAuth("anthropic", account.id);

      expect(result.status).toBe("authenticating");
      expect(mgr.get("anthropic", account.id)?.status).toBe("authenticating");
      expect(claude.startCalls).toHaveLength(1);
      expect(claude.startCalls[0]).toEqual({
        accountId: account.id,
        credentialDir: mgr.resolveCredentialRoot("claude", account.id),
      });
    });

    it("does not route a turn to an account whose sign-in has removed its credential", () => {
      const { mgr, claude, account } = setup();
      const other = mgr.create("anthropic", "Other");
      mgr.setAccountStatus("anthropic", other.id, "ready");
      claude.configured = false;
      mgr.startAccountAuth("anthropic", account.id);

      expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: other.id } });

      mgr.setAccountStatus("anthropic", other.id, "unavailable");
      const alone = mgr.selectAccountForTurn("anthropic");
      expect(alone.ok && alone.route.kind === "account").toBe(false);
    });

    it("still routes a turn to an account that keeps its credential while it signs in again", () => {
      const { mgr, claude, account } = setup();
      claude.configured = true;
      mgr.startAccountAuth("anthropic", account.id);

      expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: account.id } });
    });

    it("cancelAccountAuth resets status from the on-disk credential check", () => {
      const { mgr, claude, account } = setup();
      mgr.startAccountAuth("anthropic", account.id);

      claude.configured = false;
      expect(mgr.cancelAccountAuth("anthropic", account.id).status).toBe("unavailable");
      expect(claude.cancelCalls).toBe(1);

      mgr.startAccountAuth("anthropic", account.id);
      claude.configured = true;
      expect(mgr.cancelAccountAuth("anthropic", account.id).status).toBe("ready");
    });

    it("endInterruptedSignIns leaves a row whose sign-in is still running", () => {
      const { mgr, claude, codex, account } = setup();
      const interrupted = mgr.create("anthropic", "Interrupted");
      mgr.setAccountStatus("anthropic", interrupted.id, "authenticating");
      mgr.startAccountAuth("anthropic", account.id);

      mgr.endInterruptedSignIns(new Map([["anthropic-oauth", claude], ["openai-chatgpt", codex]]));

      expect(mgr.get("anthropic", account.id)?.status).toBe("authenticating");
      expect(mgr.get("anthropic", interrupted.id)?.status).toBe("unavailable");
      expect(claude.cancelCalls).toBe(0);
    });

    it("submitAccountCode delegates to the manager's submitCode", () => {
      const { mgr, claude, account } = setup();
      mgr.startAccountAuth("anthropic", account.id);
      mgr.submitAccountCode("anthropic", account.id, "abc-123");
      expect(claude.codeCalls).toEqual(["abc-123"]);
    });

    describe("two accounts of the same provider signing in at once", () => {
      it("refuses a second sign-in while another account owns the flow", () => {
        const { mgr, claude, account } = setup();
        const second = mgr.create("anthropic", "Work");
        mgr.startAccountAuth("anthropic", account.id);

        expect(() => mgr.startAccountAuth("anthropic", second.id)).toThrow(/already signing in/i);
        expect(claude.getActiveAccountId()).toBe(account.id);
        expect(mgr.get("anthropic", second.id)?.status).not.toBe("authenticating");
        expect(claude.startCalls).toHaveLength(1);
      });

      it("re-starting the SAME account's sign-in is allowed (retry on its own row)", () => {
        const { mgr, claude, account } = setup();
        mgr.startAccountAuth("anthropic", account.id);
        expect(() => mgr.startAccountAuth("anthropic", account.id)).not.toThrow();
        expect(claude.startCalls).toHaveLength(2);
      });

      it("cancelling one row does not kill another row's in-flight sign-in", () => {
        const { mgr, claude, account } = setup();
        const second = mgr.create("anthropic", "Work");
        mgr.startAccountAuth("anthropic", account.id);

        mgr.cancelAccountAuth("anthropic", second.id);

        expect(claude.cancelCalls).toBe(0);
        expect(claude.getActiveAccountId()).toBe(account.id);
        expect(mgr.get("anthropic", account.id)?.status).toBe("authenticating");
      });

      it("deleting the row that owns the flow releases the provider", () => {
        const { mgr, claude, account } = setup();
        mgr.startAccountAuth("anthropic", account.id);
        expect(claude.getActiveAccountId()).toBe(account.id);

        mgr.delete("anthropic", account.id);

        expect(claude.cancelCalls).toBe(1);
        expect(claude.getActiveAccountId()).toBeNull();
        const replacement = mgr.create("anthropic", "Replacement");
        expect(() => mgr.startAccountAuth("anthropic", replacement.id)).not.toThrow();
      });

      it("deleting an unrelated row leaves the in-flight sign-in alone", () => {
        const { mgr, claude, account } = setup();
        const second = mgr.create("anthropic", "Work");
        mgr.startAccountAuth("anthropic", account.id);

        mgr.delete("anthropic", second.id);

        expect(claude.cancelCalls).toBe(0);
        expect(claude.getActiveAccountId()).toBe(account.id);
      });

      it("puts the row back when the login process fails to start", () => {
        const { mgr, claude, account } = setup();
        claude.startShouldThrow = new Error("spawn ENOENT");

        expect(() => mgr.startAccountAuth("anthropic", account.id)).toThrow(/spawn ENOENT/);

        expect(mgr.get("anthropic", account.id)?.status).toBe("unavailable");
        const second = mgr.create("anthropic", "Work");
        claude.startShouldThrow = null;
        expect(() => mgr.startAccountAuth("anthropic", second.id)).not.toThrow();
      });

      it("refuses a pasted code when no sign-in is running at all", () => {
        const { mgr, claude, account } = setup();
        expect(() => mgr.submitAccountCode("anthropic", account.id, "abc-123")).toThrow(/no longer running/i);
        expect(claude.codeCalls).toEqual([]);
      });

      it("refuses a code pasted on a row that does not own the flow", () => {
        const { mgr, claude, account } = setup();
        const second = mgr.create("anthropic", "Work");
        mgr.startAccountAuth("anthropic", account.id);

        expect(() => mgr.submitAccountCode("anthropic", second.id, "abc-123")).toThrow(/already signing in/i);
        expect(claude.codeCalls).toEqual([]);
      });
    });

    it("submitAccountCode throws when the provider flow has no code step", () => {
      const { mgr, codex, account } = setup();
      const codexAccount = mgr.create("openai", "Personal");
      (codex as { submitCode?: unknown }).submitCode = undefined;
      expect(() => mgr.submitAccountCode("openai", codexAccount.id, "x")).toThrow(/no code-submission step/i);
      expect(account).toBeDefined();
    });

    it("signOutAccount removes the account credentials and marks the row unavailable", () => {
      const { mgr, claude, account } = setup();
      mgr.setAccountStatus("anthropic", account.id, "ready");
      const result = mgr.signOutAccount("anthropic", account.id);
      expect(result.status).toBe("unavailable");
      expect(claude.signOutCalls[0]).toEqual({
        credentialDir: mgr.resolveCredentialRoot("claude", account.id),
      });
    });

    it("signOutProvider erases every account's credentials, not just the migrated default", () => {
      const { mgr, claude, account } = setup();
      const second = mgr.create("anthropic", "Work");
      for (const id of [account.id, second.id]) {
        const dir = path.join(mgr.resolveCredentialRoot("claude", id), ".claude");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, ".credentials.json"), "{}");
      }

      mgr.signOutProvider("claude");

      expect(mgr.list("anthropic")).toEqual([]);
      for (const id of [account.id, second.id]) {
        expect(fs.existsSync(mgr.resolveCredentialRoot("claude", id))).toBe(false);
      }
      expect(claude.signOutCalls).toContainEqual({});
    });

    it("signOutProvider ends an in-flight login on an account it is deleting", () => {
      const { mgr, claude, account } = setup();
      mgr.startAccountAuth("anthropic", account.id);
      expect(claude.getActiveAccountId()).toBe(account.id);

      mgr.signOutProvider("claude");

      expect(claude.getActiveAccountId()).toBeNull();
    });

    describe("when the store refuses the write", () => {
      const NOT_SAVED = /could not write its credential store/;
      const failWrites = () => vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("ENOSPC"); });

      it("creates no account and leaves no folder behind", () => {
        const { mgr, account } = setup();
        failWrites();
        expect(() => mgr.create("anthropic", "Second")).toThrow(NOT_SAVED);
        expect(mgr.list("anthropic").map((a) => a.id)).toEqual([account.id]);
        expect(fs.readdirSync(path.dirname(mgr.resolveCredentialRoot("claude", account.id)))).toEqual([account.id]);
      });

      it.each(["delete", "signOutProvider"] as const)("%s keeps every account with its credentials and its sign-in", (action) => {
        const { mgr, claude, account } = setup();
        const second = mgr.create("anthropic", "Second");
        mgr.startAccountAuth("anthropic", account.id);
        failWrites();
        expect(() => { if (action === "delete") mgr.delete("anthropic", account.id); else mgr.signOutProvider("claude"); }).toThrow(NOT_SAVED);
        expect(mgr.list("anthropic").map((a) => a.id)).toEqual([account.id, second.id]);
        expect(fs.existsSync(mgr.resolveCredentialRoot("claude", account.id))).toBe(true);
        expect(claude.getActiveAccountId()).toBe(account.id);
        expect(claude.signOutCalls).toEqual([]);
      });

      it("starts no sign-in, and lets a sign-in run on when it could not record the cancel", () => {
        const { mgr, claude, account } = setup();
        const failing = failWrites();
        expect(() => mgr.startAccountAuth("anthropic", account.id)).toThrow(NOT_SAVED);
        expect(claude.startCalls).toEqual([]);
        failing.mockRestore();
        mgr.startAccountAuth("anthropic", account.id);
        failWrites();
        expect(() => mgr.cancelAccountAuth("anthropic", account.id)).toThrow(NOT_SAVED);
        expect(claude.getActiveAccountId()).toBe(account.id);
      });
    });

    it("signs out of every account in one write, so that none is left half signed out", () => {
      const { mgr } = setup();
      mgr.create("anthropic", "Second");
      const writes = vi.spyOn(fs, "renameSync");
      mgr.signOutProvider("claude");
      expect(writes).toHaveBeenCalledTimes(1);
      expect(mgr.list("anthropic")).toEqual([]);
    });

    it("creates no account when its folder cannot be made", () => {
      const { mgr, account } = setup();
      vi.spyOn(fs, "mkdirSync").mockImplementation(() => { throw new Error("EACCES"); });
      expect(() => mgr.create("anthropic", "Second")).toThrow("EACCES");
      expect(mgr.list("anthropic").map((a) => a.id)).toEqual([account.id]);
    });

    it("keeps the row of an account whose credentials could not be removed, so that it can be disconnected again", () => {
      const { mgr, account } = setup();
      const failing = vi.spyOn(fs, "rmSync").mockImplementation(() => { throw new Error("EBUSY"); });
      expect(() => mgr.delete("anthropic", account.id)).toThrow("EBUSY");
      failing.mockRestore();
      expect(mgr.get("anthropic", account.id)?.label).toBe("Work");
    });

    it("a cancel without a sign-in does not turn a rejected account back into a ready one", () => {
      const { mgr, claude, account } = setup();
      claude.configured = true;
      mgr.setAccountStatus("anthropic", account.id, "auth_failed");
      expect(mgr.cancelAccountAuth("anthropic", account.id).status).toBe("auth_failed");
    });

    it("does not keep saying that a sign-in runs which the refused disconnect has ended", () => {
      const { mgr, account } = setup();
      mgr.startAccountAuth("anthropic", account.id);
      const failing = vi.spyOn(fs, "rmSync").mockImplementation(() => { throw new Error("EBUSY"); });
      expect(() => mgr.delete("anthropic", account.id)).toThrow("EBUSY");
      failing.mockRestore();
      expect(mgr.get("anthropic", account.id)?.status).not.toBe("authenticating");
    });

    it("removes only the token when it could not save who signed in to Antigravity", () => {
      const { mgr } = setup();
      const account = mgr.create("google", "Work");
      const dir = mgr.resolveCredentialRoot("antigravity", account.id);
      const token = path.join(dir, ANTIGRAVITY_TOKEN_REL);
      const conversation = path.join(path.dirname(token), "conversations", "one.json");
      for (const file of [token, conversation]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "{}");
      }
      vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("ENOSPC"); });
      expect(() => mgr.recordAccountIdentity("google", account.id, { externalId: "new" })).toThrow(/could not write/);
      expect(fs.existsSync(token)).toBe(false);
      expect(fs.existsSync(conversation)).toBe(true);
    });

    it("scoped-auth methods throw a clear error when no auth managers are wired", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      const account = mgr.create("anthropic");
      expect(() => mgr.startAccountAuth("anthropic", account.id)).toThrow(/no auth manager wired/i);
    });
  });

  describe("markAccountExhausted (docs/150-multiple-provider-subscriptions req 7)", () => {
    it("benches the account so the router stops choosing it", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      const a = mgr.create("anthropic", "A");
      const b = mgr.create("anthropic", "B");
      mgr.setAccountStatus("anthropic", a.id, "ready");
      mgr.setAccountStatus("anthropic", b.id, "ready");
      expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: a.id } });

      const until = Date.now() + 3_600_000;
      mgr.markAccountExhausted("anthropic", a.id, until);

      expect(refusalBlockedUntil(mgr.get("anthropic", a.id)!, Date.now())).not.toBeNull();
      expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: b.id } });
    });

    it("persists across manager instances (a restart must not un-bench it)", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      const a = mgr.create("anthropic", "A");
      mgr.setAccountStatus("anthropic", a.id, "ready");
      const until = Date.now() + 3_600_000;
      mgr.markAccountExhausted("anthropic", a.id, until);

      const reloaded = new ProviderAccountManager({
        credentialsDir: root,
        credentialStore: new CredentialStore(root),
      });
      expect(refusalBlockedUntil(reloaded.get("anthropic", a.id)!, Date.now())).not.toBeNull();
    });

    it("expires on its own, so a lockout can never outlive its reset", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      const a = mgr.create("anthropic", "A");
      mgr.setAccountStatus("anthropic", a.id, "ready");
      mgr.markAccountExhausted("anthropic", a.id, Date.now() - 1_000);

      expect(refusalBlockedUntil(mgr.get("anthropic", a.id)!, Date.now())).toBeNull();
    });

    it("ignores an unknown account rather than inventing a row", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      expect(mgr.markAccountExhausted("anthropic", "acct_nope", Date.now() + 1000)).toBeNull();
      expect(mgr.list("anthropic")).toEqual([]);
    });
  });

  describe("priority order (docs/150-multiple-provider-subscriptions req 2)", () => {
    function threeReady(): { mgr: ProviderAccountManager; ids: string[] } {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      const ids = ["A", "B", "C"].map((label) => {
        const account = mgr.create("anthropic", label);
        mgr.setAccountStatus("anthropic", account.id, "ready");
        return account.id;
      });
      return { mgr, ids };
    }

    it("selects in the user's order, not creation order", () => {
      const { mgr, ids } = threeReady();
      mgr.reorder("anthropic", [ids[2]!, ids[0]!, ids[1]!]);

      expect(mgr.accountsInSelectionOrder("anthropic").map((a) => a.id)).toEqual([ids[2], ids[0], ids[1]]);
      expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: ids[2] } });
    });

    it("exposes the user's order through list(), which is what the client renders", () => {
      const { mgr, ids } = threeReady();
      mgr.reorder("anthropic", [ids[2]!, ids[0]!, ids[1]!]);

      expect(mgr.list("anthropic").map((a) => a.id)).toEqual([ids[2], ids[0], ids[1]]);
      expect(mgr.list().filter((a) => a.serviceId === "anthropic").map((a) => a.id))
        .toEqual([ids[2], ids[0], ids[1]]);
    });

    it("survives a restart", () => {
      const { mgr, ids } = threeReady();
      mgr.reorder("anthropic", [ids[1]!, ids[2]!, ids[0]!]);

      const reloaded = new ProviderAccountManager({
        credentialsDir: root,
        credentialStore: new CredentialStore(root),
      });
      expect(reloaded.accountsInSelectionOrder("anthropic").map((a) => a.id)).toEqual([ids[1], ids[2], ids[0]]);
    });

    it("appends a newly connected account rather than inserting it", () => {
      const { mgr, ids } = threeReady();
      mgr.reorder("anthropic", [ids[2]!, ids[0]!, ids[1]!]);
      const fresh = mgr.create("anthropic", "D");
      mgr.setAccountStatus("anthropic", fresh.id, "ready");

      expect(mgr.accountsInSelectionOrder("anthropic").map((a) => a.id)).toEqual([ids[2], ids[0], ids[1], fresh.id]);
      expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: ids[2] } });
    });

    it("keeps isPrimary in step with position 0 so the two cannot disagree", () => {
      const { mgr, ids } = threeReady();
      mgr.reorder("anthropic", [ids[1]!, ids[0]!, ids[2]!]);

      expect(mgr.get("anthropic", ids[1]!)?.isPrimary).toBe(true);
      expect(mgr.get("anthropic", ids[0]!)?.isPrimary).toBe(false);
      expect(mgr.list("anthropic")[0]?.id).toBe(ids[1]);
    });

    it("rejects a partial, duplicated, or foreign order", () => {
      const { mgr, ids } = threeReady();
      expect(() => mgr.reorder("anthropic", [ids[0]!, ids[1]!])).toThrow(/exactly once/);
      expect(() => mgr.reorder("anthropic", [ids[0]!, ids[0]!, ids[1]!])).toThrow(/duplicates/);
      expect(() => mgr.reorder("anthropic", [ids[0]!, ids[1]!, "acct_nope"])).toThrow(/exactly once/);
      expect(mgr.accountsInSelectionOrder("anthropic").map((a) => a.id)).toEqual(ids);
    });

    it("answers a stale or duplicated order as the caller's mistake", () => {
      const { mgr, ids } = threeReady();
      for (const order of [[ids[0]!, ids[1]!], [ids[0]!, ids[0]!, ids[1]!]]) {
        expect(() => reorderProviderAccounts(mgr, "claude", order))
          .toThrow(expect.objectContaining({ statusCode: 400 }));
      }
    });

    const stripPriority = (mgr: ProviderAccountManager, ids: string[], primaryId: string): void => {
      for (const id of ids) {
        const account = mgr.get("anthropic", id)!;
        const { priority: _dropped, ...legacy } = account;
        store.upsertCredentialRoute({ ...legacy, isPrimary: id === primaryId });
      }
    };

    it("backfills priority from the order legacy rows already resolved to", () => {
      const { mgr, ids } = threeReady();
      stripPriority(mgr, ids as string[], ids[1]!);

      mgr.backfillPriority();

      expect(mgr.list("anthropic").map((a) => a.id)).toEqual([ids[1], ids[0], ids[2]]);
      expect(mgr.list("anthropic").map((a) => a.priority)).toEqual([0, 1, 2]);
      expect(
        store.listCredentialRoutes("anthropic", "sub").every((a) => typeof a.priority === "number"),
      ).toBe(true);
    });

    it("backfill is idempotent and does not disturb an explicit order", () => {
      const { mgr, ids } = threeReady();
      mgr.reorder("anthropic", [ids[2]!, ids[0]!, ids[1]!]);

      mgr.backfillPriority();
      mgr.backfillPriority();

      expect(mgr.list("anthropic").map((a) => a.id)).toEqual([ids[2], ids[0], ids[1]]);
    });

    it("derives isPrimary from position rather than the stored flag", () => {
      const { mgr, ids } = threeReady();
      const last = mgr.get("anthropic", ids[2]!)!;
      store.upsertCredentialRoute({ ...last, isPrimary: true });

      const rows = mgr.list("anthropic");
      expect(rows.map((a) => a.isPrimary)).toEqual([true, false, false]);
      expect(rows[0]!.id).toBe(ids[0]);
      expect(mgr.get("anthropic", ids[0]!)?.isPrimary).toBe(true);
      expect(mgr.get("anthropic", ids[2]!)?.isPrimary).toBe(false);
      expect(mgr.list("anthropic")[0]?.id).toBe(ids[0]);
    });

    it("moves the primary badge with the order", () => {
      const { mgr, ids } = threeReady();
      expect(mgr.list("anthropic")[0]?.id).toBe(ids[0]);

      mgr.reorder("anthropic", [ids[2]!, ids[0]!, ids[1]!]);

      expect(mgr.list("anthropic")[0]?.id).toBe(ids[2]);
      expect(mgr.list("anthropic").map((a) => a.isPrimary)).toEqual([true, false, false]);
    });
  });

  describe("proactive failover cutoffs (docs/150-multiple-provider-subscriptions reqs 4-6)", () => {
    const win = (usedPct: number | null) => ({
      usedPct,
      resetAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    it("moves new work off an account past the short-window cutoff (req 6)", () => {
      const { a, b } = twoReadyAccounts();
      const mgr = mgrWith({ [a]: { session: win(92) }, [b]: { session: win(10) } });

      expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: b } });
    });

    it("moves new work off an account past the weekly cutoff too (req 4)", () => {
      const { a, b } = twoReadyAccounts();
      const mgr = mgrWith({ [a]: { session: win(10), weekly: win(95) }, [b]: { session: win(10) } });

      expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: b } });
    });

    it("still uses an over-cutoff account when every account is over its cutoff", () => {
      const { a, b } = twoReadyAccounts();
      const mgr = mgrWith({ [a]: { session: win(92) }, [b]: { session: win(97) } });

      expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: a } });
    });

    it("honours a configured cutoff instead of the default", () => {
      const { a, b } = twoReadyAccounts();
      store.setFailoverCutoffs("anthropic", "sub", { session: 50 });
      const mgr = mgrWith({ [a]: { session: win(60) }, [b]: { session: win(10) } });

      expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: b } });
    });

    it("treats an unreported percentage as under the cutoff", () => {
      const { a } = twoReadyAccounts();
      const mgr = mgrWith({ [a]: { session: win(null) } });

      expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: a } });
    });

    describe("an expired window stops counting (docs/260-turn-level-account-routing req 8)", () => {
      const expired = (usedPct: number | null) => ({
        usedPct,
        resetAt: new Date(Date.now() - 60_000).toISOString(),
      });

      it("routes back to the primary once its short window has reset", () => {
        const { a, b } = twoReadyAccounts();
        const mgr = mgrWith({ [a]: { session: expired(100) }, [b]: { session: win(10) } });

        expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: a } });
      });

      it("still demotes on a live weekly window when the short one has reset", () => {
        const { a, b } = twoReadyAccounts();
        const mgr = mgrWith({
          [a]: { session: expired(100), weekly: win(95) },
          [b]: { session: win(10) },
        });

        expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: b } });
      });

      it("treats an unusable reset time as no evidence, for the cutoff tier", () => {
        const { a, b } = twoReadyAccounts();
        const mgr = mgrWith({
          [a]: { session: { usedPct: 95, resetAt: "not-a-date" } },
          [b]: { session: win(10) },
        });

        expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: a } });
      });

      it("treats an unusable reset time as no evidence, for the spent tier too", () => {
        const { a, b } = twoReadyAccounts();
        const mgr = mgrWith({
          [a]: { session: { usedPct: 100, resetAt: "" } },
          [b]: { session: win(10) },
        });

        expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: a } });
      });
    });

    describe("per-turn ordering (docs/260-turn-level-account-routing reqs 5, 8)", () => {
      it("orders an over-cutoff account behind a clear one, and a telemetry-spent one last", () => {
        const { a, b } = twoReadyAccounts();
        const mgr = mgrWith({ [a]: { session: win(92) }, [b]: { session: win(100) } });

        expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: a } });
        expect(mgr.selectAccountForTurn("anthropic", { exclude: [a] })).toEqual({
          ok: true,
          route: { kind: "account", id: b },
        });
      });

      it("under balanced, the session's current account keeps serving it though it was used last (req 8)", () => {
        const { a, b } = twoReadyAccounts();
        store.setSelectionMode("anthropic", "sub", "balanced");
        const mgr = mgrWith({ [a]: { session: win(10) }, [b]: { session: win(10) } });
        mgr.markAccountUsed("anthropic", a);

        expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: b } });
        expect(mgr.selectAccountForTurn("anthropic", { currentRouteId: a })).toEqual({
          ok: true,
          route: { kind: "account", id: a },
        });
        store.setSelectionMode("anthropic", "sub", "strict");
      });

      it("under strict, a session on the secondary is never moved back to the primary (req 8)", () => {
        const { a, b } = twoReadyAccounts();
        const mgr = mgrWith({ [a]: { session: win(10) }, [b]: { session: win(10) } });

        expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: true, route: { kind: "account", id: a } });
        expect(mgr.selectAccountForTurn("anthropic", { currentRouteId: b })).toEqual({
          ok: true,
          route: { kind: "account", id: b },
        });
      });

      it("a current account that is over its cutoff yields to a clear one (req 8)", () => {
        const { a, b } = twoReadyAccounts();
        store.setSelectionMode("anthropic", "sub", "balanced");
        const mgr = mgrWith({ [a]: { session: win(95) }, [b]: { session: win(10) } });

        expect(mgr.selectAccountForTurn("anthropic", { currentRouteId: a })).toEqual({
          ok: true,
          route: { kind: "account", id: b },
        });
        store.setSelectionMode("anthropic", "sub", "strict");
      });

      it("a current account stays when no account is clear of its cutoff (req 8)", () => {
        const { a, b } = twoReadyAccounts();
        const mgr = mgrWith({ [a]: { session: win(95) }, [b]: { session: win(95) } });

        expect(mgr.selectAccountForTurn("anthropic", { currentRouteId: b })).toEqual({
          ok: true,
          route: { kind: "account", id: b },
        });
      });

      it("a current account that is excluded after a refusal is left (req 8)", () => {
        const { a, b } = twoReadyAccounts();
        const mgr = mgrWith({ [a]: { session: win(10) }, [b]: { session: win(10) } });

        expect(mgr.selectAccountForTurn("anthropic", { currentRouteId: b, exclude: [b] })).toEqual({
          ok: true,
          route: { kind: "account", id: a },
        });
      });
    });
  });

  describe("selectAccountForTurn (docs/150-multiple-provider-subscriptions reqs 13, 14, 17)", () => {
    const READY = "ready" as const;

    it("skips an exhausted account and picks the next one with quota", () => {
      const { a, b } = twoReadyAccounts();

      const quota = mgrWith({
        [a]: { session: { usedPct: 100, resetAt: new Date(Date.now() + 3_600_000).toISOString() } },
        [b]: { session: { usedPct: 20, resetAt: new Date(Date.now() + 3_600_000).toISOString() } },
      });

      expect(quota.selectAccountForTurn("anthropic")).toEqual({
        ok: true,
        route: { kind: "account", id: b },
      });
    });

    it("tries the first telemetry-spent account instead of failing untried (reqs 5, 9)", () => {
      const { a, b } = twoReadyAccounts();

      const later = new Date(Date.now() + 7_200_000).toISOString();
      const sooner = new Date(Date.now() + 1_800_000).toISOString();
      const quota = mgrWith({
        [a]: { session: { usedPct: 100, resetAt: later } },
        [b]: { session: { usedPct: 100, resetAt: sooner } },
      });

      expect(quota.selectAccountForTurn("anthropic")).toEqual({
        ok: true,
        route: { kind: "account", id: a },
      });
    });

    it("reports all_exhausted only from remembered refusals, with the soonest re-try (req 9)", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      const a = mgr.create("anthropic", "A");
      const b = mgr.create("anthropic", "B");
      mgr.setAccountStatus("anthropic", a.id, READY);
      mgr.setAccountStatus("anthropic", b.id, READY);
      mgr.markAccountExhausted("anthropic", a.id, Date.now() + 7_200_000);
      mgr.markAccountExhausted("anthropic", b.id, Date.now() + 7_200_000);

      const selection = mgr.selectAccountForTurn("anthropic");
      expect(selection).toMatchObject({ ok: false, reason: "all_exhausted" });
      expect(mgr.selectAccountForTurn("anthropic", { optimistic: true })).toEqual({
        ok: true,
        route: { kind: "account", id: a.id },
      });
    });

    it("never fails over onto metered API billing (req 12)", () => {
      process.env.ANTHROPIC_API_KEY = "sk-ant-test";
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      const a = mgr.create("anthropic", "A");
      mgr.setAccountStatus("anthropic", a.id, READY);
      const quota = mgrWith({
        [a.id]: { session: { usedPct: 100, resetAt: new Date(Date.now() + 3_600_000).toISOString() } },
      });

      expect(quota.selectAccountForTurn("anthropic")).toEqual({
        ok: true,
        route: { kind: "account", id: a.id },
      });
      quota.markAccountExhausted("anthropic", a.id, Date.now() + 3_600_000);
      expect(quota.selectAccountForTurn("anthropic").ok).toBe(false);
    });

    it("treats unknown quota as usable rather than locking out a fresh account", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      const a = mgr.create("anthropic", "A");
      mgr.setAccountStatus("anthropic", a.id, READY);
      const quota = mgrWith({ [a.id]: { session: { usedPct: null, resetAt: "x" } } });

      expect(quota.selectAccountForTurn("anthropic")).toEqual({
        ok: true,
        route: { kind: "account", id: a.id },
      });
    });

    it("ignores an exhausted window whose reset has already passed", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      const a = mgr.create("anthropic", "A");
      mgr.setAccountStatus("anthropic", a.id, READY);
      const quota = mgrWith({
        [a.id]: { session: { usedPct: 100, resetAt: new Date(Date.now() - 60_000).toISOString() } },
      });

      expect(quota.selectAccountForTurn("anthropic").ok).toBe(true);
    });

    it("reports auth_required when nothing is connected", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      expect(mgr.selectAccountForTurn("anthropic")).toEqual({ ok: false, reason: "auth_required" });
    });

    it("treats a LEGACY bench with no observation clock as expired — the deploy migration (req 9)", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      const a = mgr.create("anthropic", "A");
      mgr.setAccountStatus("anthropic", a.id, READY);
      store.upsertCredentialRoute({
        ...mgr.get("anthropic", a.id)!,
        exhaustedUntil: Date.now() + 7 * 24 * 3_600_000,
        exhaustedAt: null,
      });

      expect(mgr.selectAccountForTurn("anthropic")).toEqual({
        ok: true,
        route: { kind: "account", id: a.id },
      });
    });

    it("re-probes a refusal after the cap even when the stated reset is far away (req 9)", () => {
      const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
      const a = mgr.create("anthropic", "A");
      mgr.setAccountStatus("anthropic", a.id, READY);
      const weekly = Date.now() + 7 * 24 * 3_600_000;
      store.upsertCredentialRoute({
        ...mgr.get("anthropic", a.id)!,
        exhaustedUntil: weekly,
        exhaustedAt: Date.now() - REFUSAL_REPROBE_MS - 60_000,
      });

      expect(mgr.selectAccountForTurn("anthropic")).toEqual({
        ok: true,
        route: { kind: "account", id: a.id },
      });
    });

    describe("refusal memory clearing (req 9)", () => {
      function setupBenchedPair() {
        const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
        const healthy = mgr.create("anthropic", "Healthy");
        const spent = mgr.create("anthropic", "Spent");
        mgr.setAccountStatus("anthropic", healthy.id, READY);
        mgr.setAccountStatus("anthropic", spent.id, READY);
        const exhaustedAt = Date.now() - 1_000;
        for (const account of [healthy, spent]) {
          store.upsertCredentialRoute({
            ...mgr.get("anthropic", account.id)!,
            exhaustedUntil: Date.now() + 3_600_000,
            exhaustedAt,
          });
        }
        return { healthy, spent, exhaustedAt };
      }

      const windows = (fetchedAt: number, weeklyPct: number | null = 19) => ({
        session: { usedPct: 2, resetAt: new Date(Date.now() + 3_600_000).toISOString() },
        weekly: { usedPct: weeklyPct, resetAt: new Date(Date.now() + 7_200_000).toISOString() },
        fetchedAt,
      });

      it("a newer healthy snapshot clears the refusal during selection", () => {
        const { healthy, spent, exhaustedAt } = setupBenchedPair();
        const quota = mgrWith({
          [healthy.id]: windows(exhaustedAt + 1),
          [spent.id]: {
            ...windows(exhaustedAt + 1),
            session: { usedPct: 100, resetAt: new Date(Date.now() + 3_600_000).toISOString() },
          },
        });

        expect(quota.selectAccountForTurn("anthropic")).toEqual({
          ok: true,
          route: { kind: "account", id: healthy.id },
        });
        expect(store.getCredentialRoute(healthy.id)?.exhaustedUntil).toBeNull();
        expect(store.getCredentialRoute(spent.id)?.exhaustedUntil).not.toBeNull();
      });

      it("a rolled-over 100% window does not hold the refusal open", () => {
        const { healthy, exhaustedAt } = setupBenchedPair();
        const quota = mgrWith({
          [healthy.id]: {
            ...windows(exhaustedAt + 1),
            weekly: { usedPct: 100, resetAt: new Date(Date.now() - 60_000).toISOString() },
          },
        });

        expect(quota.selectAccountForTurn("anthropic")).toEqual({
          ok: true,
          route: { kind: "account", id: healthy.id },
        });
        expect(store.getCredentialRoute(healthy.id)?.exhaustedUntil).toBeNull();
      });

      it("a null usedPct counts as HEALTHY — below the warning threshold, not unknown-bad", () => {
        const { healthy, exhaustedAt } = setupBenchedPair();
        const quota = mgrWith({ [healthy.id]: windows(exhaustedAt + 1, null) });

        expect(quota.selectAccountForTurn("anthropic")).toEqual({
          ok: true,
          route: { kind: "account", id: healthy.id },
        });
        expect(store.getCredentialRoute(healthy.id)?.exhaustedUntil).toBeNull();
      });

      it("keeps the memory when quota is absent — but the cap still bounds it", () => {
        const { healthy, spent } = setupBenchedPair();
        const quota = mgrWith({});
        expect(quota.selectAccountForTurn("anthropic")).toMatchObject({ ok: false, reason: "all_exhausted" });
        expect(store.getCredentialRoute(healthy.id)?.exhaustedUntil).not.toBeNull();
        expect(store.getCredentialRoute(spent.id)?.exhaustedUntil).not.toBeNull();
      });

      it("keeps the memory when either window remains exhausted", () => {
        const { healthy, exhaustedAt } = setupBenchedPair();
        const quota = mgrWith({ [healthy.id]: windows(exhaustedAt + 1, 100) });
        quota.selectAccountForTurn("anthropic");
        expect(store.getCredentialRoute(healthy.id)?.exhaustedUntil).not.toBeNull();
      });

      it("rejects an older snapshot but accepts a later one after a restart", () => {
        const { healthy, exhaustedAt } = setupBenchedPair();
        const stale = mgrWith({ [healthy.id]: windows(exhaustedAt - 1) });
        stale.selectAccountForTurn("anthropic");
        expect(store.getCredentialRoute(healthy.id)?.exhaustedUntil).not.toBeNull();

        const restartedStore = new CredentialStore(root);
        const fresh = mgrWith({ [healthy.id]: windows(exhaustedAt + 1) }, restartedStore);
        expect(fresh.selectAccountForTurn("anthropic")).toEqual({
          ok: true,
          route: { kind: "account", id: healthy.id },
        });
        expect(restartedStore.getCredentialRoute(healthy.id)?.exhaustedUntil).toBeNull();
      });

      it("does not let a pre-failure snapshot weaken same-turn failover", () => {
        const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
        const account = mgr.create("anthropic", "Account");
        mgr.setAccountStatus("anthropic", account.id, READY);
        const snapshotAt = Date.now() - 1_000;
        const quota = mgrWith({ [account.id]: windows(snapshotAt) });
        quota.markAccountExhausted("anthropic", account.id, Date.now() + 3_600_000);

        expect(quota.selectAccountForTurn("anthropic")).toMatchObject({ ok: false, reason: "all_exhausted" });
      });

      it("refreshes the observation clock and adopts the newest stated reset on a repeated refusal", () => {
        const mgr = new ProviderAccountManager({ credentialsDir: root, credentialStore: store });
        const account = mgr.create("anthropic", "Account");
        mgr.setAccountStatus("anthropic", account.id, READY);
        const far = Date.now() + 7_200_000;
        mgr.markAccountExhausted("anthropic", account.id, far);
        const first = store.getCredentialRoute(account.id)!;
        const snapshotAt = first.exhaustedAt! + 1;
        while (Date.now() <= snapshotAt) { /* establish strict event order */ }
        const quota = mgrWith({ [account.id]: windows(snapshotAt) });
        const near = Date.now() + 60_000;
        quota.markAccountExhausted("anthropic", account.id, near);

        expect(quota.selectAccountForTurn("anthropic")).toMatchObject({ ok: false, reason: "all_exhausted" });
        expect(store.getCredentialRoute(account.id)?.exhaustedUntil).toBe(near);
      });
    });
  });
});

describe("accountCredentialHarness (docs/340)", () => {
  it("gives OpenCode 2 Claude's files for a Claude account and keeps every other pair as it was", () => {
    expect(accountCredentialHarness("opencode2", "anthropic")).toBe("claude");
    // OpenCode 1 has no Claude route (req 2).
    expect(accountCredentialHarness("opencode", "anthropic")).toBe("opencode");
    expect(accountCredentialHarness("opencode2", "openai")).toBe("opencode2");
    expect(accountCredentialHarness("opencode", undefined)).toBe("opencode");
    expect(accountCredentialHarness("claude", "anthropic")).toBe("claude");
    expect(accountCredentialHarness("codex", "openai")).toBe("codex");
  });
});
