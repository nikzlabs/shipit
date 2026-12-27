import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../index.js";

import type { FastifyInstance } from "fastify";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import { GitHubAuthManager } from "../github-auth.js";
import { CredentialStore } from "../credential-store.js";
import { DatabaseManager } from "../../shared/database.js";
import { EgressAllowlistStore, EGRESS_GLOBAL_SCOPE } from "../egress-allowlist-store.js";
import { RepoStore } from "../repo-store.js";
import { initGlobalGitConfig } from "../git-config.js";
import {
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  createTestDatabaseManager,
  recordSse,
  waitFor,
} from "./test-helpers.js";

/**
 * docs/299-agent-settings-access, plan.md → Apply goes through a shared layer. The layer raises
 * `settings_changed`; a write no viewer hears about is the defect, so most tests here assert that
 * event and not only the response.
 */

describe("the shared settings apply layer", () => {
  let app: FastifyInstance;
  let dbManager: DatabaseManager;
  let credentialStore: CredentialStore;
  let egressAllowlistStore: EgressAllowlistStore;
  let repoStore: RepoStore;
  let tmpDir: string;
  let sse: Awaited<ReturnType<typeof recordSse>>;
  let port: number;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-apply-layer-"));
    initGlobalGitConfig(tmpDir);
    dbManager = createTestDatabaseManager();
    credentialStore = new CredentialStore(tmpDir);
    repoStore = new RepoStore(dbManager);
    app = await buildApp({
      createGitManager: (dir: string) => new GitManager(dir),
      databaseManager: dbManager,
      sessionManager: new SessionManager(dbManager),
      repoStore,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: new StubGitHubAuthManager() as unknown as GitHubAuthManager,
      agentFactory: () => new FakeClaudeProcess() as never,
      credentialStore,
      credentialsDir: tmpDir,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    // The same rows the orchestrator's own store reads, for asserting the write.
    egressAllowlistStore = new EgressAllowlistStore(dbManager);
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);
    sse = await recordSse(port);
  });

  afterEach(async () => {
    sse.close();
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Ignore cleanup errors
    }
  });

  /** Waits for a `settings_changed` event that names the setting key. */
  const waitForChangedKey = (key: string) => waitFor(
    () => sse.events.some((e) =>
      e.event === "settings_changed" && (e.data as { keys?: string[] }).keys?.includes(key)),
    `settings_changed for ${key}`,
  );

  it("raises a settings broadcast for a saved global setting, which the route never did", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { enableSubAgents: false },
    });

    expect(res.statusCode).toBe(200);
    expect(credentialStore.getDeclaredSetting("advanced.enableSubAgents")).toBe(false);
    await waitForChangedKey("enableSubAgents");
  });

  it("raises it for a git identity too", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/settings/git-identity",
      payload: { name: "Ada", email: "ada@example.com" },
    });

    expect(res.statusCode).toBe(200);
    await waitForChangedKey("git.identity");
  });

  it("does the egress route's WHOLE act for a built-in default: unsuppress, not a duplicate row", async () => {
    // `addHost` alone would add a duplicate row and leave the default suppressed.
    egressAllowlistStore.suppressDefault("openrouter.ai");
    expect(egressAllowlistStore.listSuppressedDefaults()).toContain("openrouter.ai");

    const res = await app.inject({
      method: "POST",
      url: "/api/egress/hosts",
      payload: { host: "openrouter.ai" },
    });

    expect(res.statusCode).toBe(200);
    expect(egressAllowlistStore.listSuppressedDefaults()).not.toContain("openrouter.ai");
    expect(egressAllowlistStore.listHosts(EGRESS_GLOBAL_SCOPE)).not.toContain("openrouter.ai");
    await waitForChangedKey("network.egress.hosts");
  });

  it("raises it for the global containment toggle", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/egress/settings",
      payload: { globalEnabled: false },
    });

    expect(res.statusCode).toBe(200);
    expect(egressAllowlistStore.getGlobalEnabled()).toBe(false);
    await waitForChangedKey("network.egressContained");
  });

  it("raises it for an MCP server write", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/mcp-servers",
      payload: { config: { name: "notion", type: "http", url: "https://mcp.example.com/v1", enabled: true } },
    });

    expect(res.statusCode).toBe(200);
    expect(credentialStore.getMcpServer("notion")).toBeDefined();
    await waitForChangedKey("mcp.servers");
  });

  it("raises it for a repository setting, and still broadcasts the repository list", async () => {
    repoStore.add("https://github.com/acme/widgets.git");

    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent("https://github.com/acme/widgets.git")}`,
      payload: { allowAgentMerge: true },
    });

    expect(res.statusCode).toBe(200);
    expect(repoStore.get("https://github.com/acme/widgets.git")?.allowAgentMerge).toBe(true);
    await waitForChangedKey("project.allowAgentMerge");
    await waitFor(() => sse.events.some((e) => e.event === "repo_list"), "repo_list");
  });

  it("raises it for the Docker socket grant", async () => {
    repoStore.add("https://github.com/acme/widgets.git");

    const res = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent("https://github.com/acme/widgets.git")}`,
      payload: { allowDockerSocket: true },
    });

    expect(res.statusCode).toBe(200);
    expect(repoStore.get("https://github.com/acme/widgets.git")?.allowDockerSocket).toBe(true);
    await waitForChangedKey("project.allowDockerSocket");
  });

  it("answers 500 rather than 200 when a write did not land", async () => {
    // The layer reports a store failure as an outcome, so the route must map it to 500.
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error("EROFS: read-only file system");
    });

    const res = await app.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { enableSubAgents: false },
    });
    vi.restoreAllMocks();

    expect(res.statusCode).toBe(500);
    expect((res.json() as { outcome: { status: string } }).outcome.status).toBe("failed");
    // Rolled back, so the value the client re-reads is the one a restart gives.
    expect(credentialStore.getDeclaredSetting("advanced.enableSubAgents")).toBe(true);
  });

  it("does not lose a role when a rename's create is rolled back", async () => {
    await app.inject({
      method: "POST",
      url: "/api/credential-routes",
      payload: { serviceId: "deepseek", billingMode: "key", secret: "sk-test", label: "test" },
    });
    const pinned = {
      kind: "pinned", harnessId: "claude", serviceId: "deepseek",
      billingMode: "key", modelId: "deepseek-flash",
    };
    await app.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { roles: { writer: { description: "drafts", params: pinned } } },
    });
    expect(credentialStore.getRole("writer")).toBeDefined();

    // The create is rolled back and the delete of the old name would otherwise
    // still run — leaving neither copy of the role.
    vi.spyOn(console, "error").mockImplementation(() => {});
    let writes = 0;
    const realRename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation(((...args: unknown[]) => {
      writes += 1;
      if (writes === 1) throw new Error("EROFS: read-only file system");
      return (realRename as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.renameSync);

    const res = await app.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { roles: { author: { previousName: "writer", description: "drafts", params: pinned } } },
    });
    vi.restoreAllMocks();

    expect(res.statusCode).toBe(500);
    expect(credentialStore.getRole("writer")).toBeDefined();
  });

  it("still answers 4xx for a refused write rather than reporting a failed one", async () => {
    // Validation changed nothing on purpose, so it is not an outcome: turning it
    // into one would answer 500 for a request the caller can fix.
    const unknownRepo = await app.inject({
      method: "PATCH",
      url: `/api/repos/${encodeURIComponent("https://github.com/never/added.git")}`,
      payload: { hidden: true },
    });
    expect(unknownRepo.statusCode).toBe(404);

    const badChannel = await app.inject({
      method: "POST",
      url: "/api/updates/channel",
      payload: { channel: "nightly" },
    });
    expect(badChannel.statusCode).toBe(400);
  });
});
