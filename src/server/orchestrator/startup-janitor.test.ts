import { describe, it, expect, afterEach, vi } from "vitest";
import type Docker from "dockerode";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import Database from "better-sqlite3";
import { DatabaseManager } from "../shared/database.js";
import { SessionManager } from "./sessions.js";
import { RepoStore } from "./repo-store.js";
import { runDiskJanitor } from "./startup-janitor.js";
import { GitManager } from "../shared/git.js";
import { repoUrlToHash } from "./git-utils.js";
import type { GitRemoteCredential } from "./repo-git.js";
import { EGRESS_RESOLVER_LABEL } from "./egress-dns-install.js";
import { EGRESS_PROXY_LABEL } from "./egress-proxy-install.js";
import { CLEANUP_CONTAINER_SESSION_ID } from "./cleanup-container.js";
import { COMPOSE_HELPER_LABEL } from "./compose-helper.js";
import { serializeStackOp } from "./stack-op-queue.js";
import { fakeNetworkDocker } from "./session-network-test-helpers.js";

/** Applies the `--filter label=key[=value]` pairs of a `docker … ls` argv the way the CLI would. */
function matchesLabelFilterArgs(labels: Record<string, string>, args: string[]): boolean {
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] !== "--filter" || !args[i + 1].startsWith("label=")) continue;
    const eq = args[i + 1].indexOf("=", "label=".length);
    const key = args[i + 1].slice("label=".length, eq < 0 ? undefined : eq);
    const value = eq < 0 ? undefined : args[i + 1].slice(eq + 1);
    if (value === undefined ? !(key in labels) : labels[key] !== value) return false;
  }
  return true;
}

