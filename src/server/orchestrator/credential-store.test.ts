import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CredentialStore } from "./credential-store.js";
import { SecretCipher, isEncrypted } from "./secret-cipher.js";
import { generateSshHostKey } from "./ssh-hosts.js";

describe("CredentialStore", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  function createTmpDir(): string {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-cred-store-"));
    return tmpDir;
  }

  describe("failover cutoffs", () => {
    it("defaults both windows to 90% (req 5)", () => {
      const store = new CredentialStore(createTmpDir());
      expect(store.getFailoverCutoffs("anthropic", "sub")).toEqual({ session: 90, weekly: 90 });
    });

    it("persists per provider, independently", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir);
      store.setFailoverCutoffs("anthropic", "sub", { session: 70 });

      expect(store.getFailoverCutoffs("anthropic", "sub")).toEqual({ session: 70, weekly: 90 });
      expect(store.getFailoverCutoffs("openai", "sub")).toEqual({ session: 90, weekly: 90 });
      expect(new CredentialStore(dir).getFailoverCutoffs("anthropic", "sub")).toEqual({ session: 70, weekly: 90 });
    });

    it("leaves the other window alone on a partial update", () => {
      const store = new CredentialStore(createTmpDir());
      store.setFailoverCutoffs("anthropic", "sub", { session: 50, weekly: 60 });
      store.setFailoverCutoffs("anthropic", "sub", { weekly: 80 });

      expect(store.getFailoverCutoffs("anthropic", "sub")).toEqual({ session: 50, weekly: 80 });
    });

    it("clamps an out-of-range or non-numeric stored value instead of trusting it", () => {
      const dir = createTmpDir();
      fs.writeFileSync(
        path.join(dir, "shipit-credentials.json"),
        JSON.stringify({ failoverCutoffs: { claude: { session: 0, weekly: 150 } } }),
      );
      expect(new CredentialStore(dir).getFailoverCutoffs("anthropic", "sub")).toEqual({ session: 1, weekly: 100 });
    });
  });

  describe("markCredentialRouteExhausted", () => {
    const routeOf = (id: string, billingMode: "sub" | "key") => ({
      id,
      serviceId: "zai",
      billingMode,
      via: "string" as const,
      label: id,
      isPrimary: false,
      status: "ready" as const,
      createdAt: 0,
      updatedAt: 0,
    });

    it("benches a subscription credential", () => {
      const store = new CredentialStore(createTmpDir());
      store.upsertCredentialRouteWithSecret(routeOf("cred_a", "sub"), "k");
      expect(store.markCredentialRouteExhausted("cred_a", 5_000)?.exhaustedUntil).toBe(5_000);
    });

    it("refuses a metered key — it has no subscription window to exhaust", () => {
      const store = new CredentialStore(createTmpDir());
      store.upsertCredentialRouteWithSecret(routeOf("cred_k", "key"), "k");
      expect(store.markCredentialRouteExhausted("cred_k", 5_000)).toBeNull();
      expect(store.getCredentialRoute("cred_k")?.exhaustedUntil).toBeUndefined();
    });

    it("the newest refusal's stated reset wins, even when it is earlier", () => {
      const store = new CredentialStore(createTmpDir());
      store.upsertCredentialRouteWithSecret(routeOf("cred_a", "sub"), "k");
      store.markCredentialRouteExhausted("cred_a", 9_000);
      store.markCredentialRouteExhausted("cred_a", 1_000);
      expect(store.getCredentialRoute("cred_a")?.exhaustedUntil).toBe(1_000);
    });

    it("ignores an unknown id", () => {
      const store = new CredentialStore(createTmpDir());
      expect(store.markCredentialRouteExhausted("cred_gone", 5_000)).toBeNull();
    });
  });

  describe("credential route auth_failed", () => {
    const stringRoute = (id: string) => ({
      id,
      serviceId: "anthropic",
      billingMode: "sub" as const,
      via: "string" as const,
      label: id,
      isPrimary: false,
      status: "ready" as const,
      createdAt: 0,
      updatedAt: 0,
    });

    const accountRoute = (id: string) => ({ ...stringRoute(id), via: "account" as const });

    it("marks a refused supplied secret, so the row stops reading ready", () => {
      const store = new CredentialStore(createTmpDir());
      store.upsertCredentialRouteWithSecret(stringRoute("cred_a"), "tok");
      expect(store.markCredentialRouteAuthFailed("cred_a")).toBe(true);
      expect(store.getCredentialRoute("cred_a")?.status).toBe("auth_failed");
    });

    it("leaves an account row alone — its sign-in flow owns its status", () => {
      const store = new CredentialStore(createTmpDir());
      store.upsertCredentialRoute(accountRoute("acct_a"));
      expect(store.markCredentialRouteAuthFailed("acct_a")).toBe(false);
      expect(store.getCredentialRoute("acct_a")?.status).toBe("ready");
    });

    it("reports no change on a second mark, so callers can skip the broadcast", () => {
      const store = new CredentialStore(createTmpDir());
      store.upsertCredentialRouteWithSecret(stringRoute("cred_a"), "tok");
      store.markCredentialRouteAuthFailed("cred_a");
      expect(store.markCredentialRouteAuthFailed("cred_a")).toBe(false);
    });

    it("clears on proof by use, so a recovered credential stops demanding attention", () => {
      const store = new CredentialStore(createTmpDir());
      store.upsertCredentialRouteWithSecret(stringRoute("cred_a"), "tok");
      store.markCredentialRouteAuthFailed("cred_a");
      expect(store.clearCredentialRouteAuthFailed("cred_a")).toBe(true);
      expect(store.getCredentialRoute("cred_a")?.status).toBe("ready");
    });

    it("clearing a ready row is a no-op, so the success path costs no write", () => {
      const store = new CredentialStore(createTmpDir());
      store.upsertCredentialRouteWithSecret(stringRoute("cred_a"), "tok");
      expect(store.clearCredentialRouteAuthFailed("cred_a")).toBe(false);
    });

    it("a replaced secret clears the previous value's verdict", () => {
      const store = new CredentialStore(createTmpDir());
      store.upsertCredentialRouteWithSecret(stringRoute("cred_a"), "stale");
      store.markCredentialRouteAuthFailed("cred_a");
      store.setCredentialSecret("cred_a", "fresh");
      expect(store.getCredentialRoute("cred_a")?.status).toBe("ready");
      expect(store.getCredentialSecret("cred_a")).toBe("fresh");
    });

    it("survives a reload — the verdict is persisted, not in-memory", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir);
      store.upsertCredentialRouteWithSecret(stringRoute("cred_a"), "tok");
      store.markCredentialRouteAuthFailed("cred_a");
      expect(new CredentialStore(dir).getCredentialRoute("cred_a")?.status).toBe("auth_failed");
    });

    it("does not bench the route — 358 asks for surfaced state, not exclusion", () => {
      const store = new CredentialStore(createTmpDir());
      store.upsertCredentialRouteWithSecret(stringRoute("cred_a"), "tok");
      store.markCredentialRouteAuthFailed("cred_a");
      const route = store.getCredentialRoute("cred_a");
      expect(route?.exhaustedUntil ?? null).toBeNull();
      expect(store.getCredentialSecret("cred_a")).toBe("tok");
    });

    it("ignores an unknown id rather than inventing a row", () => {
      const store = new CredentialStore(createTmpDir());
      expect(store.markCredentialRouteAuthFailed("cred_gone")).toBe(false);
      expect(store.clearCredentialRouteAuthFailed("cred_gone")).toBe(false);
    });
  });

  describe("agentEnv", () => {
    it("returns undefined for unset key", () => {
      const store = new CredentialStore(createTmpDir());
      expect(store.getAgentEnv("OPENAI_API_KEY")).toBeUndefined();
    });

    it("set persists and get retrieves", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir);
      store.setAgentEnv("OPENAI_API_KEY", "sk-test");

      expect(store.getAgentEnv("OPENAI_API_KEY")).toBe("sk-test");
    });

    it("getAllAgentEnv returns all stored keys", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir);
      store.setAgentEnv("OPENAI_API_KEY", "sk-1");
      store.setAgentEnv("GOOGLE_API_KEY", "AIza-2");

      expect(store.getAllAgentEnv()).toEqual({
        OPENAI_API_KEY: "sk-1",
        GOOGLE_API_KEY: "AIza-2",
      });
    });

    it("new instance reads back saved env", () => {
      const dir = createTmpDir();
      new CredentialStore(dir).setAgentEnv("mcp__acme__TOKEN", "sk-persisted");

      const store2 = new CredentialStore(dir);
      expect(store2.getAgentEnv("mcp__acme__TOKEN")).toBe("sk-persisted");
    });
  });

  describe("githubToken", () => {
    it("returns null when not set", () => {
      const store = new CredentialStore(createTmpDir());
      expect(store.getGithubToken()).toBeNull();
    });

    it("set and get round-trip", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir);
      store.setGithubToken("ghp_test123");

      expect(store.getGithubToken()).toBe("ghp_test123");
    });

    it("clear removes token", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir);
      store.setGithubToken("ghp_test123");
      store.clearGithubToken();

      expect(store.getGithubToken()).toBeNull();
    });

    it("returns null for empty string token", () => {
      const dir = createTmpDir();
      fs.writeFileSync(
        path.join(dir, "shipit-credentials.json"),
        JSON.stringify({ githubToken: "" }),
      );

      const store = new CredentialStore(dir);
      expect(store.getGithubToken()).toBeNull();
    });

    it("new instance reads back saved token", () => {
      const dir = createTmpDir();
      new CredentialStore(dir).setGithubToken("ghp_persisted");

      const store2 = new CredentialStore(dir);
      expect(store2.getGithubToken()).toBe("ghp_persisted");
    });
  });

  describe("mixed credentials", () => {
    it("all credential types coexist in one file", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir);
      store.setAgentEnv("OPENAI_API_KEY", "sk-abc");
      store.setGithubToken("ghp_xyz");

      const raw = JSON.parse(fs.readFileSync(path.join(dir, "shipit-credentials.json"), "utf-8"));
      expect(raw).toEqual({
        agentEnv: { OPENAI_API_KEY: "sk-abc" },
        githubToken: "ghp_xyz",
        githubOnboardingCompletedAt: expect.any(String),
        credentialRoutes: [],
      });
    });

    it("clear removes everything", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir);
      store.setAgentEnv("OPENAI_API_KEY", "sk-abc");
      store.setGithubToken("ghp_xyz");

      store.clear();
      expect(store.getAgentEnv("OPENAI_API_KEY")).toBeUndefined();
      expect(store.getGithubToken()).toBeNull();
    });
  });

  describe("edge cases", () => {
    it("handles corrupt JSON gracefully", () => {
      const dir = createTmpDir();
      fs.writeFileSync(path.join(dir, "shipit-credentials.json"), "not json{{{");

      const store = new CredentialStore(dir);
      expect(store.getGithubToken()).toBeNull();
    });

    it("creates directory if missing", () => {
      const dir = createTmpDir();
      const nested = path.join(dir, "sub", "dir");
      const store = new CredentialStore(nested);
      store.setAgentEnv("OPENAI_API_KEY", "sk-test");

      expect(fs.existsSync(path.join(nested, "shipit-credentials.json"))).toBe(true);
    });

    it("file has restrictive permissions", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir);
      store.setGithubToken("ghp_secret");

      const stat = fs.statSync(path.join(dir, "shipit-credentials.json"));
      expect(stat.mode & 0o777).toBe(0o600);
    });
  });

  describe("mcpServers", () => {
    const linear = {
      name: "linear",
      type: "stdio" as const,
      command: "npx",
      args: ["-y", "@anthropic-ai/linear-mcp"],
      env: { LINEAR_API_KEY: "$secret:mcp__linear__LINEAR_API_KEY" },
      enabled: true,
    };

    it("set/get/getAll round-trips and survives reload", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir);
      store.setMcpServer("linear", linear);

      expect(store.getMcpServer("linear")).toEqual(linear);
      expect(Object.keys(store.getAllMcpServers())).toEqual(["linear"]);

      const reloaded = new CredentialStore(dir);
      expect(reloaded.getMcpServer("linear")).toEqual(linear);
    });

    it("enforces config.name === key on write", () => {
      const store = new CredentialStore(createTmpDir());
      store.setMcpServer("renamed", { ...linear, name: "stale" });
      expect(store.getMcpServer("renamed")?.name).toBe("renamed");
    });

    it("deleteMcpServer removes the blob but not its secrets", () => {
      const store = new CredentialStore(createTmpDir());
      store.setMcpServer("linear", linear);
      store.setMcpSecret("mcp__linear__LINEAR_API_KEY", "lin_api_abc");
      store.deleteMcpServer("linear");

      expect(store.getMcpServer("linear")).toBeUndefined();
      expect(store.getAgentEnv("mcp__linear__LINEAR_API_KEY")).toBe("lin_api_abc");
    });

    it("setMcpSecret rejects non-mcp keys", () => {
      const store = new CredentialStore(createTmpDir());
      expect(() => store.setMcpSecret("OPENAI_API_KEY", "x")).toThrow(/mcp__/);
    });

    it("setMcpSecret persists mcp__* values that survive reload", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir);
      store.setMcpSecret("mcp__linear__LINEAR_API_KEY", "lin_api_abc");
      expect(new CredentialStore(dir).getAgentEnv("mcp__linear__LINEAR_API_KEY")).toBe(
        "lin_api_abc",
      );
    });

    it("deleteMcpSecretsForServer clears only that server's mcp__* keys", () => {
      const store = new CredentialStore(createTmpDir());
      store.setMcpSecret("mcp__linear__LINEAR_API_KEY", "a");
      store.setMcpSecret("mcp__linear__OTHER", "b");
      store.setMcpSecret("mcp__sentry__SENTRY_AUTH_TOKEN", "c");
      store.setAgentEnv("OPENAI_API_KEY", "sk");

      store.deleteMcpSecretsForServer("linear");

      expect(store.getAgentEnv("mcp__linear__LINEAR_API_KEY")).toBeUndefined();
      expect(store.getAgentEnv("mcp__linear__OTHER")).toBeUndefined();
      expect(store.getAgentEnv("mcp__sentry__SENTRY_AUTH_TOKEN")).toBe("c");
      expect(store.getAgentEnv("OPENAI_API_KEY")).toBe("sk");
    });

    it("clear() wipes both mcpServers and mcp__* secrets", () => {
      const store = new CredentialStore(createTmpDir());
      store.setMcpServer("linear", linear);
      store.setMcpSecret("mcp__linear__LINEAR_API_KEY", "lin_api_abc");
      store.clear();

      expect(store.getAllMcpServers()).toEqual({});
      expect(store.getAgentEnv("mcp__linear__LINEAR_API_KEY")).toBeUndefined();
    });
  });

  describe("mcpOAuth", () => {
    it("setMcpOAuthTokens persists and stamps obtainedAt", () => {
      const store = new CredentialStore(createTmpDir());
      store.setMcpOAuthTokens("notion_oauth", {
        accessToken: "at_xyz",
        refreshToken: "rt_xyz",
        clientId: "cid",
        expiresAt: 1_700_000_000_000,
      });
      const got = store.getMcpOAuthTokens("notion_oauth");
      expect(got?.accessToken).toBe("at_xyz");
      expect(got?.refreshToken).toBe("rt_xyz");
      expect(got?.clientId).toBe("cid");
      expect(got?.expiresAt).toBe(1_700_000_000_000);
      expect(got?.obtainedAt).toBeTruthy();
    });

    it("preserves a caller-supplied obtainedAt", () => {
      const store = new CredentialStore(createTmpDir());
      store.setMcpOAuthTokens("notion_oauth", {
        accessToken: "x",
        obtainedAt: "2024-01-01T00:00:00.000Z",
      });
      expect(store.getMcpOAuthTokens("notion_oauth")?.obtainedAt).toBe(
        "2024-01-01T00:00:00.000Z",
      );
    });

    it("returns a defensive copy from get", () => {
      const store = new CredentialStore(createTmpDir());
      store.setMcpOAuthTokens("notion_oauth", { accessToken: "x" });
      const got = store.getMcpOAuthTokens("notion_oauth")!;
      got.accessToken = "mutated";
      expect(store.getMcpOAuthTokens("notion_oauth")?.accessToken).toBe("x");
    });

    it("getAllMcpOAuthTokens returns a fresh per-entry copy", () => {
      const store = new CredentialStore(createTmpDir());
      store.setMcpOAuthTokens("sentry_oauth", { accessToken: "x" });
      store.setMcpOAuthTokens("notion_oauth", { accessToken: "y" });
      const all = store.getAllMcpOAuthTokens();
      all.sentry_oauth.accessToken = "mutated";
      expect(store.getMcpOAuthTokens("sentry_oauth")?.accessToken).toBe("x");
      expect(Object.keys(all).sort()).toEqual(["notion_oauth", "sentry_oauth"]);
    });

    it("deleteMcpOAuthTokens removes a single source", () => {
      const store = new CredentialStore(createTmpDir());
      store.setMcpOAuthTokens("sentry_oauth", { accessToken: "x" });
      store.setMcpOAuthTokens("notion_oauth", { accessToken: "y" });
      store.deleteMcpOAuthTokens("sentry_oauth");
      expect(store.getMcpOAuthTokens("sentry_oauth")).toBeUndefined();
      expect(store.getMcpOAuthTokens("notion_oauth")?.accessToken).toBe("y");
    });

    it("survives a reload from disk", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir);
      store.setMcpOAuthTokens("notion_oauth", {
        accessToken: "at_xyz",
        refreshToken: "rt_xyz",
      });
      const reloaded = new CredentialStore(dir);
      expect(reloaded.getMcpOAuthTokens("notion_oauth")?.accessToken).toBe("at_xyz");
      expect(reloaded.getMcpOAuthTokens("notion_oauth")?.refreshToken).toBe("rt_xyz");
    });

    it("clear() wipes mcpOAuth tokens too", () => {
      const store = new CredentialStore(createTmpDir());
      store.setMcpOAuthTokens("notion_oauth", { accessToken: "x" });
      store.clear();
      expect(store.getMcpOAuthTokens("notion_oauth")).toBeUndefined();
    });
  });

  describe("mcpOAuthClients (docs/139 — RFC 7591 DCR)", () => {
    it("stores, reads (defensive copy), and persists registered clients", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir);
      store.setMcpOAuthClient("notion_oauth", {
        clientId: "cid",
        clientSecret: "sec",
        registeredAt: 123,
      });
      const got = store.getMcpOAuthClient("notion_oauth")!;
      expect(got.clientId).toBe("cid");
      expect(got.clientSecret).toBe("sec");
      got.clientId = "mutated";
      expect(store.getMcpOAuthClient("notion_oauth")?.clientId).toBe("cid");
      const reloaded = new CredentialStore(dir);
      expect(reloaded.getMcpOAuthClient("notion_oauth")?.clientId).toBe("cid");
    });

    it("returns undefined for an unregistered provider", () => {
      const store = new CredentialStore(createTmpDir());
      expect(store.getMcpOAuthClient("notion_oauth")).toBeUndefined();
    });

    it("deleteMcpOAuthClient removes only the targeted client", () => {
      const store = new CredentialStore(createTmpDir());
      store.setMcpOAuthClient("notion_oauth", { clientId: "n", registeredAt: 1 });
      store.setMcpOAuthClient("sentry_oauth", { clientId: "l", registeredAt: 1 });
      store.deleteMcpOAuthClient("notion_oauth");
      expect(store.getMcpOAuthClient("notion_oauth")).toBeUndefined();
      expect(store.getMcpOAuthClient("sentry_oauth")?.clientId).toBe("l");
    });

    it("clear() wipes registered clients too", () => {
      const store = new CredentialStore(createTmpDir());
      store.setMcpOAuthClient("notion_oauth", { clientId: "n", registeredAt: 1 });
      store.clear();
      expect(store.getMcpOAuthClient("notion_oauth")).toBeUndefined();
    });
  });

  describe("encryption", () => {
    it("encrypts the on-disk file but round-trips through the API", () => {
      const dir = createTmpDir();
      const cipher = new SecretCipher(crypto.randomBytes(32));
      const store = new CredentialStore(dir, cipher);
      store.setGithubToken("ghp_secret");
      store.setAgentEnv("mcp__acme__TOKEN", "sk-secret");

      const raw = fs.readFileSync(path.join(dir, "shipit-credentials.json"), "utf-8");
      expect(isEncrypted(raw.trim())).toBe(true);
      expect(raw).not.toContain("ghp_secret");
      expect(raw).not.toContain("sk-secret");

      const reloaded = new CredentialStore(dir, cipher);
      expect(reloaded.getGithubToken()).toBe("ghp_secret");
      expect(reloaded.getAgentEnv("mcp__acme__TOKEN")).toBe("sk-secret");
    });

    it("keeps mode 0600 on the encrypted file", () => {
      const dir = createTmpDir();
      const store = new CredentialStore(dir, new SecretCipher(crypto.randomBytes(32)));
      store.setGithubToken("ghp_secret");
      const stat = fs.statSync(path.join(dir, "shipit-credentials.json"));
      expect(stat.mode & 0o777).toBe(0o600);
    });

    it("reads a legacy plaintext file and re-encrypts it on construction", () => {
      const dir = createTmpDir();
      fs.writeFileSync(
        path.join(dir, "shipit-credentials.json"),
        JSON.stringify({ githubToken: "ghp_legacy" }),
      );

      const cipher = new SecretCipher(crypto.randomBytes(32));
      const store = new CredentialStore(dir, cipher);
      expect(store.getGithubToken()).toBe("ghp_legacy");
      const raw = fs.readFileSync(path.join(dir, "shipit-credentials.json"), "utf-8");
      expect(isEncrypted(raw.trim())).toBe(true);
      expect(raw).not.toContain("ghp_legacy");
    });

    it("fails closed (throws) on a wrong key rather than wiping data", () => {
      const dir = createTmpDir();
      new CredentialStore(dir, new SecretCipher(crypto.randomBytes(32))).setGithubToken(
        "ghp_secret",
      );
      expect(() => new CredentialStore(dir, new SecretCipher(crypto.randomBytes(32)))).toThrow();
    });

    it("fails closed (throws) when the file is encrypted but no cipher is configured", () => {
      const dir = createTmpDir();
      new CredentialStore(dir, new SecretCipher(crypto.randomBytes(32))).setGithubToken(
        "ghp_secret",
      );
      expect(() => new CredentialStore(dir)).toThrow(/encrypted/);
    });

    it("repairs a pre-existing looser file mode to 0600 on save", () => {
      const dir = createTmpDir();
      const file = path.join(dir, "shipit-credentials.json");
      fs.writeFileSync(file, JSON.stringify({ githubToken: "ghp_legacy" }), { mode: 0o644 });
      fs.chmodSync(file, 0o644);

      new CredentialStore(dir, new SecretCipher(crypto.randomBytes(32)));
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });
  });

  describe("an unreadable store (planning#573)", () => {
    // Mode bits cannot produce EACCES for a root test runner, so the failure is injected.
    // Writes stay real, so a preserved file proves the guard and not a denied write.
    function withUnreadable(file: string, code: string, run: () => void): void {
      const real = fs.readFileSync.bind(fs);
      const spy = vi
        .spyOn(fs, "readFileSync")
        .mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
          if (target === file) {
            const err: NodeJS.ErrnoException = new Error(`${code}: read failed, open '${file}'`);
            err.code = code;
            throw err;
          }
          return (real as (...args: unknown[]) => unknown)(target, ...rest);
        }) as unknown as typeof fs.readFileSync);
      try {
        run();
      } finally {
        spy.mockRestore();
      }
    }

    // Every non-ENOENT code, not just the permission one the report named.
    it.each(["EACCES", "EIO", "EPERM", "EISDIR"])(
      "fails closed on %s rather than leaving a store that flattens the file",
      (code) => {
        const dir = createTmpDir();
        const file = path.join(dir, "shipit-credentials.json");
        const store = new CredentialStore(dir);
        store.setGithubToken("ghp_secret");
        store.setMcpServer("linear", {
          name: "linear",
          type: "stdio",
          command: "npx",
          args: ["linear-mcp"],
          enabled: true,
        });
        const before = fs.readFileSync(file, "utf-8");

        withUnreadable(file, code, () => {
          // Both calls throw before anything is written, so neither disturbs the file.
          const attempt = () => new CredentialStore(dir);
          expect(attempt).toThrow(code);
          expect(attempt).toThrow(/shipit-credentials\.json/);
        });

        expect(fs.readFileSync(file, "utf-8")).toBe(before);
        const reloaded = new CredentialStore(dir);
        expect(reloaded.getGithubToken()).toBe("ghp_secret");
        expect(reloaded.getMcpServer("linear")?.name).toBe("linear");
      },
    );

    it("still treats a missing file as a first run", () => {
      const dir = createTmpDir();
      const file = path.join(dir, "shipit-credentials.json");
      expect(fs.existsSync(file)).toBe(false);

      const store = new CredentialStore(dir);
      expect(store.getGithubToken()).toBeNull();
      expect(store.listCredentialRoutes()).toEqual([]);

      store.setGithubToken("ghp_first_run");
      expect(new CredentialStore(dir).getGithubToken()).toBe("ghp_first_run");
    });
  });
});

describe("CredentialStore — non-turn model (docs/252 phase 7)", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-nonturn-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("round-trips a pin and clears it with null", () => {
    const store = new CredentialStore(dir);
    expect(store.getNonTurnModel()).toBeUndefined();

    store.setNonTurnModel({ serviceId: "anthropic", billingMode: "sub", modelId: "haiku" });
    expect(store.getNonTurnModel()).toEqual({
      serviceId: "anthropic",
      billingMode: "sub",
      modelId: "haiku",
    });

    store.setNonTurnModel(null);
    expect(store.getNonTurnModel()).toBeUndefined();
  });

  it("refuses a triple the catalogue does not carry", () => {
    const store = new CredentialStore(dir);
    expect(() =>
      store.setNonTurnModel({ serviceId: "anthropic", billingMode: "sub", modelId: "not-a-model" }),
    ).toThrow();
  });

  it("still reports a pin whose model has been retired", () => {
    const store = new CredentialStore(dir);
    store.setNonTurnModel({ serviceId: "openai", billingMode: "key", modelId: "gpt-6-luna" });
    const file = path.join(dir, "shipit-credentials.json");
    const data = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    data.nonTurnModel = { serviceId: "openai", billingMode: "key", modelId: "gpt-5.6" };
    fs.writeFileSync(file, JSON.stringify(data));

    expect(new CredentialStore(dir).getNonTurnModel()).toEqual({
      serviceId: "openai",
      billingMode: "key",
      modelId: "gpt-5.6",
    });
  });

  it("reads a pin naming nothing at all as unset", () => {
    const store = new CredentialStore(dir);
    store.setNonTurnModel({ serviceId: "openai", billingMode: "key", modelId: "gpt-6-luna" });
    const file = path.join(dir, "shipit-credentials.json");
    const data = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    data.nonTurnModel = { serviceId: "no-such-service", billingMode: "key", modelId: "nope" };
    fs.writeFileSync(file, JSON.stringify(data));

    expect(new CredentialStore(dir).getNonTurnModel()).toBeUndefined();
  });
});