describe("runDiskJanitor", () => {
  let tmpDir: string;
  let dbPath: string;
  let underlyingDb: Database.Database | null = null;
  let dbManager: DatabaseManager | null = null;

  function setup() {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "disk-janitor-"));
    dbPath = path.join(tmpDir, "test.db");
    dbManager = new DatabaseManager(dbPath);
    underlyingDb = dbManager.db;
  }

  afterEach(() => {
    dbManager?.close();
    underlyingDb = null;
    dbManager = null;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("does not call builder/image prune (deploy.sh owns those)", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const calls: string[][] = [];
    const runDocker = (args: string[]): Promise<string> => {
      calls.push(args);
      return Promise.resolve("");
    };

    await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker,
    });

    const subcommands = calls.map((args) => `${args[0]} ${args[1]}`);
    expect(subcommands).not.toContain("builder prune");
    expect(subcommands).not.toContain("image prune");
  });

  it("sweeps orphan session volumes whose session is no longer tracked", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const liveSessionId = "abc123def456-aaaa-bbbb-cccc-dddddddddddd";
    const liveSessionPrefix = liveSessionId.slice(0, 12);
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, archived) VALUES (?, ?, ?, ?, ?, 0)",
    ).run(liveSessionId, "Live", "2026-05-12", "2026-05-12", "https://github.com/example/repo.git");

    const lsRequests: string[][] = [];
    const rmRequests: string[] = [];
    const dockerListing = [
      `shipit-${liveSessionPrefix}_node_modules`,
      "shipit-fed987654321_dist",
      "shipit-aaaa11112222_build",
      "shipit-deadbeef0000_cache",
      "shipit-foo-bar",
      "shipit_workspace",
    ].join("\n");

    const runDocker = (args: string[]): Promise<string> => {
      if (args[0] === "volume" && args[1] === "ls") {
        lsRequests.push(args);
        return Promise.resolve(dockerListing);
      }
      if (args[0] === "volume" && args[1] === "rm") {
        rmRequests.push(args[2]);
        return Promise.resolve("");
      }
      return Promise.resolve("");
    };

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker,
    });

    expect(lsRequests).toHaveLength(1);
    expect(lsRequests[0]).toContain("--filter");
    expect(lsRequests[0]).toContain("dangling=true");
    expect(lsRequests[0]).toContain("name=shipit-");

    expect(rmRequests.sort()).toEqual([
      "shipit-aaaa11112222_build",
      "shipit-deadbeef0000_cache",
      "shipit-fed987654321_dist",
    ]);
    expect(result.orphanVolumesRemoved).toBe(3);
    expect(rmRequests).not.toContain(`shipit-${liveSessionPrefix}_node_modules`);
  });

  it("preserves volumes for idle-evicted (still-tracked) sessions", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const sessionId = "550e8400-e29b-41d4-a716-446655440000";
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, archived) VALUES (?, ?, ?, ?, ?, 0)",
    ).run(sessionId, "Idle-Evicted", "2026-05-12", "2026-05-12", "https://github.com/example/repo.git");

    const rmRequests: string[] = [];
    const dockerListing = `shipit-${sessionId.slice(0, 12)}_node_modules`;

    const runDocker = (args: string[]): Promise<string> => {
      if (args[0] === "volume" && args[1] === "ls") return Promise.resolve(dockerListing);
      if (args[0] === "volume" && args[1] === "rm") {
        rmRequests.push(args[2]);
        return Promise.resolve("");
      }
      return Promise.resolve("");
    };

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker,
    });

    expect(rmRequests).toEqual([]);
    expect(result.orphanVolumesRemoved).toBe(0);
  });

  // planning#584: another instance's stopped database is a dangling volume this store never heard of.
  it("volume sweep takes only this stack's orphans and leaves the other instance's", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const volumes: { name: string; labels: Record<string, string> }[] = [
      { name: "shipit-aaaa11112222_pgdata", labels: { "shipit-stack": "shipit-a" } },
      { name: "shipit-bbbb33334444_pgdata", labels: { "shipit-stack": "shipit-b" } },
      { name: "shipit-cccc55556666_pgdata", labels: {} },
    ];
    const rmRequests: string[] = [];
    const runDocker = (args: string[]): Promise<string> => {
      if (args[0] === "volume" && args[1] === "ls") {
        return Promise.resolve(
          volumes.filter((v) => matchesLabelFilterArgs(v.labels, args)).map((v) => v.name).join("\n"),
        );
      }
      if (args[0] === "volume" && args[1] === "rm") rmRequests.push(args[2]);
      return Promise.resolve("");
    };

    const result = await runDiskJanitor({
      sessionManager, repoStore, stateDir: tmpDir, runDocker, stackName: "shipit-a",
    });

    expect(rmRequests).toEqual(["shipit-aaaa11112222_pgdata"]);
    expect(result.orphanVolumesRemoved).toBe(1);
  });

  it("orphan volume sweep ignores rm failures (volume reattached / already gone)", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const runDocker = (args: string[]): Promise<string> => {
      if (args[0] === "volume" && args[1] === "ls") {
        return Promise.resolve("shipit-abc123def456_node_modules");
      }
      if (args[0] === "volume" && args[1] === "rm") {
        return Promise.reject(new Error("volume is in use"));
      }
      return Promise.resolve("");
    };

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker,
    });

    expect(result.orphanVolumesRemoved).toBe(0);
  });

  it("paces between destructive removals when paceMs is set (still removes all)", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const paceMs = 25;
    const rmAt: number[] = [];
    const runDocker = (args: string[]): Promise<string> => {
      if (args[0] === "volume" && args[1] === "ls") {
        return Promise.resolve(
          ["shipit-aaaa11112222_a", "shipit-bbbb33334444_b", "shipit-cccc55556666_c"].join("\n"),
        );
      }
      if (args[0] === "volume" && args[1] === "rm") {
        rmAt.push(Date.now());
      }
      return Promise.resolve("");
    };

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker,
      paceMs,
    });

    expect(result.orphanVolumesRemoved).toBe(3);
    expect(rmAt).toHaveLength(3);
    for (let i = 1; i < rmAt.length; i += 1) {
      expect(rmAt[i] - rmAt[i - 1]).toBeGreaterThanOrEqual(paceMs - 5);
    }
  });

  it("sweeps orphan session networks whose session is no longer tracked", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const liveSessionId = "abc123def456-aaaa-bbbb-cccc-dddddddddddd";
    const liveSessionPrefix = liveSessionId.slice(0, 12);
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, archived) VALUES (?, ?, ?, ?, ?, 0)",
    ).run(liveSessionId, "Live", "2026-05-12", "2026-05-12", "https://github.com/example/repo.git");

    const lsRequests: string[][] = [];
    const rmRequests: string[] = [];
    const dockerListing = [
      `shipit-session-${liveSessionPrefix}`,
      `shipit-session-${liveSessionId}`,
      "shipit-session-fed987654321",
      "shipit-session-deadbeef0000-1111-2222-3333-444444444444",
      "shipit-session-foo",
      "bridge",
    ].join("\n");

    const runDocker = (args: string[]): Promise<string> => {
      if (args[0] === "network" && args[1] === "ls") {
        lsRequests.push(args);
        return Promise.resolve(dockerListing);
      }
      if (args[0] === "network" && args[1] === "rm") {
        rmRequests.push(args[2]);
        return Promise.resolve("");
      }
      return Promise.resolve("");
    };

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker,
    });

    expect(lsRequests).toHaveLength(1);
    expect(lsRequests[0]).toContain("--filter");
    expect(lsRequests[0]).toContain("dangling=true");
    expect(lsRequests[0]).toContain("name=shipit-");

    expect(rmRequests.sort()).toEqual([
      "shipit-session-deadbeef0000-1111-2222-3333-444444444444",
      "shipit-session-fed987654321",
    ]);
    expect(result.orphanNetworksRemoved).toBe(2);
  });

  it("spares a network whose session is created after the listing (docs/113)", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const racingSessionId = "aaaabbbbcccc-dddd-eeee-ffff-000000000000";
    const rmRequests: string[] = [];
    const runDocker = (args: string[]): Promise<string> => {
      if (args[0] === "network" && args[1] === "ls") {
        // Removing the first network creates the session that owns the second.
        return Promise.resolve([
          "shipit-session-fed987654321",
          `shipit-session-${racingSessionId.slice(0, 12)}`,
        ].join("\n"));
      }
      if (args[0] === "network" && args[1] === "rm") {
        rmRequests.push(args[2]);
        underlyingDb!.prepare(
          "INSERT OR IGNORE INTO sessions (id, title, created_at, last_used_at, remote_url, archived) VALUES (?, ?, ?, ?, ?, 0)",
        ).run(racingSessionId, "Racing", "2026-08-10", "2026-08-10", "https://github.com/example/repo.git");
      }
      return Promise.resolve("");
    };

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker,
    });

    expect(rmRequests).toEqual(["shipit-session-fed987654321"]);
    expect(result.orphanNetworksRemoved).toBe(1);
  });

  it("preserves networks for idle-evicted (still-tracked) sessions", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const sessionId = "550e8400-e29b-41d4-a716-446655440000";
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, archived) VALUES (?, ?, ?, ?, ?, 0)",
    ).run(sessionId, "Idle-Evicted", "2026-05-12", "2026-05-12", "https://github.com/example/repo.git");

    const rmRequests: string[] = [];
    const dockerListing = [
      `shipit-session-${sessionId.slice(0, 12)}`,
      `shipit-session-${sessionId}`,
    ].join("\n");

    const runDocker = (args: string[]): Promise<string> => {
      if (args[0] === "network" && args[1] === "ls") return Promise.resolve(dockerListing);
      if (args[0] === "network" && args[1] === "rm") {
        rmRequests.push(args[2]);
        return Promise.resolve("");
      }
      return Promise.resolve("");
    };

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker,
    });

    expect(rmRequests).toEqual([]);
    expect(result.orphanNetworksRemoved).toBe(0);
  });

  it("network sweep takes only this stack's orphans and leaves the other instance's", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const networks: { name: string; labels: Record<string, string> }[] = [
      { name: "shipit-session-aaaa11112222", labels: { "shipit-stack": "shipit-a" } },
      { name: "shipit-session-bbbb33334444", labels: { "shipit-stack": "shipit-b" } },
      { name: "shipit-egress-cccc55556666", labels: {} },
    ];
    const rmRequests: string[] = [];
    const runDocker = (args: string[]): Promise<string> => {
      if (args[0] === "network" && args[1] === "ls") {
        return Promise.resolve(
          networks.filter((n) => matchesLabelFilterArgs(n.labels, args)).map((n) => n.name).join("\n"),
        );
      }
      if (args[0] === "network" && args[1] === "rm") rmRequests.push(args[2]);
      return Promise.resolve("");
    };

    const result = await runDiskJanitor({
      sessionManager, repoStore, stateDir: tmpDir, runDocker, stackName: "shipit-a",
    });

    expect(rmRequests).toEqual(["shipit-session-aaaa11112222"]);
    expect(result.orphanNetworksRemoved).toBe(1);
  });

  describe("the Compose network of a stored session", () => {
    const SID = "abc123def456-aaaa-bbbb-cccc-dddddddddddd";
    const COMPOSE_NETWORK = `shipit-session-${SID}`;
    const DOCKER_ACCESS_NETWORK = `shipit-session-${SID.slice(0, 12)}`;
    const EGRESS_NETWORK = `shipit-egress-${SID}`;
    const ALL = [COMPOSE_NETWORK, DOCKER_ACCESS_NETWORK, EGRESS_NETWORK];

    function storedSession(): { sessionManager: SessionManager; repoStore: RepoStore } {
      setup();
      underlyingDb!.prepare(
        "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, archived) VALUES (?, ?, ?, ?, ?, 0)",
      ).run(SID, "Stopped", "2026-10-08", "2026-10-08", "https://github.com/example/repo.git");
      return { sessionManager: new SessionManager(dbManager!), repoStore: new RepoStore(dbManager!) };
    }

    // Three dangling networks: none has an endpoint.
    function danglingNetworks() {
      const net = fakeNetworkDocker();
      for (const name of ALL) net.seed(name);
      const cliRemovals: string[] = [];
      const runDocker = (args: string[]): Promise<string> => {
        if (args[0] === "network" && args[1] === "ls") return Promise.resolve(ALL.join("\n"));
        if (args[0] === "network" && args[1] === "rm") cliRemovals.push(args[2]);
        return Promise.resolve("");
      };
      return { net, runDocker, cliRemovals, docker: net.docker as unknown as Docker };
    }

    it("is removed when the session holds no container and no stack", async () => {
      const { sessionManager, repoStore } = storedSession();
      const { net, runDocker, cliRemovals, docker } = danglingNetworks();

      const result = await runDiskJanitor({
        sessionManager, repoStore, stateDir: tmpDir, runDocker, docker, isSessionLive: () => false,
      });

      // The other two are created before the session's container record exists.
      expect(ALL.filter((name) => !net.has(name))).toEqual([COMPOSE_NETWORK]);
      expect(cliRemovals).toEqual([]);
      expect(result.orphanNetworksRemoved).toBe(1);
    });

    it("is kept while the session is live", async () => {
      const { sessionManager, repoStore } = storedSession();
      const { net, runDocker, docker } = danglingNetworks();

      await runDiskJanitor({
        sessionManager, repoStore, stateDir: tmpDir, runDocker, docker, isSessionLive: (id) => id === SID,
      });

      expect(net.has(COMPOSE_NETWORK)).toBe(true);
    });

    // `dangling` means no endpoint. A container that does not run has none, and still names the network.
    it("is kept while a stopped container still names it", async () => {
      const { sessionManager, repoStore } = storedSession();
      const { net, runDocker, docker } = danglingNetworks();
      net.seed(COMPOSE_NETWORK, ["web-1"]);
      net.stopContainer("web-1");

      const result = await runDiskJanitor({
        sessionManager, repoStore, stateDir: tmpDir, runDocker, docker, isSessionLive: () => false,
      });

      expect(net.has(COMPOSE_NETWORK)).toBe(true);
      expect(result.orphanNetworksRemoved).toBe(0);
    });

    it("is kept when the session becomes live between the listing and the removal", async () => {
      const { sessionManager, repoStore } = storedSession();
      const { net, runDocker, docker } = danglingNetworks();
      let asked = 0;

      await runDiskJanitor({
        sessionManager, repoStore, stateDir: tmpDir, runDocker, docker,
        // Not live at the listing; a stack start registered its manager before the removal.
        isSessionLive: () => asked++ > 0,
      });

      expect(net.has(COMPOSE_NETWORK)).toBe(true);
    });

    // Registering a manager cannot call back a removal that Docker already has.
    it("is removed in the session's stack queue, so a start that is already running there decides first", async () => {
      const { sessionManager, repoStore } = storedSession();
      const { net, runDocker, docker } = danglingNetworks();
      let finishStart: (() => void) | undefined;
      let startDone = false;
      const starting = serializeStackOp(SID, async () => {
        await new Promise<void>((resolve) => { finishStart = resolve; });
        startDone = true;
      });
      // The second and third answers are the two checks before the queue.
      let asked = 0;

      const sweep = runDiskJanitor({
        sessionManager, repoStore, stateDir: tmpDir, runDocker, docker,
        isSessionLive: () => (asked++ < 2 ? false : startDone),
      });
      await vi.waitFor(() => expect(asked).toBeGreaterThanOrEqual(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(net.has(COMPOSE_NETWORK)).toBe(true);

      finishStart?.();
      await starting;
      await sweep;

      expect(net.has(COMPOSE_NETWORK)).toBe(true);
    });

    it("is kept when the janitor has no Docker client to list its containers with", async () => {
      const { sessionManager, repoStore } = storedSession();
      const { net, runDocker, cliRemovals } = danglingNetworks();

      await runDiskJanitor({
        sessionManager, repoStore, stateDir: tmpDir, runDocker, isSessionLive: () => false,
      });

      expect(net.has(COMPOSE_NETWORK)).toBe(true);
      expect(cliRemovals).toEqual([]);
    });

    // An orchestrator container that restarts in place is back on every network it had joined.
    describe("that the orchestrator holds after a restart in place", () => {
      const ORCHESTRATOR = os.hostname();
      const UNSTORED_NETWORK = "shipit-session-fed987654321-aaaa-bbbb-cccc-dddddddddddd";

      // `network ls` as the daemon answers it: `dangling` leaves out a network that has an endpoint.
      function heldNetworks(seed: (net: ReturnType<typeof fakeNetworkDocker>) => void) {
        const net = fakeNetworkDocker();
        seed(net);
        const names = [...ALL, UNSTORED_NETWORK];
        const lsRequests: string[][] = [];
        const cliRemovals: string[] = [];
        const runDocker = (args: string[]): Promise<string> => {
          if (args[0] === "network" && args[1] === "ls") {
            lsRequests.push(args);
            const dangling = args.includes("dangling=true");
            const wanted = args.find((arg) => arg.startsWith("name="))?.slice("name=".length) ?? "";
            return Promise.resolve(names.filter((name) =>
              net.has(name) && name.includes(wanted) && !(dangling && net.attached(name).length > 0),
            ).join("\n"));
          }
          if (args[0] === "network" && args[1] === "rm") cliRemovals.push(args[2]);
          return Promise.resolve("");
        };
        return { net, runDocker, lsRequests, cliRemovals, docker: net.docker as unknown as Docker };
      }

      it("is removed when no other container names it", async () => {
        const { sessionManager, repoStore } = storedSession();
        const { net, runDocker, cliRemovals, docker } = heldNetworks((n) => n.seed(COMPOSE_NETWORK, [ORCHESTRATOR]));

        const result = await runDiskJanitor({
          sessionManager, repoStore, stateDir: tmpDir, runDocker, docker, isSessionLive: () => false,
        });

        expect(net.has(COMPOSE_NETWORK)).toBe(false);
        expect(net.calls).toEqual([`disconnect:${COMPOSE_NETWORK}:${ORCHESTRATOR}`, `remove:${COMPOSE_NETWORK}`]);
        expect(cliRemovals).toEqual([]);
        expect(result.orphanNetworksRemoved).toBe(1);
      });

      it("is kept while a service container runs on it", async () => {
        const { sessionManager, repoStore } = storedSession();
        const { net, runDocker, docker } = heldNetworks((n) => n.seed(COMPOSE_NETWORK, [ORCHESTRATOR, "web-1"]));

        const result = await runDiskJanitor({
          sessionManager, repoStore, stateDir: tmpDir, runDocker, docker, isSessionLive: () => false,
        });

        expect(net.attached(COMPOSE_NETWORK)).toEqual([ORCHESTRATOR, "web-1"].sort());
        expect(net.calls).toEqual([]);
        expect(result.orphanNetworksRemoved).toBe(0);
      });

      it("is kept while a stopped service container names it", async () => {
        const { sessionManager, repoStore } = storedSession();
        const { net, runDocker, docker } = heldNetworks((n) => {
          n.seed(COMPOSE_NETWORK, [ORCHESTRATOR, "web-1"]);
          n.stopContainer("web-1");
        });

        await runDiskJanitor({
          sessionManager, repoStore, stateDir: tmpDir, runDocker, docker, isSessionLive: () => false,
        });

        expect(net.attached(COMPOSE_NETWORK)).toEqual([ORCHESTRATOR]);
        expect(net.calls).toEqual([]);
      });

      it("is kept while the session is live", async () => {
        const { sessionManager, repoStore } = storedSession();
        const { net, runDocker, docker } = heldNetworks((n) => n.seed(COMPOSE_NETWORK, [ORCHESTRATOR]));

        await runDiskJanitor({
          sessionManager, repoStore, stateDir: tmpDir, runDocker, docker, isSessionLive: (id) => id === SID,
        });

        expect(net.attached(COMPOSE_NETWORK)).toEqual([ORCHESTRATOR]);
        expect(net.calls).toEqual([]);
      });

      it("is kept when the session becomes live while the removal waits in its stack queue", async () => {
        const { sessionManager, repoStore } = storedSession();
        const { net, runDocker, docker } = heldNetworks((n) => n.seed(COMPOSE_NETWORK, [ORCHESTRATOR]));
        let finishStart: (() => void) | undefined;
        let startDone = false;
        const starting = serializeStackOp(SID, async () => {
          await new Promise<void>((resolve) => { finishStart = resolve; });
          startDone = true;
        });
        // The first two answers are the listing and the check before the queue.
        let asked = 0;

        const sweep = runDiskJanitor({
          sessionManager, repoStore, stateDir: tmpDir, runDocker, docker,
          isSessionLive: () => (asked++ < 2 ? false : startDone),
        });
        await vi.waitFor(() => expect(asked).toBeGreaterThanOrEqual(2));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(net.calls).toEqual([]);

        finishStart?.();
        await starting;
        await sweep;

        expect(asked).toBe(3);
        expect(net.attached(COMPOSE_NETWORK)).toEqual([ORCHESTRATOR]);
        expect(net.calls).toEqual([]);
      });

      it("leaves the networks that are not the Compose network of a stored session", async () => {
        const { sessionManager, repoStore } = storedSession();
        const { net, runDocker, cliRemovals, docker } = heldNetworks((n) => {
          n.seed(DOCKER_ACCESS_NETWORK, [ORCHESTRATOR]);
          n.seed(EGRESS_NETWORK, [ORCHESTRATOR]);
          n.seed(UNSTORED_NETWORK, [ORCHESTRATOR]);
        });

        const result = await runDiskJanitor({
          sessionManager, repoStore, stateDir: tmpDir, runDocker, docker, isSessionLive: () => false,
        });

        expect([DOCKER_ACCESS_NETWORK, EGRESS_NETWORK, UNSTORED_NETWORK].filter((name) => !net.has(name))).toEqual([]);
        expect(net.calls).toEqual([]);
        expect(cliRemovals).toEqual([]);
        expect(result.orphanNetworksRemoved).toBe(0);
      });

      it("lists them by the stack label, and without the dangling filter", async () => {
        const { sessionManager, repoStore } = storedSession();
        const { runDocker, lsRequests, docker } = heldNetworks(() => {});

        await runDiskJanitor({
          sessionManager, repoStore, stateDir: tmpDir, runDocker, docker, isSessionLive: () => false,
          stackName: "shipit-a",
        });

        const networkLists = lsRequests.filter((args) => !args.includes("dangling=true"));
        expect(networkLists).toHaveLength(1);
        expect(networkLists[0]).toContain("name=shipit-session-");
        expect(networkLists[0]).toContain("label=shipit-stack=shipit-a");
      });

      it("does not stop the sweep of the dangling networks when this listing fails", async () => {
        const { sessionManager, repoStore } = storedSession();
        const held = heldNetworks((n) => n.seed(COMPOSE_NETWORK));
        const runDocker = (args: string[]): Promise<string> =>
          args[0] === "network" && args[1] === "ls" && !args.includes("dangling=true")
            ? Promise.reject(new Error("daemon unreachable"))
            : held.runDocker(args);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        const result = await runDiskJanitor({
          sessionManager, repoStore, stateDir: tmpDir, runDocker, docker: held.docker, isSessionLive: () => false,
        });

        expect(held.net.has(COMPOSE_NETWORK)).toBe(false);
        expect(result.orphanNetworksRemoved).toBe(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("network ls"), expect.anything());
        warn.mockRestore();
      });
    });
  });

  it("orphan network sweep ignores rm failures (network reattached / already gone)", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const runDocker = (args: string[]): Promise<string> => {
      if (args[0] === "network" && args[1] === "ls") {
        return Promise.resolve("shipit-session-abc123def456");
      }
      if (args[0] === "network" && args[1] === "rm") {
        return Promise.reject(new Error("network has active endpoints"));
      }
      return Promise.resolve("");
    };

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker,
    });

    expect(result.orphanNetworksRemoved).toBe(0);
  });

  it("sweeps archived workspaces older than coldArtifactRetentionDays", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const oldDir = path.join(tmpDir, "sessions", "old-session", "workspace");
    const recentDir = path.join(tmpDir, "sessions", "recent-session", "workspace");
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(recentDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, "file"), "content");
    fs.writeFileSync(path.join(recentDir, "file"), "content");

    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const recent = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const remote = "https://github.com/example/repo.git";
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, workspace_dir, remote_url, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 'evicted')",
    ).run("old-session", "Old", old, old, oldDir, remote);
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, workspace_dir, remote_url, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 'evicted')",
    ).run("recent-session", "Recent", recent, recent, recentDir, remote);

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      coldArtifactRetentionDays: 30,
      runDocker: () => Promise.resolve(""),
    });

    expect(result.workspacesRemoved).toBe(1);
    expect(fs.existsSync(oldDir)).toBe(false);
    expect(fs.existsSync(recentDir)).toBe(true);
  });

  it("keeps an archived workspace whose commits never reached the remote", async () => {
    // Archiving keeps such a checkout on purpose; age must not undo that. The commits
    // exist nowhere else, so re-cloning from the remote cannot bring them back.
    setup();
    const { execSync } = await import("node:child_process");
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const workspaceDir = path.join(tmpDir, "sessions", "unpushed-session", "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const deadRemote = path.join(tmpDir, "gone.git");
    const git = "git -c user.email=t@t.t -c user.name=T -c commit.gpgsign=false";
    execSync(`git init -b shipit/x`, { cwd: workspaceDir, stdio: "pipe" });
    fs.writeFileSync(path.join(workspaceDir, "work.txt"), "local only");
    execSync(`${git} add -A && ${git} commit -m local`, { cwd: workspaceDir, stdio: "pipe" });
    execSync(`git remote add origin ${deadRemote}`, { cwd: workspaceDir, stdio: "pipe" });

    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    underlyingDb!.prepare(
      // 'evicted' is what this sweep selects: the shape is an archive whose checkout
      // removal failed, leaving the tier saying gone and the commits still on disk.
      "INSERT INTO sessions (id, title, created_at, last_used_at, workspace_dir, remote_url, branch, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 'evicted')",
    ).run("unpushed-session", "Unpushed", old, old, workspaceDir, deadRemote, "shipit/x");

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      coldArtifactRetentionDays: 30,
      runDocker: () => Promise.resolve(""),
      createGitManager: (dir: string) => new GitManager(dir),
    });

    expect(result.workspacesRemoved).toBe(0);
    expect(fs.existsSync(path.join(workspaceDir, "work.txt"))).toBe(true);
  });

  it("planning#194: archive sweep reclaims overlay/ sibling but preserves uploads/", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const sessionRoot = path.join(tmpDir, "sessions", "old-session");
    const workspaceDir = path.join(sessionRoot, "workspace");
    const overlayDir = path.join(sessionRoot, "overlay", "abc123", "upper");
    const uploadsDir = path.join(sessionRoot, "uploads");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(overlayDir, { recursive: true });
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "file"), "checkout");
    fs.writeFileSync(path.join(overlayDir, "dep"), "install delta");
    fs.writeFileSync(path.join(uploadsDir, "photo.png"), "user upload");

    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, workspace_dir, remote_url, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 'evicted')",
    ).run("old-session", "Old", old, old, workspaceDir, "https://github.com/example/repo.git");

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      coldArtifactRetentionDays: 30,
      runDocker: () => Promise.resolve(""),
    });

    expect(result.workspacesRemoved).toBe(1);
    expect(fs.existsSync(workspaceDir)).toBe(false);
    expect(fs.existsSync(path.join(sessionRoot, "overlay"))).toBe(false);
    expect(fs.existsSync(path.join(uploadsDir, "photo.png"))).toBe(true);
  });

  it("planning#194: archive sweep reclaims an orphaned overlay/ even when workspace/ is already gone", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const sessionRoot = path.join(tmpDir, "sessions", "orphan-session");
    const workspaceDir = path.join(sessionRoot, "workspace");
    const overlayDir = path.join(sessionRoot, "overlay", "abc123", "upper");
    fs.mkdirSync(overlayDir, { recursive: true });
    fs.writeFileSync(path.join(overlayDir, "dep"), "orphaned install delta");

    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, workspace_dir, remote_url, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 'evicted')",
    ).run("orphan-session", "Orphan", old, old, workspaceDir, "https://github.com/example/repo.git");

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      coldArtifactRetentionDays: 30,
      runDocker: () => Promise.resolve(""),
    });

    expect(result.workspacesRemoved).toBe(1);
    expect(fs.existsSync(path.join(sessionRoot, "overlay"))).toBe(false);
  });

  it("archive backstop runs by default at the cold-artifact retention", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const oldDir = path.join(tmpDir, "sessions", "old-session", "workspace");
    fs.mkdirSync(oldDir, { recursive: true });
    const old = new Date(Date.now() - 365 * 86_400_000).toISOString();
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, workspace_dir, remote_url, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 'evicted')",
    ).run("old-session", "Old", old, old, oldDir, "https://github.com/example/repo.git");

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
    });

    expect(result.workspacesRemoved).toBe(1);
    expect(fs.existsSync(oldDir)).toBe(false);
  });

  it("skips archived sessions without a remoteUrl (defensive)", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const oldDir = path.join(tmpDir, "sessions", "no-remote-session", "workspace");
    fs.mkdirSync(oldDir, { recursive: true });
    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, workspace_dir, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, 1, 1, 'evicted')",
    ).run("no-remote-session", "No remote", old, old, oldDir);

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      coldArtifactRetentionDays: 30,
      runDocker: () => Promise.resolve(""),
    });

    expect(result.workspacesRemoved).toBe(0);
    expect(fs.existsSync(oldDir)).toBe(true);
  });

  it("reclaims the dead nm-store subtree wholesale under tracked repos (docs/183)", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const liveRepo = "https://github.com/example/live.git";
    const liveHash = repoUrlToHash(liveRepo);
    repoStore.add(liveRepo);
    repoStore.setReady(liveRepo);

    const nmRoot = path.join(tmpDir, "dep-cache", liveHash, "nm-store");
    fs.mkdirSync(path.join(nmRoot, "fresh-store-key"), { recursive: true });
    const staleDir = path.join(nmRoot, "stale-store-key");
    fs.mkdirSync(staleDir, { recursive: true });
    const backdated = new Date(Date.now() - 30 * 86_400_000);
    fs.utimesSync(staleDir, backdated, backdated);
    fs.mkdirSync(path.join(nmRoot, ".tmp-deadbeef-store-key"), { recursive: true });

    const depCacheKept = path.join(tmpDir, "dep-cache", liveHash, "_cacache");
    fs.mkdirSync(depCacheKept, { recursive: true });

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
    });

    expect(result.nmStoresRemoved).toBe(1);
    expect(fs.existsSync(nmRoot)).toBe(false);
    expect(fs.existsSync(depCacheKept)).toBe(true);
  });

  it("nm-store sweep is a no-op when there is no nm-store dir", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const liveRepo = "https://github.com/example/live.git";
    const liveHash = repoUrlToHash(liveRepo);
    repoStore.add(liveRepo);
    repoStore.setReady(liveRepo);

    fs.mkdirSync(path.join(tmpDir, "dep-cache", liveHash, "_cacache"), { recursive: true });

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
    });

    expect(result.nmStoresRemoved).toBe(0);
  });

  it("continues with the workspace sweep when the volume sweep fails", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const oldDir = path.join(tmpDir, "sessions", "old-session", "workspace");
    fs.mkdirSync(oldDir, { recursive: true });
    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, workspace_dir, remote_url, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 'evicted')",
    ).run("old-session", "Old", old, old, oldDir, "https://github.com/example/repo.git");

    const runDocker = (): Promise<string> => Promise.reject(new Error("volume boom"));
    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      coldArtifactRetentionDays: 30,
      runDocker,
    });

    expect(result.orphanVolumesRemoved).toBe(0);
    expect(result.workspacesRemoved).toBe(1);
  });

  function buildGitHubStub(
    branches: Record<string, { name: string; states: string[]; tip?: string; fork?: boolean }[]>,
    opts: { authenticated?: boolean; token?: string | null } = {},
  ) {
    return {
      authenticated: opts.authenticated ?? true,
      getToken: () => (opts.token === undefined ? "ghp_test_token" : opts.token),
      appTokensEnabled: () => false,

      async graphqlQuery(query: string, vars?: Record<string, unknown>) {
        const owner = vars?.owner as string;
        const repo = vars?.repo as string;
        const key = `${owner}/${repo}`;
        const repoBranches = branches[key] ?? [];

        if (query.includes("pullRequests(states:")) {
          const nodes = repoBranches.flatMap((b) =>
            b.states
              .filter((s) => s === "OPEN" || s === "MERGED")
              .map((state) => ({
                state,
                headRefName: `shipit/${b.name}`,
                headRefOid: `merged-${b.name}`,
                isCrossRepository: b.fork === true,
              })),
          );
          return {
            data: {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes,
                },
              },
            },
          };
        }

        return {
          data: {
            repository: {
              refs: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: repoBranches.map((b) => ({ name: b.name, target: { oid: b.tip ?? `merged-${b.name}` } })),
              },
            },
          },
        };
      },
    } as unknown as Parameters<typeof runDiskJanitor>[0]["githubAuthManager"];
  }

  function buildRepoGitFactory(opts: { deleteFails?: boolean } = {}) {
    const deleted: string[] = [];
    const expectedShas: (string | undefined)[] = [];
    const setRemoteUrlCalls: string[] = [];
    const credentials: (GitRemoteCredential | undefined)[] = [];
    const factory = (_dir: string, credential?: GitRemoteCredential) => {
      credentials.push(credential);
      return {
        deleteBranch: (branch: string, expectedSha?: string) => {
          if (opts.deleteFails) return Promise.reject(new Error("push denied"));
          expectedShas.push(expectedSha);
          deleted.push(branch);
          return Promise.resolve();
        },
        setRemoteUrl: (url: string) => {
          setRemoteUrlCalls.push(url);
          return Promise.resolve();
        },
      } as unknown as ReturnType<NonNullable<Parameters<typeof runDiskJanitor>[0]["createRepoGit"]>>;
    };
    return { factory, deleted, expectedShas, setRemoteUrlCalls, credentials };
  }

  const CREDENTIAL_FIELDS = {
    getToken: () => "ghp_test_token",
    appTokensEnabled: () => false,
  };

  it("deletes merged-PR branches that no live session points at", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const repoUrl = "https://github.com/example/repo.git";
    repoStore.add(repoUrl);

    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, branch, archived) VALUES (?, ?, ?, ?, ?, ?, 0)",
    ).run(
      "11111111-1111-1111-1111-111111111111", "Live", "2026-05-12", "2026-05-12",
      repoUrl, "shipit/active-feature",
    );

    fs.mkdirSync(path.join(tmpDir, "repo-cache", repoUrlToHash(repoUrl)), { recursive: true });

    const githubAuthManager = buildGitHubStub({
      "example/repo": [
        { name: "active-feature", states: ["MERGED"] },
        { name: "old-merged", states: ["MERGED"] },
        { name: "still-open", states: ["OPEN"] },
        { name: "open-and-merged", states: ["OPEN", "MERGED"] },
        { name: "closed-no-merge", states: ["CLOSED"] },
        { name: "no-pr", states: [] },
      ],
    });

    const { factory, deleted, setRemoteUrlCalls } = buildRepoGitFactory();

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      githubAuthManager,
      createRepoGit: factory,
      getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
    });

    expect(deleted).toEqual(["shipit/old-merged"]);
    expect(result.orphanBranchesRemoved).toBe(1);
    expect(setRemoteUrlCalls).toEqual([repoUrl]);
  });

  it("hands the bare-cache push an explicit repo-scoped credential", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const repoUrl = "https://github.com/example/repo.git";
    repoStore.add(repoUrl);
    fs.mkdirSync(path.join(tmpDir, "repo-cache", repoUrlToHash(repoUrl)), { recursive: true });

    const githubAuthManager = buildGitHubStub({
      "example/repo": [{ name: "old-merged", states: ["MERGED"] }],
    });
    const { factory, deleted, credentials } = buildRepoGitFactory();

    await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      githubAuthManager,
      createRepoGit: factory,
      getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
    });

    expect(deleted).toEqual(["shipit/old-merged"]);
    expect(credentials).toEqual([{
      origin: "https://github.com",
      token: { username: "x-access-token", password: "ghp_test_token" },
    }]);
  });

  it("declines the sweep, loudly, when no credential can be resolved", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const repoUrl = "https://github.com/example/repo.git";
    repoStore.add(repoUrl);
    fs.mkdirSync(path.join(tmpDir, "repo-cache", repoUrlToHash(repoUrl)), { recursive: true });

    const githubAuthManager = buildGitHubStub(
      { "example/repo": [{ name: "old-merged", states: ["MERGED"] }] },
      { token: null },
    );
    const { factory, deleted } = buildRepoGitFactory();

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
    let result;
    try {
      result = await runDiskJanitor({
        sessionManager,
        repoStore,
        stateDir: tmpDir,
        runDocker: () => Promise.resolve(""),
        githubAuthManager,
        createRepoGit: factory,
        getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
      });
    } finally {
      console.warn = originalWarn;
    }

    expect(deleted).toEqual([]);
    expect(result.orphanBranchesRemoved).toBe(0);
    expect(warnings.some((w) => w.includes("no GitHub credential available for example/repo"))).toBe(true);
  });

  it("no-ops when GitHub auth is unauthenticated", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    repoStore.add("https://github.com/example/repo.git");

    const githubAuthManager = buildGitHubStub(
      { "example/repo": [{ name: "old-merged", states: ["MERGED"] }] },
      { authenticated: false },
    );
    const { factory, deleted } = buildRepoGitFactory();

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      githubAuthManager,
      createRepoGit: factory,
      getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
    });

    expect(deleted).toEqual([]);
    expect(result.orphanBranchesRemoved).toBe(0);
  });

  it("skips repos whose bare cache directory does not exist", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const repoUrl = "https://github.com/example/missing-cache.git";
    repoStore.add(repoUrl);

    const githubAuthManager = buildGitHubStub({
      "example/missing-cache": [
        { name: "old-merged-1", states: ["MERGED"] },
        { name: "old-merged-2", states: ["MERGED"] },
      ],
    });
    const { factory, deleted } = buildRepoGitFactory();

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      githubAuthManager,
      createRepoGit: factory,
      getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
    });

    expect(deleted).toEqual([]);
    expect(result.orphanBranchesRemoved).toBe(0);
  });

  it("skips non-GitHub repo URLs", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const repoUrl = "https://gitlab.com/example/repo.git";
    repoStore.add(repoUrl);
    fs.mkdirSync(path.join(tmpDir, "repo-cache", repoUrlToHash(repoUrl)), { recursive: true });

    let queries = 0;
    const githubAuthManager = {
      authenticated: true,
      async graphqlQuery() { queries += 1; return null; },
    } as unknown as Parameters<typeof runDiskJanitor>[0]["githubAuthManager"];

    const { factory, deleted } = buildRepoGitFactory();

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      githubAuthManager,
      createRepoGit: factory,
      getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
    });

    expect(queries).toBe(0);
    expect(deleted).toEqual([]);
    expect(result.orphanBranchesRemoved).toBe(0);
  });

  it("disabled when sweepOrphanBranches is false", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const repoUrl = "https://github.com/example/repo.git";
    repoStore.add(repoUrl);
    fs.mkdirSync(path.join(tmpDir, "repo-cache", repoUrlToHash(repoUrl)), { recursive: true });

    const githubAuthManager = buildGitHubStub({
      "example/repo": [{ name: "old-merged", states: ["MERGED"] }],
    });
    const { factory, deleted } = buildRepoGitFactory();

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      githubAuthManager,
      createRepoGit: factory,
      getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
      sweepOrphanBranches: false,
    });

    expect(deleted).toEqual([]);
    expect(result.orphanBranchesRemoved).toBe(0);
  });

  it("swallows per-branch delete failures and continues with the next branch", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const repoUrl = "https://github.com/example/repo.git";
    repoStore.add(repoUrl);
    fs.mkdirSync(path.join(tmpDir, "repo-cache", repoUrlToHash(repoUrl)), { recursive: true });

    const githubAuthManager = buildGitHubStub({
      "example/repo": [
        { name: "merged-1", states: ["MERGED"] },
        { name: "merged-2", states: ["MERGED"] },
      ],
    });
    const { factory } = buildRepoGitFactory({ deleteFails: true });

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      githubAuthManager,
      createRepoGit: factory,
      getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
    });

    expect(result.orphanBranchesRemoved).toBe(0);
  });

  it("excludes archived sessions from the live-branch set (unarchive regenerates branch)", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const repoUrl = "https://github.com/example/repo.git";
    repoStore.add(repoUrl);
    fs.mkdirSync(path.join(tmpDir, "repo-cache", repoUrlToHash(repoUrl)), { recursive: true });

    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, branch, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 'evicted')",
    ).run(
      "22222222-2222-2222-2222-222222222222", "Archived", "2026-05-12", "2026-05-12",
      repoUrl, "shipit/orphan-branch",
    );

    const githubAuthManager = buildGitHubStub({
      "example/repo": [{ name: "orphan-branch", states: ["MERGED"] }],
    });
    const { factory, deleted } = buildRepoGitFactory();

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      githubAuthManager,
      createRepoGit: factory,
      getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
    });

    expect(deleted).toEqual(["shipit/orphan-branch"]);
    expect(result.orphanBranchesRemoved).toBe(1);
  });

  it("keeps a branch that has moved past its merged pull request, and pins each deletion to the merged commit", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const repoUrl = "https://github.com/example/repo.git";
    repoStore.add(repoUrl);
    fs.mkdirSync(path.join(tmpDir, "repo-cache", repoUrlToHash(repoUrl)), { recursive: true });

    // Evicted, not archived: the remote branch is the only copy of the later commits.
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, branch, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 'evicted')",
    ).run(
      "44444444-4444-4444-4444-444444444444", "Evicted", "2026-05-12", "2026-05-12",
      repoUrl, "shipit/continued",
    );

    const githubAuthManager = buildGitHubStub({
      "example/repo": [
        { name: "continued", states: ["MERGED"], tip: "later-work" },
        { name: "same-name-in-fork", states: ["MERGED"], fork: true },
        { name: "old-merged", states: ["MERGED"] },
      ],
    });
    const { factory, deleted, expectedShas } = buildRepoGitFactory();

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      githubAuthManager,
      createRepoGit: factory,
      getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
    });

    expect(deleted).toEqual(["shipit/old-merged"]);
    expect(expectedShas).toEqual(["merged-old-merged"]);
    expect(result.orphanBranchesRemoved).toBe(1);
  });

  it("preserves the branch of a hot merged session even when it fell out of the sidebar (docs/161)", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const repoUrl = "https://github.com/example/repo.git";
    repoStore.add(repoUrl);
    fs.mkdirSync(path.join(tmpDir, "repo-cache", repoUrlToHash(repoUrl)), { recursive: true });

    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, branch, merged_at, archived) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
    ).run(
      "33333333-3333-3333-3333-333333333333", "Hot merged", "2026-05-12", "2026-05-12",
      repoUrl, "shipit/hot-merged", "2026-05-12 00:00:00",
    );

    const githubAuthManager = buildGitHubStub({
      "example/repo": [{ name: "hot-merged", states: ["MERGED"] }],
    });
    const { factory, deleted } = buildRepoGitFactory();

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      githubAuthManager,
      createRepoGit: factory,
      getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
    });

    expect(deleted).toEqual([]);
    expect(result.orphanBranchesRemoved).toBe(0);
  });

  it("joins refs by PR head ref (regression: associatedPullRequests returned empty)", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const repoUrl = "https://github.com/example/repo.git";
    repoStore.add(repoUrl);
    fs.mkdirSync(path.join(tmpDir, "repo-cache", repoUrlToHash(repoUrl)), { recursive: true });

    const githubAuthManager = {
      authenticated: true,
      ...CREDENTIAL_FIELDS,
      async graphqlQuery(query: string) {
        if (query.includes("pullRequests(states:")) {
          return {
            data: {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    { state: "MERGED", headRefName: "shipit/old-merged", headRefOid: "a1", isCrossRepository: false },
                  ],
                },
              },
            },
          };
        }
        return {
          data: {
            repository: {
              refs: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ name: "old-merged", target: { oid: "a1" } }],
              },
            },
          },
        };
      },
    } as unknown as Parameters<typeof runDiskJanitor>[0]["githubAuthManager"];

    const { factory, deleted } = buildRepoGitFactory();

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      githubAuthManager,
      createRepoGit: factory,
      getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
    });

    expect(deleted).toEqual(["shipit/old-merged"]);
    expect(result.orphanBranchesRemoved).toBe(1);
  });

  it("paginates the pullRequests query across pages", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const repoUrl = "https://github.com/example/repo.git";
    repoStore.add(repoUrl);
    fs.mkdirSync(path.join(tmpDir, "repo-cache", repoUrlToHash(repoUrl)), { recursive: true });

    let prPage = 0;
    const githubAuthManager = {
      authenticated: true,
      ...CREDENTIAL_FIELDS,
      async graphqlQuery(query: string) {
        if (query.includes("pullRequests(states:")) {
          prPage += 1;
          if (prPage === 1) {
            return {
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
                    nodes: [{ state: "MERGED", headRefName: "shipit/branch-a", headRefOid: "a1" }],
                  },
                },
              },
            };
          }
          return {
            data: {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{ state: "MERGED", headRefName: "shipit/branch-b", headRefOid: "b1" }],
                },
              },
            },
          };
        }
        return {
          data: {
            repository: {
              refs: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ name: "branch-a", target: { oid: "a1" } }, { name: "branch-b", target: { oid: "b1" } }],
              },
            },
          },
        };
      },
    } as unknown as Parameters<typeof runDiskJanitor>[0]["githubAuthManager"];

    const { factory, deleted } = buildRepoGitFactory();

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      githubAuthManager,
      createRepoGit: factory,
      getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
    });

    expect(deleted.sort()).toEqual(["shipit/branch-a", "shipit/branch-b"]);
    expect(result.orphanBranchesRemoved).toBe(2);
    expect(prPage).toBe(2);
  });

  it("deletes no branch when a page of pull requests gets no answer", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const repoUrl = "https://github.com/example/repo.git";
    repoStore.add(repoUrl);
    fs.mkdirSync(path.join(tmpDir, "repo-cache", repoUrlToHash(repoUrl)), { recursive: true });

    let prPage = 0;
    const githubAuthManager = {
      authenticated: true,
      ...CREDENTIAL_FIELDS,
      async graphqlQuery(query: string) {
        if (query.includes("pullRequests(states:")) {
          prPage += 1;
          // The second page, which holds the branch's open pull request, is never answered.
          if (prPage > 1) return null;
          return {
            data: {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
                  nodes: [{ state: "MERGED", headRefName: "shipit/reused", headRefOid: "r1" }],
                },
              },
            },
          };
        }
        return {
          data: {
            repository: {
              refs: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ name: "reused", target: { oid: "r1" } }],
              },
            },
          },
        };
      },
    } as unknown as Parameters<typeof runDiskJanitor>[0]["githubAuthManager"];

    const { factory, deleted } = buildRepoGitFactory();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => { /* silence */ });

    try {
      const result = await runDiskJanitor({
        sessionManager,
        repoStore,
        stateDir: tmpDir,
        runDocker: () => Promise.resolve(""),
        githubAuthManager,
        createRepoGit: factory,
        getBareCacheDir: (url) => path.join(tmpDir, "repo-cache", repoUrlToHash(url)),
      });

      expect(prPage).toBe(2);
      expect(deleted).toEqual([]);
      expect(result.orphanBranchesRemoved).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("sweeps per-session credential dirs for archived / untracked sessions only", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const liveId = "live000000000000";
    const archivedId = "arch000000000000";
    const evictedLiveId = "evic000000000000";
    const goneId = "gone000000000000";
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, archived) VALUES (?, ?, ?, ?, ?, 0)",
    ).run(liveId, "Live", "2026-05-12", "2026-05-12", "https://github.com/example/repo.git");
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, 1, 1, 'evicted')",
    ).run(archivedId, "Archived", "2026-05-12", "2026-05-12", "https://github.com/example/repo.git");
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, 0, 0, 'evicted')",
    ).run(evictedLiveId, "Evicted live", "2026-05-12", "2026-05-12", "https://github.com/example/repo.git");

    const credentialsDir = path.join(tmpDir, "credentials");
    for (const id of [liveId, archivedId, evictedLiveId, goneId]) {
      const dir = path.join(credentialsDir, "sessions", id);
      fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".claude", ".credentials.json"), "{}");
    }

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      credentialsDir,
      runDocker: () => Promise.resolve(""),
    });

    expect(fs.existsSync(path.join(credentialsDir, "sessions", liveId))).toBe(true);
    expect(fs.existsSync(path.join(credentialsDir, "sessions", evictedLiveId))).toBe(true);
    expect(fs.existsSync(path.join(credentialsDir, "sessions", archivedId))).toBe(false);
    expect(fs.existsSync(path.join(credentialsDir, "sessions", goneId))).toBe(false);
    expect(result.credentialDirsRemoved).toBe(2);
  });

  // docs/299 — the cleanup container mounts this directory and has no session
  // row, so an "untracked means orphan" sweep would delete it from under a live
  // mount: the container keeps reading a deleted inode while the orchestrator
  // writes spawn homes into its replacement.
  it("keeps the cleanup container's credentials, which belong to no session", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const credentialsDir = path.join(tmpDir, "credentials");
    const reserved = path.join(credentialsDir, "sessions", CLEANUP_CONTAINER_SESSION_ID);
    const orphan = path.join(credentialsDir, "sessions", "gone000000000000");
    for (const dir of [reserved, orphan]) {
      fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".claude", ".credentials.json"), "{}");
    }

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      credentialsDir,
      runDocker: () => Promise.resolve(""),
    });

    expect(fs.existsSync(reserved)).toBe(true);
    expect(fs.existsSync(orphan)).toBe(false);
    expect(result.credentialDirsRemoved).toBe(1);
  });

  it("preserves per-session logs for disk-evicted-but-live sessions; reaps user-archived/untracked (planning#181)", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const liveId = "live000000000000";
    const evictedLiveId = "evic000000000000";
    const archivedId = "arch000000000000";
    const goneId = "gone000000000000";
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, archived) VALUES (?, ?, ?, ?, ?, 0)",
    ).run(liveId, "Live", "2026-05-12", "2026-05-12", "https://github.com/example/repo.git");
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, 0, 0, 'evicted')",
    ).run(evictedLiveId, "Evicted live", "2026-05-12", "2026-05-12", "https://github.com/example/repo.git");
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, 1, 1, 'evicted')",
    ).run(archivedId, "Archived", "2026-05-12", "2026-05-12", "https://github.com/example/repo.git");

    const sessionsRoot = path.join(tmpDir, "sessions");
    // The cleanup container's directory is live under a bind mount and has no
    // session row, so "untracked" reads exactly like goneId here (docs/299-direct-provider-calls req 8).
    for (const id of [liveId, evictedLiveId, archivedId, goneId, CLEANUP_CONTAINER_SESSION_ID]) {
      const dir = path.join(sessionsRoot, id, "logs");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "container.log"), "x");
    }

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      sessionsRoot,
      runDocker: () => Promise.resolve(""),
    });

    expect(fs.existsSync(path.join(sessionsRoot, liveId, "logs"))).toBe(true);
    expect(fs.existsSync(path.join(sessionsRoot, evictedLiveId, "logs"))).toBe(true);
    expect(fs.existsSync(path.join(sessionsRoot, archivedId, "logs"))).toBe(false);
    expect(fs.existsSync(path.join(sessionsRoot, goneId, "logs"))).toBe(false);
    expect(fs.existsSync(path.join(sessionsRoot, CLEANUP_CONTAINER_SESSION_ID, "logs"))).toBe(true);
    expect(result.logDirsRemoved).toBe(2);
  });

  it("archived-workspace sweep skips disk-evicted-but-live sessions (planning#181)", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const liveDir = path.join(tmpDir, "sessions", "evicted-live", "workspace");
    const archivedDir = path.join(tmpDir, "sessions", "user-archived", "workspace");
    fs.mkdirSync(liveDir, { recursive: true });
    fs.mkdirSync(archivedDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, "file"), "content");
    fs.writeFileSync(path.join(archivedDir, "file"), "content");

    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const remote = "https://github.com/example/repo.git";
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, workspace_dir, remote_url, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 'evicted')",
    ).run("evicted-live", "Evicted live", old, old, liveDir, remote);
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, workspace_dir, remote_url, archived, user_archived, disk_tier) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 'evicted')",
    ).run("user-archived", "User archived", old, old, archivedDir, remote);

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      coldArtifactRetentionDays: 30,
      runDocker: () => Promise.resolve(""),
    });

    expect(result.workspacesRemoved).toBe(1);
    expect(fs.existsSync(liveDir)).toBe(true);
    expect(fs.existsSync(archivedDir)).toBe(false);
  });

  it("credential-dir sweep is a no-op when credentialsDir is omitted", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const result = await runDiskJanitor({
      sessionManager,
      repoStore,
      stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
    });

    expect(result.credentialDirsRemoved).toBe(0);
  });

  it("reclaims an orphan `shipit-<id>_overlay` volume (existing orphan-volume sweep)", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const liveId = "abc123def456-aaaa-bbbb-cccc-dddddddddddd";
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, archived) VALUES (?, ?, ?, ?, ?, 0)",
    ).run(liveId, "Live", "2026-05-12", "2026-05-12", "https://github.com/example/repo.git");

    const rmRequests: string[] = [];
    const dockerListing = [
      `shipit-${liveId.slice(0, 12)}_overlay`,
      "shipit-deadbeef0000_overlay",
    ].join("\n");

    const runDocker = (args: string[]): Promise<string> => {
      if (args[0] === "volume" && args[1] === "ls") return Promise.resolve(dockerListing);
      if (args[0] === "volume" && args[1] === "rm") { rmRequests.push(args[2]); return Promise.resolve(""); }
      return Promise.resolve("");
    };

    const result = await runDiskJanitor({ sessionManager, repoStore, stateDir: tmpDir, runDocker });

    expect(rmRequests).toEqual(["shipit-deadbeef0000_overlay"]);
    expect(rmRequests).not.toContain(`shipit-${liveId.slice(0, 12)}_overlay`);
    expect(result.orphanVolumesRemoved).toBe(1);
  });

  it("reclaims ALL N per-dep-dir orphan overlay volumes and preserves a live session's N", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const liveId = "abc123def456-aaaa-bbbb-cccc-dddddddddddd";
    underlyingDb!.prepare(
      "INSERT INTO sessions (id, title, created_at, last_used_at, remote_url, archived) VALUES (?, ?, ?, ?, ?, 0)",
    ).run(liveId, "Live", "2026-05-12", "2026-05-12", "https://github.com/example/repo.git");
    const livePrefix = liveId.slice(0, 12);

    const liveVols = [`shipit-${livePrefix}_overlay-aaaa1111`, `shipit-${livePrefix}_overlay-bbbb2222`];
    const orphanVols = ["shipit-deadbeef0000_overlay-cccc3333", "shipit-deadbeef0000_overlay-dddd4444"];

    const rmRequests: string[] = [];
    const dockerListing = [...liveVols, ...orphanVols].join("\n");
    const runDocker = (args: string[]): Promise<string> => {
      if (args[0] === "volume" && args[1] === "ls") return Promise.resolve(dockerListing);
      if (args[0] === "volume" && args[1] === "rm") { rmRequests.push(args[2]); return Promise.resolve(""); }
      return Promise.resolve("");
    };

    const result = await runDiskJanitor({ sessionManager, repoStore, stateDir: tmpDir, runDocker });

    expect([...rmRequests].sort()).toEqual([...orphanVols].sort());
    for (const v of liveVols) expect(rmRequests).not.toContain(v);
    expect(result.orphanVolumesRemoved).toBe(2);
  });

  it("reaps egress sidecars whose netns parent is gone, and spares the live ones", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    interface FakeC { labels: Record<string, string>; networkMode?: string; running?: boolean }
    const store = new Map<string, FakeC>([
      ["agent-live", { labels: {}, networkMode: "bridge", running: true }],
      ["res-live", { labels: { [EGRESS_RESOLVER_LABEL]: "s1" }, networkMode: "container:agent-live", running: true }],
      ["res-orphan", { labels: { [EGRESS_RESOLVER_LABEL]: "s2" }, networkMode: "container:agent-dead", running: false }],
      ["proxy-orphan", { labels: { [EGRESS_PROXY_LABEL]: "s2" }, networkMode: "container:agent-dead", running: false }],
    ]);
    const removed: string[] = [];
    const docker = {
      // Match Docker's default: stopped containers require all=true.
      listContainers: async (opts: { all?: boolean; filters?: { label?: string[] } }) => {
        const key = opts.filters?.label?.[0] ?? "";
        return [...store.entries()]
          .filter(([, c]) => key in c.labels && (opts.all || (c.running ?? false)))
          .map(([Id]) => ({ Id }));
      },
      getContainer: (id: string) => ({
        inspect: async () => {
          const c = store.get(id);
          if (!c) throw Object.assign(new Error("no such container"), { statusCode: 404 });
          return { HostConfig: { NetworkMode: c.networkMode }, State: { Running: c.running ?? false } };
        },
        remove: async () => { removed.push(id); store.delete(id); },
      }),
    } as unknown as Parameters<typeof runDiskJanitor>[0]["docker"];

    const result = await runDiskJanitor({
      sessionManager, repoStore, stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      docker,
    });

    expect([...removed].sort()).toEqual(["proxy-orphan", "res-orphan"]);
    expect(removed).not.toContain("res-live");
    expect(result.orphanEgressSidecarsRemoved).toBe(2);
  });

  it("removes Compose helper containers an earlier process left, and keeps this process's own", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const bootSeconds = Math.floor((Date.now() - process.uptime() * 1000) / 1000);
    const helpers = [
      { Id: "helper-leftover", Created: bootSeconds - 600, Labels: { [COMPOSE_HELPER_LABEL]: "s1", "shipit-stack": "shipit" } },
      { Id: "helper-live", Created: bootSeconds + 3600, Labels: { [COMPOSE_HELPER_LABEL]: "s2", "shipit-stack": "shipit" } },
      { Id: "helper-other-stack", Created: bootSeconds - 600, Labels: { [COMPOSE_HELPER_LABEL]: "s3", "shipit-stack": "other" } },
    ];
    const removed: string[] = [];
    const docker = {
      listContainers: async (opts: { filters?: { label?: string[] } }) => helpers.filter((c) =>
        (opts.filters?.label ?? []).every((f) => {
          const [key, value] = f.split("=");
          return value === undefined ? key in c.Labels : (c.Labels as Record<string, string>)[key] === value;
        })),
      listVolumes: async () => ({ Volumes: [] }),
      getContainer: (id: string) => ({ remove: async () => { removed.push(id); } }),
    } as unknown as Parameters<typeof runDiskJanitor>[0]["docker"];

    const result = await runDiskJanitor({
      sessionManager, repoStore, stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
      docker,
      stackName: "shipit",
    });

    expect(removed).toEqual(["helper-leftover"]);
    expect(result.orphanComposeHelpersRemoved).toBe(1);
  });

  it("skips the egress-sidecar sweep entirely when no Docker client is wired", async () => {
    setup();
    const sessionManager = new SessionManager(dbManager!);
    const repoStore = new RepoStore(dbManager!);

    const result = await runDiskJanitor({
      sessionManager, repoStore, stateDir: tmpDir,
      runDocker: () => Promise.resolve(""),
    });

    expect(result.orphanEgressSidecarsRemoved).toBe(0);
  });
});