describe("CredentialStore — the two reviewers (docs/261 phase 1)", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-reviewer-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const pin = {
    serviceId: "anthropic",
    billingMode: "sub" as const,
    modelId: "haiku",
    reasoningEffort: "high",
  };

  it("round-trips a pin per slot and clears it with null", () => {
    const store = new CredentialStore(dir);
    expect(store.getReviewerPin("first")).toBeUndefined();
    expect(store.getReviewerPin("second")).toBeUndefined();

    store.setReviewerPin("first", pin);
    expect(store.getReviewerPin("first")).toEqual(pin);
    expect(store.getReviewerPin("second")).toBeUndefined();

    store.setReviewerPin("first", null);
    expect(store.getReviewerPin("first")).toBeUndefined();
  });

  it("keeps the two slots independent, and reports both", () => {
    const store = new CredentialStore(dir);
    store.setReviewerPin("first", pin);
    store.setReviewerPin("second", { ...pin, modelId: "claude-opus-5", reasoningEffort: "max" });
    expect(store.getReviewerPins()).toEqual({
      first: pin,
      second: { ...pin, modelId: "claude-opus-5", reasoningEffort: "max" },
    });
  });

  it("survives a reload", () => {
    new CredentialStore(dir).setReviewerPin("second", pin);
    expect(new CredentialStore(dir).getReviewerPin("second")).toEqual(pin);
  });

  it("refuses a triple the catalogue does not carry", () => {
    const store = new CredentialStore(dir);
    expect(() => store.setReviewerPin("first", { ...pin, modelId: "not-a-model" })).toThrow();
  });

  it("refuses a pin with no reasoning level", () => {
    const store = new CredentialStore(dir);
    expect(() => store.setReviewerPin("first", { ...pin, reasoningEffort: "  " })).toThrow();
  });

  it("still reports a pin whose model has been retired", () => {
    const store = new CredentialStore(dir);
    store.setReviewerPin("first", {
      serviceId: "openai",
      billingMode: "key",
      modelId: "gpt-6-luna",
      reasoningEffort: "high",
    });
    const file = path.join(dir, "shipit-credentials.json");
    const data = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    data.reviewers = {
      first: {
        serviceId: "openai",
        billingMode: "key",
        modelId: "gpt-5.6",
        reasoningEffort: "high",
      },
    };
    fs.writeFileSync(file, JSON.stringify(data));

    expect(new CredentialStore(dir).getReviewerPin("first")?.modelId).toBe("gpt-5.6");
  });

  it("reads a pin naming nothing at all as unset", () => {
    const store = new CredentialStore(dir);
    store.setReviewerPin("first", pin);
    const file = path.join(dir, "shipit-credentials.json");
    const data = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    data.reviewers = {
      first: {
        serviceId: "no-such-service",
        billingMode: "key",
        modelId: "nope",
        reasoningEffort: "high",
      },
    };
    fs.writeFileSync(file, JSON.stringify(data));

    expect(new CredentialStore(dir).getReviewerPin("first")).toBeUndefined();
  });

  it("does not seed a slot from the sub-agent defaults it replaces", () => {
    const file = path.join(dir, "shipit-credentials.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        agentSubAgentDefaults: {
          codex: { model: "gpt-6-luna", serviceId: "openai", billingMode: "sub", reasoningEffort: "high" },
        },
      }),
    );
    expect(new CredentialStore(dir).getReviewerPins()).toEqual({});
  });
});

describe("CredentialStore — agent roles (docs/264 phase 1)", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-roles-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const pinned = {
    kind: "pinned" as const,
    harnessId: "claude" as const,
    serviceId: "anthropic",
    billingMode: "key" as const,
    modelId: "claude-opus-5",
    reasoningEffort: "high",
  };

  it("yields the reviewer on a completely empty store, with automatic params", () => {
    const store = new CredentialStore(dir);
    expect(store.getRoles()).toEqual([{ name: "reviewer", params: { kind: "auto" } }]);
    const file = path.join(dir, "shipit-credentials.json");
    const onDisk = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    expect(onDisk.roles).toBeUndefined();
  });

  it("carries the reviewer's editable metadata without ever storing its params", () => {
    const store = new CredentialStore(dir);
    store.setRole("reviewer", {
      name: "reviewer",
      description: "The second opinion",
      prompt: "Review the diff for correctness only.",
      params: { kind: "auto" },
    });
    expect(store.getRole("reviewer")).toEqual({
      name: "reviewer",
      description: "The second opinion",
      prompt: "Review the diff for correctness only.",
      params: { kind: "auto" },
    });
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "shipit-credentials.json"), "utf8"));
    expect(onDisk.roles.reviewer).toEqual({
      description: "The second opinion",
      prompt: "Review the diff for correctness only.",
    });
    expect(new CredentialStore(dir).getRole("reviewer")?.description).toBe("The second opinion");
  });

  it("refuses to delete the reviewer or to pin its params (req 2)", () => {
    const store = new CredentialStore(dir);
    expect(() => store.setRole("reviewer", null)).toThrow(/cannot be deleted/);
    expect(() => store.setRole("reviewer", { name: "reviewer", params: pinned })).toThrow(
      /resolved by ShipIt and cannot be pinned/,
    );
  });

  it("rejects automatic params for every name but the reserved one", () => {
    const store = new CredentialStore(dir);
    expect(() =>
      store.setRole("deep-dive", { name: "deep-dive", params: { kind: "auto" } }),
    ).toThrow(/Only the "reviewer" role may have automatic params/);
  });

  it("round-trips a pinned role and deletes it with null", () => {
    const store = new CredentialStore(dir);
    store.setRole("deep-dive", { name: "deep-dive", description: "Thorough", params: pinned });
    expect(store.getRole("deep-dive")).toEqual({
      name: "deep-dive",
      description: "Thorough",
      params: pinned,
    });
    expect(new CredentialStore(dir).getRole("deep-dive")?.params).toEqual(pinned);

    store.setRole("deep-dive", null);
    expect(store.getRole("deep-dive")).toBeUndefined();
    expect(store.getRoles().map((r) => r.name)).toEqual(["reviewer"]);
  });

  it("sorts by name at read time, with no stored rank", () => {
    const store = new CredentialStore(dir);
    store.setRole("zebra", { name: "zebra", params: pinned });
    store.setRole("alpha", { name: "alpha", params: pinned });
    expect(store.getRoles().map((r) => r.name)).toEqual(["alpha", "reviewer", "zebra"]);
  });

  it("keeps uniqueness by name — a second write to one name replaces it", () => {
    const store = new CredentialStore(dir);
    store.setRole("deep-dive", { name: "deep-dive", description: "first", params: pinned });
    store.setRole("deep-dive", { name: "deep-dive", description: "second", params: pinned });
    expect(store.getRoles().filter((r) => r.name === "deep-dive")).toHaveLength(1);
    expect(store.getRole("deep-dive")?.description).toBe("second");
  });

  it("accepts any name the user types — spaces, case, punctuation, non-Latin", () => {
    const store = new CredentialStore(dir);
    for (const name of ["deep dive", "Deep-Dive", "код-ревью", "reviewer #2", "🔍 scan"]) {
      store.setRole(name, { name, params: pinned });
      expect(store.getRole(name)?.params).toEqual(pinned);
    }
  });

  it("treats a differently-cased `Reviewer` as an ordinary role", () => {
    const store = new CredentialStore(dir);
    store.setRole("Reviewer", { name: "Reviewer", params: pinned });
    expect(store.getRole("Reviewer")?.params).toEqual(pinned);
    expect(store.getRole("reviewer")?.params).toEqual({ kind: "auto" });
    expect(() => store.setRole("reviewer", null)).toThrow();
  });

  it("stores the name verbatim, so surrounding whitespace is part of it", () => {
    const store = new CredentialStore(dir);
    store.setRole(" deep dive ", { name: " deep dive ", params: pinned });
    expect(store.getRole(" deep dive ")?.params).toEqual(pinned);
    expect(store.getRole("deep dive")).toBeUndefined();
    store.setRole(" reviewer ", { name: " reviewer ", params: pinned });
    expect(store.getRole(" reviewer ")?.params).toEqual(pinned);
    expect(store.getRole("reviewer")?.params).toEqual({ kind: "auto" });
    store.setRole(" reviewer ", null);
    expect(store.getRole(" reviewer ")).toBeUndefined();
  });

  it("refuses a name that is blank once whitespace is discounted", () => {
    const store = new CredentialStore(dir);
    expect(() => store.setRole("   ", { name: "   ", params: pinned })).toThrow(/cannot be blank/);
  });

  it("refuses only a pathological length, not a length a human would type", () => {
    const store = new CredentialStore(dir);
    const long = "x".repeat(500);
    store.setRole(long, { name: long, params: pinned });
    expect(store.getRole(long)?.params).toEqual(pinned);

    const absurd = "x".repeat(10_001);
    expect(() => store.setRole(absurd, { name: absurd, params: pinned })).toThrow(
      /longer than 10000/,
    );
  });

  it("bounds the stored description and standing instructions", () => {
    const store = new CredentialStore(dir);
    expect(() =>
      store.setRole("a", { name: "a", description: "x".repeat(501), params: pinned }),
    ).toThrow(/description cannot be longer/);
    expect(() =>
      store.setRole("a", { name: "a", prompt: "x".repeat(20_001), params: pinned }),
    ).toThrow(/standing instructions cannot be longer/);
  });

  it("ignores a stored entry that carries no params — it is metadata, not a role", () => {
    fs.writeFileSync(
      path.join(dir, "shipit-credentials.json"),
      JSON.stringify({ roles: { orphan: { description: "left behind" } } }),
    );
    const store = new CredentialStore(dir);
    expect(store.getRole("orphan")).toBeUndefined();
    expect(store.getRoles().map((r) => r.name)).toEqual(["reviewer"]);
  });
});

/**
 * The on-disk field names an existing install already has. Written out by hand
 * rather than read from the catalogue: a test that asks the declarations where a
 * value lives cannot notice two declarations swapping their fields, which would
 * read every existing install's saved settings back under the wrong name.
 *
 * One field is written at a time, so a swap shows up as the WRONG getter moving
 * off its default. `nonTurnModel` is left out: its value has to name a live
 * catalogue entry, which would pin a model id here.
 */
describe("declared settings keep the field names shipped installs wrote", () => {
  let dir: string;

  const LEGACY: { field: string; stored: unknown; fallback: unknown; read: (s: CredentialStore) => unknown }[] = [
    { field: "memoryBudgetMb", stored: 8192, fallback: null, read: (s) => s.getMemoryBudgetMb() },
    { field: "agentSystemInstructionsEnabled", stored: false, fallback: true, read: (s) => s.getAgentSystemInstructionsEnabled() },
    { field: "autoCreatePr", stored: true, fallback: false, read: (s) => s.getAutoCreatePr() },
    { field: "liveSteering", stored: false, fallback: true, read: (s) => s.getLiveSteering() },
    { field: "autoResolveConflicts", stored: true, fallback: false, read: (s) => s.getAutoResolveConflicts() },
    { field: "autoFixCi", stored: true, fallback: false, read: (s) => s.getAutoFixCi() },
    { field: "autoResetMergedBranch", stored: false, fallback: true, read: (s) => s.getAutoResetMergedBranch() },
    { field: "enableSubAgents", stored: false, fallback: true, read: (s) => s.getEnableSubAgents() },
    { field: "voiceDeliveryMode", stored: "external", fallback: "native", read: (s) => s.getVoiceDeliveryMode() },
  ];

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(LEGACY)("reads $field, and only $field, from the key shipped installs wrote", (target) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-cred-legacy-"));
    fs.writeFileSync(
      path.join(dir, "shipit-credentials.json"),
      JSON.stringify({ [target.field]: target.stored }),
    );
    const store = new CredentialStore(dir);

    for (const row of LEGACY) {
      expect(row.read(store)).toBe(row.field === target.field ? target.stored : row.fallback);
    }
  });
});

describe("CredentialStore — update notice (docs/304)", () => {
  let dir: string;

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  function store(): CredentialStore {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-cred-update-"));
    return new CredentialStore(dir);
  }

  it("persists the record for the build that wrote it", () => {
    const s = store();
    s.setUpdateNotice({
      anchor: "abc123",
      lastCheckedAt: "2026-09-14T09:00:00.000Z",
      dismissed: true,
      result: { available: true, latestVersion: "v1.5.0" },
    });

    expect(new CredentialStore(dir).getUpdateNotice("abc123")).toEqual({
      anchor: "abc123",
      lastCheckedAt: "2026-09-14T09:00:00.000Z",
      dismissed: true,
      result: { available: true, latestVersion: "v1.5.0" },
    });
  });

  it("discards a record left by a different build, dismissal and all", () => {
    const s = store();
    s.setUpdateNotice({
      anchor: "abc123",
      dismissed: true,
      result: { available: true, latestVersion: "v1.5.0" },
    });

    expect(s.getUpdateNotice("def456")).toBeNull();
    // Dropped from disk too, so the next build does not re-read it.
    expect(new CredentialStore(dir).getUpdateNotice("abc123")).toBeNull();
  });

  it("has nothing to report before the first check", () => {
    expect(store().getUpdateNotice("abc123")).toBeNull();
  });
});

/**
 * docs/305 — the store is the only place the private half of an SSH host key
 * exists. Every read but one projects it away, so a new call site cannot leak it
 * by forgetting to redact.
 */
describe("CredentialStore SSH hosts", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-cred-store-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const generated = () => generateSshHostKey("shipit-prod");

  it("returns no private key from any listing or lookup", () => {
    const store = new CredentialStore(dir);
    const key = generated();
    const created = store.createSshHost(
      { label: "prod", address: "prod.example.com", user: "deploy" },
      key,
    );
    const secretBody = key.privateKeyPem.replace(/-----[A-Z ]+-----|\s/g, "");
    const reads = [created, store.listSshHosts()[0], store.getSshHost(created.id)!];
    for (const read of reads) {
      expect(JSON.stringify(read)).not.toContain(secretBody);
      expect(JSON.stringify(read)).not.toContain("PRIVATE KEY");
      expect(read).not.toHaveProperty("privateKeyPem");
    }
    expect(store.getSshHostSigningKey(created.id)?.privateKeyPem).toBe(key.privateKeyPem);
  });

  it("defaults the port to 22 and survives a reload", () => {
    const store = new CredentialStore(dir);
    const created = store.createSshHost({ label: "prod", address: "10.0.0.5", user: "root" }, generated());
    expect(created.port).toBe(22);
    expect(new CredentialStore(dir).getSshHost(created.id)).toEqual(created);
  });

  // Trust on first use: the signer decides a mismatch, so a store that silently
  // re-pinned would make that decision unreachable.
  it("records a host key once and refuses to overwrite it", () => {
    const store = new CredentialStore(dir);
    const id = store.createSshHost({ label: "prod", address: "prod.example.com", user: "deploy" }, generated()).id;
    store.recordSshHostKey(id, "AAAA-first", { fingerprint: "SHA256:first", keyType: "ssh-ed25519" });
    store.recordSshHostKey(id, "AAAA-second", { fingerprint: "SHA256:second", keyType: "ssh-ed25519" });
    expect(store.getSshHostKeyBlob(id)).toBe("AAAA-first");
    expect(store.getSshHost(id)?.hostKeyFingerprint).toBe("SHA256:first");
  });

  it("forgets a recorded key on request, so the next connection records afresh", () => {
    const store = new CredentialStore(dir);
    const id = store.createSshHost({ label: "prod", address: "prod.example.com", user: "deploy" }, generated()).id;
    store.recordSshHostKey(id, "AAAA-first", { fingerprint: "SHA256:first", keyType: "ssh-ed25519" });
    expect(store.forgetSshHostKey(id)?.hostKeyFingerprint).toBeUndefined();
    expect(store.getSshHostKeyBlob(id)).toBeUndefined();
    store.recordSshHostKey(id, "AAAA-second", { fingerprint: "SHA256:second", keyType: "ssh-ed25519" });
    expect(store.getSshHostKeyBlob(id)).toBe("AAAA-second");
  });

  // A recorded key pins ONE server. Repointing the destination at another
  // address would otherwise carry the old server's key onto the new one.
  it("drops the recorded key when the address or port changes, but not on a rename", () => {
    const store = new CredentialStore(dir);
    const id = store.createSshHost({ label: "prod", address: "prod.example.com", user: "deploy" }, generated()).id;
    store.recordSshHostKey(id, "AAAA-first", { fingerprint: "SHA256:first", keyType: "ssh-ed25519" });

    expect(store.updateSshHost(id, { label: "production" })?.hostKeyFingerprint).toBe("SHA256:first");
    expect(store.updateSshHost(id, { address: "other.example.com" })?.hostKeyFingerprint).toBeUndefined();
  });

  it("deletes a destination and its key together", () => {
    const store = new CredentialStore(dir);
    const id = store.createSshHost({ label: "prod", address: "prod.example.com", user: "deploy" }, generated()).id;
    expect(store.deleteSshHost(id)).toBe(true);
    expect(store.deleteSshHost(id)).toBe(false);
    expect(store.getSshHostSigningKey(id)).toBeUndefined();
    expect(new CredentialStore(dir).listSshHosts()).toEqual([]);
  });
});
