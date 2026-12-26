import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { registerPreviewRelay } from "./preview-relay-hooks.js";
import type { ChildProcess } from "node:child_process";
import type * as childProcessModule from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  type ServiceManager,
  type ServiceManagerOptions,
  LOG_FOLLOWER_REARM_MS,
  MAX_LOG_FOLLOWER_REARMS,
  NETWORK_JOIN_TIMEOUT_MS,
  STARTING_WATCHDOG_MS,
  STARTING_TIMEOUT_MESSAGE,
  GATED_TEARDOWN_GRACE_MARGIN_MS,
  UP_SILENCE_TIMEOUT_MS,
  UP_STALLED_MESSAGE,
  CONTAINMENT_SETTLE_TIMEOUT_MS,
  COMPOSE_LOG_PREFIX,
  MAX_COMPOSE_LOG_LINE,
  type ComposeRunner,
  type ComposeQuery,
  type SecretsStatusInternalSnapshot,
} from "./service-manager.js";
import { RESTART_RECHECK_MS, type PollerContainer } from "./service-poller.js";
import { DEFAULT_STOP_GRACE_PERIOD_MS, type DockerSocketGrant } from "./compose-generator.js";
import { COMPOSE_HELPER_IMAGE_ENV, ComposeHelperError } from "./compose-helper.js";
import { OPS_TEMPLATE } from "./templates-ops.js";
import { SESSION_WORKSPACE_SUBDIR, SESSION_STATE_SUBDIR } from "./session-state-dir.js";
import { serializeStackOp } from "./stack-op-queue.js";
import type { PluginCredentialDeclaration } from "../shared/plugin-credentials.js";
import { markPreviewReachable, forgetStackUp } from "./preview-timing.js";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { FakeConfinedCompose, recordedOverride, recordedSnapshot, testServiceManager } from "./compose-test-helpers.js";
import { parseImageRef } from "./image-refs.js";
import { FakeImageStore, testSessionImages } from "./image-test-helpers.js";
import { joinSessionNetworkEndpoints } from "./service-manager-setup.js";
import { releaseSessionNetworkQueued } from "./session-network-release.js";
import { fakeNetworkDocker } from "./session-network-test-helpers.js";

// A real `docker` exits or prints on its own, at a time the test does not control, and only on a
// host that has docker (CI does). Tests that follow or snapshot logs take a fake: a follower stays
// open and silent, and a one-shot `logs` closes with no output so a snapshot can finish.
const fakeDocker = vi.hoisted(() => ({ enabled: false }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof childProcessModule>();
  const { EventEmitter } = await import("node:events");
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    if (!fakeDocker.enabled) return actual.spawn(...args);
    const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
    const argv = Array.isArray(args[1]) ? args[1] : [];
    if (argv.includes("logs") && !argv.includes("-f")) queueMicrotask(() => proc.emit("close", 0, null));
    return proc;
  };
  return { ...actual, spawn };
});

function makeSessionDir(prefix: string): string {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(sessionDir, SESSION_WORKSPACE_SUBDIR), { recursive: true });
  return sessionDir;
}

function stateOf(workspaceDir: string): string {
  return path.resolve(workspaceDir, "..", SESSION_STATE_SUBDIR);
}

function serviceEnvOf(workspaceDir: string): string {
  return path.resolve(workspaceDir, "..", "service-env");
}

function serviceEnvFile(workspaceDir: string, sessionId: string, svc: string): string {
  return path.join(serviceEnvOf(workspaceDir), sessionId, `.env.${svc}`);
}

// Stubbing composeRunner alone leaves queries connected to the real Docker daemon.
const emptyComposeQuery: ComposeQuery = () => Promise.resolve("");

describe("ServiceManager", () => {
  let tmpDir: string;

  function setup() {
    tmpDir = makeSessionDir("service-mgr-");
    return path.join(tmpDir, SESSION_WORKSPACE_SUBDIR);
  }

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeCompose(dir: string, content: string): void {
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), content);
  }

  const fakeComposeRunner: ComposeRunner = () =>
    Promise.reject(new Error("docker not available in test"));

  function createManager(dir: string, composeRunner: ComposeRunner = fakeComposeRunner) {
    return testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
    });
  }

  it("initializes with no services", () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");
    const mgr = createManager(dir);
    expect(mgr.getServices()).toEqual([]);
    expect(mgr.started).toBe(false);
  });

  it("reports whether setOverlayDepDirs changed the set (#2426)", () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n");
    const mgr = createManager(dir);
    const pairs = [{ depDir: "node_modules", volumeName: "shipit-abc_overlay-aaaa" }];

    expect(mgr.setOverlayDepDirs(pairs)).toBe(true);
    expect(mgr.setOverlayDepDirs([...pairs])).toBe(false);
    expect(mgr.setOverlayDepDirs([])).toBe(true);
    expect(mgr.setOverlayDepDirs([])).toBe(false);
  });

  it("detaches stale egress before up and contains the service after up", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    user: \"1001:1001\"\n    x-shipit-preview: manual\n");
    const events: string[] = [];
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner: async (args) => {
        if (args.includes("up")) events.push("up");
      },
      composeQuery: emptyComposeQuery,
      pollIntervalMs: 0,
      prepareContainedStartFn: async () => { events.push("prepare"); },
      containServicesFn: async () => { events.push("contain"); },
    });
    await mgr.start();
    await mgr.startService("web");
    expect(events).toEqual(["prepare", "up", "contain"]);
    await mgr.stop();
  });

  describe("the session's own images (docs/352-session-image-isolation)", () => {
    const COMPOSE = [
      "services:",
      "  app:", "    image: myapp:dev", "    build: .", "    depends_on: [db]", "    x-shipit-preview: manual",
      "  worker:", "    image: myapp:dev", "    x-shipit-preview: manual",
      "  db:", "    image: postgres:18", "    x-shipit-preview: manual", "",
    ].join("\n");

    function imageManager(dir: string, overrides: Partial<ServiceManagerOptions> = {}) {
      const events: string[] = [];
      const store = new FakeImageStore();
      const images = testSessionImages(store);
      const fakeConfined = new FakeConfinedCompose({
        workspaceDir: dir,
        sessionId: "test-session",
        runner: async () => { events.push("up"); },
        buildRunner: async () => { events.push("build"); },
      });
      fakeConfined.pull = async ({ ref }) => { events.push(`pull ${ref}`); store.set(ref, "registry"); };
      const mgr = testServiceManager({
        sessionId: "test-session", workspaceDir: dir, serviceEnvDir: serviceEnvOf(dir),
        composeConfig: { file: "docker-compose.yml", dockerSocket: false },
        composeQuery: emptyComposeQuery, pollIntervalMs: 0,
        fakeConfined, sessionImages: images, ...overrides,
      });
      return { mgr, events, store, images, fakeConfined, own: images.privateName("test-session", parseImageRef("myapp:dev")!) };
    }

    it("downloads the public images, then builds and starts under the session's own name", async () => {
      const dir = setup();
      writeCompose(dir, COMPOSE);
      fs.writeFileSync(path.join(dir, "Dockerfile"), "FROM node:24\n");
      const { mgr, events, store, fakeConfined, own } = imageManager(dir);
      // The builder downloads an absent base image itself; one from before the update is replaced here.
      store.set("node:24", "replaced by another session");
      await mgr.start();
      await mgr.startService("app");
      expect(events.slice(0, 2).sort()).toEqual(["pull docker.io/library/node:24", "pull docker.io/library/postgres:18"]);
      expect(events.slice(2)).toEqual(["build", "up"]);
      const built = parseYaml(fakeConfined.builds[0].buildModel) as { services: Record<string, { image: string }> };
      expect(built.services.app.image).toBe(own);
      const snapshot = parseYaml(recordedSnapshot(dir, "app")) as typeof built;
      expect(snapshot.services.app.image).toBe(own);
      expect(snapshot.services.db.image).toBe("docker.io/library/postgres:18");

      await mgr.startService("app");
      expect(events.slice(4)).toEqual(["build", "up"]);

      store.set(own, "built");
      await mgr.startService("worker");
      expect(events.slice(6)).toEqual(["up"]);
      expect(parseYaml(recordedSnapshot(dir, "worker"))).toMatchObject({ services: { worker: { image: own, pull_policy: "never" } } });
      await mgr.stop();
    });

    const CHAIN = [
      "services:",
      "  app:", "    build: {context: ., dockerfile_inline: 'FROM mid:dev'}", "    x-shipit-preview: manual",
      "  mid:", "    image: mid$UNSET:dev", "    build: {context: ., dockerfile_inline: 'FROM base:dev'}",
      "    depends_on: [db]", "    volumes: ['.:/src']", "    x-shipit-preview: manual",
      "  base:", "    image: base:dev", "    build: {context: ., dockerfile_inline: 'FROM alpine'}", "    x-shipit-preview: manual",
      "  db:", "    image: postgres:18", "    x-shipit-preview: manual",
      "",
    ].join("\n");

    it("builds the images of other services that a start needs, without starting them", async () => {
      const dir = setup();
      writeCompose(dir, CHAIN);
      const { mgr, events, store, images, fakeConfined } = imageManager(dir);
      await mgr.start();
      await mgr.startService("app");
      expect(events).toEqual(["build", "up"]);
      const [{ services, buildModel }] = fakeConfined.builds;
      expect([...services].sort()).toEqual(["app", "base", "mid"]);
      const model = parseYaml(buildModel) as { services: Record<string, { build: { additional_contexts?: object } }>; configs?: object };
      expect(Object.keys(model.services).sort()).toEqual(["app", "base", "mid"]);
      expect(model.services.mid).not.toHaveProperty("volumes");
      expect(model.services.app.build.additional_contexts).toEqual({ "mid:dev": "service:mid" });
      expect(model.services.mid.build.additional_contexts).toEqual({ "base:dev": "service:base" });
      expect(fakeConfined.ups.map((up) => up.services)).toEqual([["app"]]);
      // Compose refuses a context of a service that the file does not hold.
      expect(recordedSnapshot(dir, "app")).not.toContain("service:mid");
      expect(() => recordedSnapshot(dir, "mid")).toThrow("no start recorded for mid");
      expect(mgr.getService("mid")?.status).toBe("stopped");

      for (const name of ["mid:dev", "base:dev"]) store.set(images.privateName("test-session", parseImageRef(name)!), "built");
      await mgr.startService("app");
      expect(fakeConfined.builds[1].services).toEqual(["app"]);
      await mgr.stop();
    });

    it("builds an image that the started service only runs", async () => {
      const dir = setup();
      writeCompose(dir, COMPOSE);
      fs.writeFileSync(path.join(dir, "Dockerfile"), "FROM scratch\n");
      const { mgr, events, fakeConfined } = imageManager(dir);
      await mgr.start();
      await mgr.startService("worker");
      expect(events).toEqual(["build", "up"]);
      expect(fakeConfined.builds[0].services).toEqual(["app"]);
      expect(fakeConfined.ups[0].services).toEqual(["worker"]);
      await mgr.stop();
    });

    it("resolves each service it builds from alone: one that is broken and may be unrelated changes nothing", async () => {
      const dir = setup();
      // The name of `unrelated` could be mid:dev; that of `other` cannot, and `again` comes after `base`.
      writeCompose(dir, CHAIN.replace("services:\n", [
        "services:",
        "  unrelated:", "    image: $UNSET:dev", "    build: .", "    x-shipit-preview: manual",
        "  other:", "    image: x$UNSET:1", "    build: .", "    x-shipit-preview: manual", "",
      ].join("\n")).concat("  again:\n    image: base:dev\n    build: .\n    x-shipit-preview: manual\n"));
      const { mgr, fakeConfined } = imageManager(dir);
      const config = fakeConfined.config.bind(fakeConfined);
      let broken = "unrelated";
      const asked: string[] = [];
      fakeConfined.config = (req) => {
        asked.push(...req.services);
        return req.services.includes(broken) ? Promise.reject(new Error(`no env file for ${broken}`)) : config(req);
      };
      await mgr.start();
      await mgr.startService("app");
      expect([...fakeConfined.builds[0].services].sort()).toEqual(["app", "base", "mid"]);
      expect(asked).toEqual(["app", "unrelated", "mid", "base"]);
      expect(mgr.projectComposeFailure).toBeNull();
      // A service that surely builds what the start needs does fail it.
      broken = "base";
      await expect(mgr.startService("app")).rejects.toThrow("no env file for base");
      await mgr.stop();
    });

    it("takes the first builder in the file, also when a later one was looked at before", async () => {
      const dir = setup();
      // `alt` turns out to build base:dev too, on top of mid:dev, which would close a circle.
      writeCompose(dir, CHAIN.replace("  mid:\n", [
        "  base:", "    image: base:dev", "    build: {context: ., dockerfile_inline: 'FROM alpine'}",
        "  alt:", `    image: \${UNSET:-base}:dev`, "    build: {context: ., dockerfile_inline: 'FROM mid:dev'}",
        "  mid:", "",
      ].join("\n")).replace(/ {2}base:\n {4}image: base:dev\n.*\n {4}x-shipit-preview: manual\n/, ""));
      const { mgr, fakeConfined } = imageManager(dir);
      await mgr.start();
      await mgr.startService("app");
      expect(fakeConfined.configs.map(({ services }) => services)).toEqual([["app"], ["alt"], ["mid"], ["base"]]);
      expect([...fakeConfined.builds[0].services].sort()).toEqual(["app", "base", "mid"]);
      await mgr.stop();
    });

    it("keeps the start as first resolved when the file changes before its builders are", async () => {
      const dir = setup();
      writeCompose(dir, CHAIN);
      const { mgr, fakeConfined } = imageManager(dir);
      const config = fakeConfined.config.bind(fakeConfined);
      const files: string[] = [];
      fakeConfined.config = async (req) => {
        files.push(req.projectFile);
        const resolved = await config(req);
        mgr.updateComposeConfig({ file: "other.yml", dockerSocket: false });
        writeCompose(dir, CHAIN.replace("'FROM mid:dev'}", "'FROM mid:dev'}\n    depends_on: [db]"));
        return resolved;
      };
      await mgr.start();
      await mgr.startService("app");
      expect(Object.keys((parseYaml(recordedSnapshot(dir, "app")) as { services: object }).services)).toEqual(["app"]);
      expect(recordedSnapshot(dir, "app")).not.toContain("depends_on");
      expect(files).toEqual(Array(3).fill("docker-compose.yml"));
      expect(fakeConfined.builds[0].services).toHaveLength(3);
      await mgr.stop();
    });

    it("builds the image of a plugin's service that the project's depends on", async () => {
      const dir = setup();
      writeCompose(dir, COMPOSE.replace("image: postgres:18\n", "image: postgres:18\n    depends_on: [tool]\n"));
      const { mgr, events, fakeConfined } = imageManager(dir);
      mgr.setPluginServices([{
        name: "tool", sourceName: "tool", alias: "tool", repo: "tools", plugin: "tool", preview: "manual",
        definition: { image: "myapp:dev" }, credentials: [], externalVolumes: [], self: false,
      }]);
      await mgr.start();
      await mgr.startService("db");
      expect(fakeConfined.builds.map(({ services }) => services)).toEqual([["app"]]);
      expect(events).toEqual(["pull docker.io/library/postgres:18", "build", "up"]);
      await mgr.stop();
    });

    it("fails a start whose builder has changed, rather than take the image from a registry", async () => {
      const dir = setup();
      writeCompose(dir, COMPOSE);
      const { mgr, events, fakeConfined } = imageManager(dir);
      const config = fakeConfined.config.bind(fakeConfined);
      fakeConfined.config = async (req) => {
        const resolved = await config(req);
        writeCompose(dir, COMPOSE.replaceAll("myapp:dev", "myapp:2"));
        return resolved;
      };
      await mgr.start();
      await expect(mgr.startService("worker")).rejects.toThrow("`app` no longer builds an image it needs");
      expect(events).toEqual([]);
      await mgr.stop();
    });

    it("gives a build of another service the secret it reads", async () => {
      const dir = setup();
      writeCompose(dir, [
        "services:",
        "  app:", "    build: {context: ., dockerfile_inline: 'FROM base:dev'}", "    x-shipit-preview: manual",
        "  base:", "    image: base:dev", "    build: {context: ., dockerfile_inline: 'FROM scratch', secrets: [token]}", "    x-shipit-preview: manual",
        "secrets:", "  token: {file: ./token.txt}", "",
      ].join("\n"));
      fs.writeFileSync(path.join(dir, "token.txt"), "t");
      const { mgr, fakeConfined } = imageManager(dir);
      const config = fakeConfined.config.bind(fakeConfined);
      // Compose prints only what the named services use; the fake prints every secret of the file.
      fakeConfined.config = async (req) => {
        const { stdout, projectFile } = await config(req);
        const { secrets, ...model } = parseYaml(stdout) as Record<string, unknown>;
        return { stdout: stringifyYaml({ ...model, ...(req.services.includes("base") ? { secrets } : {}) }), projectFile };
      };
      await mgr.start();
      await mgr.startService("app");
      expect(parseYaml(fakeConfined.builds[0].buildModel)).toMatchObject({
        services: { base: { build: { secrets: ["token"] } } }, secrets: { token: { file: path.join(dir, "token.txt") } },
      });
      expect(recordedSnapshot(dir, "app")).not.toContain("token");
      await mgr.stop();
    });

    it("starts nothing when an image cannot be downloaded", async () => {
      const dir = setup();
      writeCompose(dir, COMPOSE);
      const { mgr, events, fakeConfined } = imageManager(dir);
      fakeConfined.pull = () => Promise.reject(new Error("Downloading the image postgres:18 failed"));
      await mgr.start();
      await expect(mgr.startService("db")).rejects.toThrow("Downloading the image postgres:18 failed");
      expect(events).toEqual([]);
      expect(mgr.getService("db")?.status).toBe("error");
      await mgr.stop();
    });

    it("shows the project's names in the log and in an error", async () => {
      const dir = setup();
      writeCompose(dir, "services:\n  app:\n    image: myapp:dev\n    build: {context: ., dockerfile_inline: FROM scratch}\n    x-shipit-preview: manual\n");
      const { mgr, fakeConfined, own } = imageManager(dir);
      const lines: string[] = [];
      mgr.on("service_log", (_name, text) => lines.push(text));
      fakeConfined.build = ({ onOutput }) => {
        onOutput?.(`naming to ${own}\n`);
        return Promise.reject(new Error(`failed to build ${own}`));
      };
      await mgr.start();
      await expect(mgr.startService("app")).rejects.toThrow("failed to build myapp:dev");
      expect(lines.join("")).toContain("naming to myapp:dev");
      await mgr.stop();
    });
  });

  it("contains what a failed up has started, and reports the failure of the up", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    user: \"1001:1001\"\n    x-shipit-preview: manual\n");
    const events: string[] = [];
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner: async (args) => {
        if (!args.includes("up")) return;
        events.push("up");
        throw new Error("dependency db is unhealthy");
      },
      composeQuery: emptyComposeQuery,
      pollIntervalMs: 0,
      containServicesFn: async () => {
        events.push("contain");
        throw new Error("containment failed too");
      },
    });
    await mgr.start();
    await expect(mgr.startService("web")).rejects.toThrow("dependency db is unhealthy");
    expect(events).toEqual(["up", "contain"]);
    await mgr.stop();
  });

  it("leaves the status to a stop that comes while it contains what a failed up has started", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    user: \"1001:1001\"\n    x-shipit-preview: manual\n");
    const mgr: ServiceManager = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner: async (args) => { if (args.includes("up")) throw new Error("dependency db is unhealthy"); },
      composeQuery: emptyComposeQuery,
      pollIntervalMs: 0,
      containServicesFn: async () => { void mgr.stop(); },
    });
    await mgr.start();
    await mgr.startService("web");
    expect(mgr.getServices().find((svc) => svc.name === "web")?.status).not.toBe("error");
    await mgr.stop();
  });

  describe("network namespaces made before the start (docs/263-compose-service-egress req 2)", () => {
    const COMPOSE = [
      "services:",
      "  web:", "    image: node:20", "    user: \"1001:1001\"", "    hostname: web.local",
      "    depends_on: [db]", "    x-shipit-preview: manual",
      "  db:", "    image: postgres:18", "    user: \"1001:1001\"", "    x-shipit-preview: manual",
      "  other:", "    image: redis:8", "    user: \"1001:1001\"", "    x-shipit-preview: manual", "",
    ].join("\n");

    function namespaceManager(dir: string, events: string[], overrides: Partial<ServiceManagerOptions> = {}) {
      return testServiceManager({
        sessionId: "test-session",
        workspaceDir: dir,
        serviceEnvDir: serviceEnvOf(dir),
        composeConfig: { file: "docker-compose.yml", dockerSocket: false },
        composeRunner: async (args) => {
          for (const command of ["up", "down"]) if (args.includes(command)) events.push(command);
        },
        composeQuery: emptyComposeQuery,
        pollIntervalMs: 0,
        containServicesFn: async () => { events.push("contain"); },
        ensureNamespacesFn: async (specs) => {
          events.push(`namespaces:${specs.map((spec) => `${spec.service}/${spec.hostname ?? ""}`).sort().join(",")}`);
          return {
            holders: new Map(specs.map((spec) => [spec.service, `holder-${spec.service}`])),
            settle: async () => { events.push("settle"); },
          };
        },
        releaseNamespacesFn: async () => { events.push("release"); },
        ...overrides,
      });
    }

    it("makes one for the service and its dependencies before up, and puts each service in its own", async () => {
      const dir = setup();
      writeCompose(dir, COMPOSE);
      const events: string[] = [];
      const mgr = namespaceManager(dir, events);
      await mgr.start();
      await mgr.startService("web");
      expect(events).toEqual(["namespaces:db/,web/web.local", "up", "settle", "contain"]);
      const override = parseYaml(recordedOverride(dir, "web")) as {
        services: Record<string, Record<string, unknown>>; networks: Record<string, unknown>;
      };
      expect(override.services.web.network_mode).toBe("container:holder-web");
      expect(override.services.db.network_mode).toBe("container:holder-db");
      expect(override.services.web).not.toHaveProperty("networks");
      expect(override.networks["shipit-session"]).toEqual({ name: "shipit-session-test-session", external: true });
      events.length = 0;
      await mgr.stop();
      // Compose's `down` keeps a network that a holder is still on.
      expect(events).toEqual(["release", "down"]);
    });

    it("does not run up when a namespace could not be contained", async () => {
      const dir = setup();
      writeCompose(dir, COMPOSE);
      const events: string[] = [];
      const mgr = namespaceManager(dir, events, {
        ensureNamespacesFn: async () => { throw new Error("egress containment failed"); },
      });
      await mgr.start();
      await expect(mgr.startService("web")).rejects.toThrow("egress containment failed");
      expect(events).toEqual([]);
      expect(mgr.getService("web")?.status).toBe("error");
      await mgr.stop();
    });

    it("removes the namespaces of a start that a stop overtook", async () => {
      const dir = setup();
      writeCompose(dir, COMPOSE);
      const events: string[] = [];
      let stopped: Promise<void> | undefined;
      const mgr: ReturnType<typeof namespaceManager> = namespaceManager(dir, events, {
        ensureNamespacesFn: async () => {
          stopped = mgr.stop();
          await stopped;
          return { holders: new Map([["web", "holder-web"]]), settle: async () => { events.push("settle"); } };
        },
      });
      await mgr.start();
      await mgr.startService("web");
      expect(events).toEqual(["release", "down", "settle"]);
    });

    it("leaves the namespaces of the running services alone when the build fails", async () => {
      const dir = setup();
      writeCompose(dir, COMPOSE.replace("    image: node:20\n", "    build: .\n"));
      const events: string[] = [];
      const mgr = namespaceManager(dir, events, {
        confinedCompose: new FakeConfinedCompose({
          workspaceDir: dir,
          sessionId: "test-session",
          buildRunner: async () => { throw new Error("build failed"); },
        }),
      });
      await mgr.start();
      await expect(mgr.startService("web")).rejects.toThrow("build failed");
      expect(events).toEqual([]);
      await mgr.stop();
    });
  });

  describe("a service that Docker restarts (nikzlabs/shipit#3510)", () => {
    const RESTARTS = 'services:\n  web:\n    image: node:20\n    user: "1001:1001"\n    ports: ["3000:3000"]\n    restart: always\n';

    function setupRestarts(compose = RESTARTS, overrides: Partial<ServiceManagerOptions> = {}) {
      const dir = setup();
      writeCompose(dir, compose);
      const commands: string[] = [];
      const list = (state: string, extra: Partial<PollerContainer> = {}): PollerContainer[] => [{
        ref: "c1", service: "web", state, oneOff: false, restarts: true, networks: { "shipit-session-test-session": "172.20.0.4" }, ...extra,
      }];
      const mgr = testServiceManager({
        sessionId: "test-session",
        workspaceDir: dir,
        serviceEnvDir: serviceEnvOf(dir),
        composeConfig: { file: "docker-compose.yml", dockerSocket: false },
        composeRunner: async (args) => { for (const command of ["up", "stop"]) if (args.includes(command)) commands.push(command); },
        composeQuery: emptyComposeQuery,
        pollIntervalMs: 0,
        containServicesFn: async () => {},
        ensureNamespacesFn: async (specs) => ({
          holders: new Map(specs.map((spec) => [spec.service, `holder-${spec.service}`])),
          settle: async () => {},
        }),
        ...overrides,
      });
      const web = () => {
        const { status, error } = mgr.getService("web")!;
        return { status, error };
      };
      const exit = (exitCode: number, oomKilled = false) =>
        mgr.applyServiceExit("web", { containerId: "c1", exitCode, oomKilled, restarts: true });
      const start = async () => {
        await mgr.start();
        await mgr.refreshServices(list("running"));
        commands.length = 0;
      };
      return { dir, mgr, commands, list, web, exit, start };
    }

    afterEach(() => { vi.useRealTimers(); });

    it("is marked as such only when its override leaves it the policy", async () => {
      const { dir, mgr } = setupRestarts(`${RESTARTS}  replicas:\n    image: node:20\n    user: "1001:1001"\n    restart: always\n    deploy: { replicas: 2 }\n    x-shipit-preview: manual\n`);
      await mgr.start();
      await mgr.startService("replicas");
      const marked = (name: string) => (parseYaml(recordedOverride(dir, name)) as {
        services: Record<string, { restart?: string; labels: Record<string, string> }>;
      }).services[name];
      expect(marked("web").labels["shipit-docker-restarts"]).toBe("true");
      expect(marked("web").restart).toBeUndefined();
      expect(marked("replicas").labels["shipit-docker-restarts"]).toBe("false");
      expect(marked("replicas").restart).toBe("no");
      await mgr.stop();
    });

    it("says that it keeps restarting and why, and never starts it a second time itself", async () => {
      vi.useFakeTimers();
      const { mgr, commands, list, web, exit, start } = setupRestarts();
      await start();
      const statuses: string[] = [];
      mgr.on("service_status", (svc) => statuses.push(svc.status));
      // More than each of ShipIt's own limits.
      for (let run = 1; run <= 7; run++) {
        exit(137, true);
        await mgr.refreshServices(list("restarting"));
        expect(web()).toEqual({
          status: "starting",
          error: `Restarting by its restart policy (restart ${run}). Last: exited with code 137 (OOMKilled).`,
        });
        await mgr.refreshServices(list("running"));
        expect(web()).toEqual({
          status: "running",
          error: `Restarted ${run === 1 ? "once" : `${run} times`} by its restart policy. Last: exited with code 137 (OOMKilled).`,
        });
      }
      expect(statuses).not.toContain("error");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(commands).toEqual([]);

      await mgr.restartService("web");
      await mgr.refreshServices(list("running"));
      expect(web()).toEqual({ status: "running", error: undefined });
      await mgr.stop();
    });

    it("leaves it ended when its policy gives up, also while an install runs", async () => {
      vi.useFakeTimers();
      const { mgr, commands, list, web, exit, start } = setupRestarts(`${RESTARTS}    x-shipit-depends-on-install: false\n`);
      await start();
      mgr.setInstallRunning(true);
      for (let run = 0; run < 2; run++) {
        exit(3);
        await mgr.refreshServices(list("running"));
      }
      exit(3);
      await mgr.refreshServices(list("exited", { exitCode: 3 }));
      expect(web()).toEqual({ status: "error", error: "Exited with code 3, after 2 restarts by its restart policy" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(commands).toEqual([]);
      await mgr.stop();
    });

    it("looks again by itself when a restart fails, which makes no event", async () => {
      vi.useFakeTimers();
      const { mgr, list, web, exit, start } = setupRestarts();
      await start();
      exit(0);
      await mgr.refreshServices(list("restarting"));
      const failure = "Docker could not start it: no such directory";
      const poller = (mgr as unknown as { poller: { listContainers: () => Promise<PollerContainer[]> } }).poller;
      vi.spyOn(poller, "listContainers").mockResolvedValue(list("exited", { exitCode: 0, failure }));
      await vi.advanceTimersByTimeAsync(RESTART_RECHECK_MS);
      expect(web()).toEqual({ status: "error", error: failure });
      await mgr.stop();
    });

    it("stays stopped after a Stop between two runs, whatever an older listing says", async () => {
      const { mgr, commands, list, web, exit, start } = setupRestarts();
      await start();
      exit(1);
      await mgr.refreshServices(list("restarting"));
      await mgr.stopService("web");
      expect(commands).toEqual(["stop"]);
      await mgr.refreshServices(list("restarting"));
      expect(web()).toEqual({ status: "stopped", error: undefined });
      expect(mgr.resolvePreviewTarget(3000)).toBeUndefined();
      await mgr.stop();
    });

    it("is stopped again when Compose skipped the stop because its `pre_stop` hook could not run", async () => {
      let left = "web\n";
      const { mgr, commands, start } = setupRestarts(`${RESTARTS}    pre_stop: [{ command: ["true"] }]\n`, {
        firewallPolicy: "open",
        composeQuery: async (args) => (args.includes("status=restarting") ? left : ""),
      });
      await start();
      await mgr.stopService("web");
      expect(commands).toEqual(["stop", "stop"]);
      left = "";
      await mgr.startService("web");
      commands.length = 0;
      await mgr.stopService("web");
      expect(commands).toEqual(["stop"]);
      await mgr.stop();
    });

    it("does not stop what a newer start runs, when an earlier stop still has to look", async () => {
      let release!: (names: string) => void;
      let looking = false;
      const { mgr, commands, start } = setupRestarts(`${RESTARTS}    pre_stop: [{ command: ["true"] }]\n`, {
        firewallPolicy: "open",
        composeQuery: (args) => {
          if (!args.includes("status=restarting")) return Promise.resolve("");
          looking = true;
          return new Promise((resolve) => { release = resolve; });
        },
      });
      await start();
      const stopping = mgr.stopService("web");
      await vi.waitFor(() => expect(looking).toBe(true));
      await mgr.startService("web");
      release("web\n");
      await stopping;
      expect(commands).toEqual(["stop", "up"]);
      expect(mgr.getService("web")?.status).not.toBe("stopped");
      const stopped = mgr.stop();
      release("");
      await stopped;
    });

    it("drops a retry of ShipIt's that waits from before the policy", async () => {
      vi.useFakeTimers();
      const { mgr, commands, exit, start } = setupRestarts(`${RESTARTS}    x-shipit-depends-on-install: false\n`);
      await start();
      mgr.setInstallRunning(true);
      mgr.applyServiceExit("web", { containerId: "c0", exitCode: 1 });
      exit(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(commands).toEqual([]);
      await mgr.stop();
    });

    it("ends as crashed, not as stopped, when a dependent started it again after a Stop", async () => {
      const { mgr, list, web, exit, start } = setupRestarts(
        `${RESTARTS}  app:\n    image: node:20\n    user: "1001:1001"\n    depends_on: [web]\n    x-shipit-preview: manual\n`,
      );
      await start();
      await mgr.stopService("web");
      await mgr.startService("app");
      exit(3);
      await mgr.refreshServices(list("exited", { exitCode: 3 }));
      expect(web()).toEqual({ status: "error", error: "Exited with code 3" });
      await mgr.stop();
    });
  });

  describe("an open firewall policy (docs/319-api-reach-through-host)", () => {
    function openManager(dir: string, internal: boolean[] = []) {
      return testServiceManager({
        sessionId: "test-session",
        workspaceDir: dir,
        serviceEnvDir: serviceEnvOf(dir),
        composeConfig: { file: "docker-compose.yml", dockerSocket: false },
        composeRunner: async () => undefined,
        composeQuery: emptyComposeQuery,
        pollIntervalMs: 0,
        containServicesFn: async () => undefined,
        firewallPolicy: "open",
        ensureSessionNetworkModeFn: async (value) => { internal.push(value); },
      });
    }

    it("isolates the services without the contained-only checks and settings", async () => {
      const dir = setup();
      writeCompose(dir, "services:\n  web:\n    image: node:20\n    user: \"0\"\n    x-shipit-preview: manual\n");
      const internal: boolean[] = [];
      const mgr = openManager(dir, internal);
      await mgr.start();
      await mgr.startService("web");
      const override = recordedOverride(dir, "web");
      expect(internal).toEqual([true]);
      expect(override).toContain("internal: true");
      expect(override).toContain("restart: no");
      expect(override).not.toContain("SETUID");
      await mgr.stop();
    });

    it("refuses a service that adds NET_ADMIN", async () => {
      const dir = setup();
      writeCompose(dir, "services:\n  web:\n    image: node:20\n    cap_add: [NET_ADMIN]\n    x-shipit-preview: manual\n");
      const mgr = openManager(dir);
      await mgr.start();
      await expect(mgr.startService("web")).rejects.toThrow("NET_ADMIN could remove that");
      await mgr.stop();
    });

    it("reports a change of policy alone as a containment change", () => {
      const dir = setup();
      writeCompose(dir, "services:\n  web:\n    image: node:20\n");
      const mgr = openManager(dir);
      const contain = async () => undefined;
      expect(mgr.updateEgressContainment(contain, false, false, undefined, "open")).toBe(false);
      expect(mgr.updateEgressContainment(contain, false, false, undefined, "contained")).toBe(true);
      expect(mgr.updateEgressContainment(contain, false, false)).toBe(false);
    });
  });

  it("rejects invalid compose files during start", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n    privileged: true\n");
    const mgr = createManager(dir);
    await expect(mgr.start()).rejects.toThrow("privileged");
  });

  it("generates override file on start attempt", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");
    const mgr = createManager(dir);
    try { await mgr.start(); } catch { /* expected */ }
    const content = recordedOverride(dir, "web");
    expect(content).toContain("shipit-parent-session: test-session");
    expect(content).toContain("shipit-service-name: web");
  });

  it("classifies services correctly based on ports and x-shipit-preview", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  web:
    image: node:20
    ports: ["5173:5173"]
  db:
    image: postgres:16
    x-shipit-preview: manual
  worker:
    image: node:20
`);
    const mgr = createManager(dir);
    try { await mgr.start(); } catch { /* expected — no docker */ }

    const services = mgr.getServices();
    const web = services.find(s => s.name === "web");
    const db = services.find(s => s.name === "db");
    const worker = services.find(s => s.name === "worker");

    expect(web?.preview).toBe("auto");
    expect(web?.port).toBe(5173);
    expect(db?.preview).toBe("manual");
    expect(worker?.preview).toBe("manual");
  });

  it("allows the ops session proxy socket mount and starts it automatically", async () => {
    const dir = setup();
    writeCompose(dir, OPS_TEMPLATE.files["docker-compose.yml"]!);

    const composeCalls: string[][] = [];
    const composeRunner: ComposeRunner = (args) => {
      composeCalls.push(args);
      return Promise.resolve();
    };
    const composeQuery: ComposeQuery = (args) => {
      if (args[0] === "inspect") {
        return Promise.resolve(JSON.stringify([{
          NetworkSettings: { Networks: { "shipit-session-test-session": { IPAddress: "172.20.0.9" } } },
        }]));
      }
      return Promise.resolve(JSON.stringify({
        Service: "docker-socket-proxy",
        ID: "proxy-container",
        State: "running",
        ExitCode: 0,
      }));
    };

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      opsSession: true,
      pollIntervalMs: 0,
    });

    await mgr.start();

    expect(mgr.getService("docker-socket-proxy")).toMatchObject({
      preview: "auto",
      status: "running",
      dependsOnInstall: false,
    });
    expect(composeCalls.some((args) =>
      args.includes("up") && args.includes("docker-socket-proxy"),
    )).toBe(true);
  });

  it("rejects the ops proxy socket mount for ordinary sessions", async () => {
    const dir = setup();
    writeCompose(dir, OPS_TEMPLATE.files["docker-compose.yml"]!);
    const composeRunner = vi.fn<ComposeRunner>(() => Promise.resolve());
    const mgr = createManager(dir, composeRunner);

    await expect(mgr.start()).rejects.toThrow("server-created ops sessions");
    expect(mgr.getService("docker-socket-proxy")?.status).toBe("error");
    expect(composeRunner.mock.calls.some(([args]) => args.includes("up"))).toBe(false);
  });

  it("reads the socket grant at each start, and the key alone does not grant it", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  tool:\n    image: docker:cli\n    x-shipit-preview: auto\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n");
    let grant: DockerSocketGrant = "not_granted";
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: true },
      composeRunner: fakeComposeRunner,
      dockerSocketGrant: () => grant,
      pollIntervalMs: 0,
    });

    await expect(mgr.start()).rejects.toThrow("project.allowDockerSocket");
    grant = "no_repository";
    await expect(mgr.start()).rejects.toThrow("Docker access");
    grant = "granted";
    try { await mgr.start(); } catch { /* the fake runner fails `up` */ }
    expect(mgr.getService("tool")).toBeDefined();
  });

  it("gives an Open ops session without the grant only the proxy's socket", async () => {
    const dir = setup();
    writeCompose(dir, `${OPS_TEMPLATE.files["docker-compose.yml"]!}
  tool:
    image: docker:cli
    x-shipit-preview: auto
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
`);
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: true },
      composeRunner: fakeComposeRunner,
      opsSession: true,
      pollIntervalMs: 0,
    });

    await expect(mgr.start()).rejects.toThrow("Service `tool`: a Docker socket mount needs the user's permission");
  });

  it("extracts host port from port mapping", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  web:
    image: node:20
    ports: ["8080:80"]
`);
    const mgr = createManager(dir);
    try { await mgr.start(); } catch { /* expected */ }
    const web = mgr.getService("web");
    expect(web?.port).toBe(80);
  });

  it("extracts container port from IP:host:container format", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  web:
    image: node:20
    ports: ["127.0.0.1:5173:5173"]
`);
    const mgr = createManager(dir);
    try { await mgr.start(); } catch { /* expected */ }
    const web = mgr.getService("web");
    expect(web?.port).toBe(5173);
  });

  it("extracts host port from port/protocol format", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  web:
    image: node:20
    ports: ["3000:3000/tcp"]
`);
    const mgr = createManager(dir);
    try { await mgr.start(); } catch { /* expected */ }
    const web = mgr.getService("web");
    expect(web?.port).toBe(3000);
  });

  it("emits service_status events", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");
    const mgr = createManager(dir);

    const events: { name: string; status: string }[] = [];
    mgr.on("service_status", (svc) => {
      events.push({ name: svc.name, status: svc.status });
    });

    try { await mgr.start(); } catch { /* expected */ }

    expect(events.some(e => e.name === "web" && e.status === "error")).toBe(true);
  });

  it("does not run `compose up` when every service is manual", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  dev:
    image: node:22
    ports: ["3000:3000"]
    x-shipit-preview: manual
`);

    const composeCalls: string[][] = [];
    const composeRunner: ComposeRunner = (args) => {
      composeCalls.push(args);
      return Promise.resolve();
    };
    const composeQuery: ComposeQuery = () => Promise.resolve("");

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    await mgr.start();

    expect(mgr.getService("dev")?.preview).toBe("manual");
    expect(mgr.getService("dev")?.status).toBe("stopped");
    expect(mgr.started).toBe(true);

    const upCalls = composeCalls.filter((args) => args.includes("up"));
    expect(upCalls).toHaveLength(0);
  });

  it("joins the orchestrator to the session network when the first manual service starts (all-manual stack)", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  dev:
    image: node:22
    ports: ["3000:3000"]
    x-shipit-preview: manual
`);

    const composeRunner: ComposeRunner = () => Promise.resolve();
    const composeQuery: ComposeQuery = () => Promise.resolve("");
    const networkJoinCalls: string[] = [];

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
      networkJoinFn: (name) => {
        networkJoinCalls.push(name);
        return Promise.resolve();
      },
    });

    await mgr.start();

    const callsAfterStart = networkJoinCalls.length;
    expect(callsAfterStart).toBeGreaterThanOrEqual(1);

    await mgr.startService("dev");

    expect(networkJoinCalls.length).toBeGreaterThan(callsAfterStart);
    expect(networkJoinCalls[networkJoinCalls.length - 1]).toBe(
      "shipit-session-test-session",
    );
  });

  it("re-attaches the session network after ComposeCli recreates it under a stale config hash", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  dev:
    image: node:22
    ports: ["3000:3000"]
    x-shipit-preview: manual
`);

    const network = "shipit-session-test-session";
    const dockerCalls: string[][] = [];
    const networkJoinCalls: string[] = [];
    let ups = 0;
    const composeRunner: ComposeRunner = (args) => {
      if (!args.includes("up")) return Promise.resolve();
      ups += 1;
      if (ups > 1) return Promise.resolve();
      return Promise.reject(new Error(
        `docker compose up failed (exit 1): Error response from daemon: error while removing ` +
        `network: network ${network} id 8f1c has active endpoints`,
      ));
    };
    const composeQuery: ComposeQuery = (args) => {
      dockerCalls.push(args);
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
      networkJoinFn: (name) => { networkJoinCalls.push(name); return Promise.resolve(); },
    });

    await mgr.start();
    networkJoinCalls.length = 0;
    await mgr.startService("dev");

    expect(dockerCalls).toContainEqual(["network", "rm", network]);
    // Once from the recovery's hand-back, once from startService's own join.
    expect(networkJoinCalls).toEqual([network, network]);
    expect(ups).toBe(2);
  });

  describe("session network at stop", () => {
    const SESSION = "test-session";
    const NETWORK = `shipit-session-${SESSION}`;
    const AGENT = "agent-test-session";
    const ORCHESTRATOR = os.hostname();
    const flushStackQueue = () => serializeStackOp(SESSION, async () => {});

    type Hook = () => Promise<void> | void;
    function harness(
      dir: string,
      hooks: { beforeDown?: Hook; duringRead?: Hook; duringBuild?: Hook; beforeUp?: Hook; duringUp?: Hook; duringStop?: Hook } = {},
      service = "image: node:22",
    ) {
      writeCompose(dir, `services:\n  web:\n    ${service}\n    ports: ['3000:3000']\n`);
      const net = fakeNetworkDocker();
      let agentRuns = true;
      const releaseRequests: string[] = [];
      const runs: string[] = [];
      let created = 0;
      let downHeld: Promise<void> | undefined;
      // The stop paths take the manager out of the registry before they stop it.
      const registered = new Set<unknown>();
      // A command that a time limit ends: the process is killed.
      const untilAborted = (signal: AbortSignal | undefined): Promise<void> =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("killed")), { once: true });
        });
      const composeRunner: ComposeRunner = async (args, _cwd, _onOutput, signal) => {
        if (args.includes("up")) {
          runs.push("up");
          // It pulls a missing image first. Then it finds or creates the network, creates its
          // containers, and starts them.
          await hooks.beforeUp?.();
          net.seed(NETWORK);
          await hooks.duringUp?.();
          net.createContainers(NETWORK, ["web-1"]);
          created += 1;
          net.composeStart(["web-1"]);
          runs.push("started");
        }
        if (args.includes("down")) {
          runs.push("down");
          // It removes the containers that it listed when it began.
          const listed = created;
          await hooks.beforeDown?.();
          if (downHeld) await Promise.race([downHeld, untilAborted(signal)]);
          if (listed === created) net.composeDown(NETWORK, ["web-1"]);
        }
        if (args.includes("stop")) {
          // With `-f`, Compose has the service's definition, and runs its `pre_stop` hook.
          runs.push(args.includes("-f") ? "stop" : "stop without its files");
          await hooks.duringStop?.();
        }
      };
      const composeQuery: ComposeQuery = async (args) =>
        (args.includes("status=running") && net.attached(NETWORK).includes("web-1") ? "web\n" : "");
      class Confined extends FakeConfinedCompose {
        override async readProjectFile(file: string): Promise<Buffer> {
          await hooks.duringRead?.();
          return super.readProjectFile(file);
        }
      }
      const joiner = {
        connectToNetwork: async (_sessionId: string, name: string) => {
          if (!agentRuns) throw new Error(`No container found for session ${SESSION}`);
          if (!net.attached(name).includes(AGENT)) await net.docker.getNetwork(name).connect({ Container: AGENT });
        },
        dockerClient: net.docker,
      };
      // Activation builds a manager for each start, as this does.
      const manager = (runner: ComposeRunner = composeRunner) => testServiceManager({
        sessionId: SESSION,
        workspaceDir: dir,
        serviceEnvDir: serviceEnvOf(dir),
        composeConfig: { file: "docker-compose.yml", dockerSocket: false },
        composeRunner: runner,
        fakeConfined: new Confined({
          workspaceDir: dir,
          sessionId: SESSION,
          runner,
          buildRunner: async () => { await hooks.duringBuild?.(); },
        }),
        composeQuery,
        pollIntervalMs: 0,
        networkJoinFn: (name) => joinSessionNetworkEndpoints(joiner, SESSION, name),
        networkReleaseFn: () => {
          releaseRequests.push(SESSION);
          releaseSessionNetworkQueued(net.docker, SESSION, () => registered.size > 0);
        },
        stackOwnedFn: () => registered.size > 0,
      });
      return {
        net,
        manager,
        releaseRequests,
        runs,
        holdDown: (until: Promise<void>) => { downHeld = until; },
        registered,
        destroyAgent: () => { agentRuns = false; net.removeContainer(AGENT); },
        createAgent: () => { agentRuns = true; },
      };
    }

    it("removes the network when the stack stops after the agent container is gone, and a resume gets it back", async () => {
      const h = harness(setup());
      const first = h.manager();
      await first.start();
      expect(h.net.attached(NETWORK)).toEqual([AGENT, ORCHESTRATOR, "web-1"].sort());

      h.destroyAgent();
      await first.stop();
      await flushStackQueue();

      expect(h.net.has(NETWORK)).toBe(false);

      h.createAgent();
      const resumed = h.manager();
      await resumed.start();

      expect(h.net.attached(NETWORK)).toEqual([AGENT, ORCHESTRATOR, "web-1"].sort());
      expect(resumed.getService("web")?.status).not.toBe("error");
    });

    it("keeps the network, and the orchestrator on it, while the agent container is attached", async () => {
      const h = harness(setup());
      const mgr = h.manager();
      await mgr.start();

      await mgr.stop();
      await flushStackQueue();

      expect(h.net.attached(NETWORK)).toEqual([AGENT, ORCHESTRATOR].sort());
    });

    // The manager can start a service outside the stack queue, and refreshSecrets does not join again.
    it("keeps the network of a manager that is still registered when it stops", async () => {
      const h = harness(setup());
      const mgr = h.manager();
      h.registered.add(mgr);
      await mgr.start();
      h.destroyAgent();

      await mgr.stop();
      await flushStackQueue();

      expect(h.net.attached(NETWORK)).toEqual([ORCHESTRATOR]);
    });

    it("does not ask for the release when the down failed", async () => {
      const h = harness(setup());
      const mgr = h.manager((args) =>
        args.includes("down") ? Promise.reject(new Error("daemon unreachable")) : Promise.resolve());

      await mgr.stop();

      expect(h.releaseRequests).toEqual([]);
    });

    // A down that outlasts awaitComposeStop ends while the next start is between finding the
    // network and creating its first container.
    it("lands behind a start that is already in the stack queue, and keeps that start's network", async () => {
      let finishDown: (() => void) | undefined;
      let finishUp: (() => void) | undefined;
      let holdNextUp = false;
      const h = harness(setup(), {
        beforeDown: () => new Promise<void>((resolve) => { finishDown = resolve; }),
        duringUp: () => (holdNextUp ? new Promise<void>((resolve) => { finishUp = resolve; }) : Promise.resolve()),
      });
      const first = h.manager();
      await first.start();
      h.destroyAgent();

      const stopping = first.stop();
      await vi.waitFor(() => expect(finishDown).toBeDefined());
      holdNextUp = true;
      h.createAgent();
      const resumed = h.manager();
      const starting = serializeStackOp(SESSION, () => resumed.start());
      await vi.waitFor(() => expect(finishUp).toBeDefined());

      finishDown?.();
      await stopping;
      expect(h.releaseRequests).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.net.has(NETWORK)).toBe(true);

      finishUp?.();
      await starting;
      await flushStackQueue();

      expect(h.net.attached(NETWORK)).toEqual([AGENT, ORCHESTRATOR, "web-1"].sort());
      expect(resumed.getService("web")?.status).not.toBe("error");
    });

    // Some starts run outside the stack queue, and a stop waits for none of them.
    describe("with a start in flight", () => {
      /** A hook that lets the calls before `arm()` pass, and holds the first one after it. */
      function heldOnce() {
        let armed = false;
        let entered = false;
        let release = (): void => {};
        return {
          hook: (): Promise<void> | void => {
            if (!armed) return;
            armed = false;
            entered = true;
            return new Promise<void>((resolve) => { release = resolve; });
          },
          arm: () => { armed = true; },
          entered: () => vi.waitFor(() => expect(entered).toBe(true)),
          release: () => release(),
        };
      }
      const ups = (h: ReturnType<typeof harness>) => h.runs.filter((run) => run === "up").length;
      const downs = (h: ReturnType<typeof harness>) => h.runs.filter((run) => run === "down").length;

      it("does not run `up` for a start whose build ends after the stack stopped", async () => {
        const build = heldOnce();
        const h = harness(setup(), { duringBuild: build.hook }, "build: .");
        const mgr = h.manager();
        await mgr.start();
        h.destroyAgent();

        build.arm();
        const starting = mgr.startService("web");
        await build.entered();
        await mgr.stop();
        await flushStackQueue();
        expect(h.net.has(NETWORK)).toBe(false);

        build.release();
        await expect(starting).resolves.toBeUndefined();
        await flushStackQueue();

        expect(ups(h)).toBe(1);
        expect(h.net.has(NETWORK)).toBe(false);
        expect(mgr.getService("web")?.status).toBe("stopped");
      });

      it("ends the first start quietly when the stack stopped during its build", async () => {
        const build = heldOnce();
        const h = harness(setup(), { duringBuild: build.hook }, "build: .");
        const mgr = h.manager();
        const events: string[] = [];
        mgr.on("stack_ready", () => events.push("ready"));
        mgr.on("stack_error", () => events.push("error"));

        build.arm();
        const starting = mgr.start();
        await build.entered();
        await mgr.stop();
        build.release();
        await expect(starting).resolves.toBeUndefined();

        expect(ups(h)).toBe(0);
        expect(mgr.started).toBe(false);
        expect(events).toEqual([]);
        expect(mgr.getService("web")?.status).toBe("stopped");
      });

      it("does not run `up` for a first start that the stop overtook before it resolved the project", async () => {
        const read = heldOnce();
        const h = harness(setup(), { duringRead: read.hook });
        const mgr = h.manager();

        read.arm();
        const starting = mgr.start();
        await read.entered();
        await mgr.stop();
        read.release();
        await expect(starting).resolves.toBeUndefined();

        expect(ups(h)).toBe(0);
        expect(mgr.started).toBe(false);
        expect(mgr.getService("web")?.status).toBe("stopped");
      });

      it("ends a first start quietly when every service waits at the install gate", async () => {
        const read = heldOnce();
        const h = harness(setup(), { duringRead: read.hook });
        const mgr = h.manager();
        mgr.setInstallRunning(true);
        const events: string[] = [];
        mgr.on("stack_ready", () => events.push("ready"));

        read.arm();
        const starting = mgr.start();
        await read.entered();
        await mgr.stop();
        read.release();
        await starting;

        expect(mgr.started).toBe(false);
        expect(events).toEqual([]);
        expect(mgr.getService("web")?.status).toBe("stopped");
      });

      it("does not run `up` for a secrets refresh that the stop overtook before it resolved the project", async () => {
        const read = heldOnce();
        const h = harness(setup(), { duringRead: read.hook });
        const mgr = h.manager();
        await mgr.start();

        read.arm();
        const refreshing = mgr.refreshSecrets();
        await read.entered();
        // The stop is held too, so that the refresh still reads the stack as started.
        let finishDown = (): void => {};
        h.holdDown(new Promise<void>((resolve) => { finishDown = resolve; }));
        const stopping = mgr.stop();
        read.release();
        await refreshing;
        finishDown();
        await stopping;

        expect(ups(h)).toBe(1);
      });

      it("does not run `up` for a restart whose stop of the old container ends after the stack stopped", async () => {
        const stop = heldOnce();
        const h = harness(setup(), { duringStop: stop.hook });
        const mgr = h.manager();
        await mgr.start();

        stop.arm();
        const restarting = mgr.restartService("web");
        await stop.entered();
        await mgr.stop();
        stop.release();
        await expect(restarting).resolves.toBeUndefined();

        expect(ups(h)).toBe(1);
      });

      // `start()` clears the disposal flag, so the flag cannot tell an old start from a new one.
      it("does not run the old `up` after the same manager started again", async () => {
        const build = heldOnce();
        const h = harness(setup(), { duringBuild: build.hook }, "build: .");
        const mgr = h.manager();
        h.registered.add(mgr);
        await mgr.start();

        build.arm();
        const refreshing = mgr.refreshSecrets();
        await build.entered();
        await mgr.stop();
        await mgr.start();
        expect(ups(h)).toBe(2);

        build.release();
        await refreshing;

        expect(ups(h)).toBe(2);
        expect(mgr.getService("web")?.status).not.toBe("error");
      });

      it("takes down what an `up` that was already running created after the stop", async () => {
        const pull = heldOnce();
        const h = harness(setup(), { beforeUp: pull.hook });
        const mgr = h.manager();
        await mgr.start();
        h.destroyAgent();

        pull.arm();
        const refreshing = mgr.refreshSecrets();
        await pull.entered();
        await mgr.stop();
        await flushStackQueue();
        expect(h.net.has(NETWORK)).toBe(false);

        pull.release();
        await refreshing;

        await vi.waitFor(() => expect(downs(h)).toBe(2));
        await flushStackQueue();
        // Each `down` comes after a stop of the running service from its start's files,
        // which is what runs a `pre_stop` hook.
        expect(h.runs).toEqual(["up", "started", "up", "stop", "down", "started", "stop", "down"]);
        expect(h.net.has(NETWORK)).toBe(false);
      });

      // `down` removes what it listed when it began, and the stop then forgets the starts that ended.
      it("stops a late service from the files of its start when its `up` ended during the first `down`", async () => {
        const pull = heldOnce();
        const h = harness(setup(), { beforeUp: pull.hook });
        const mgr = h.manager();
        await mgr.start();
        h.destroyAgent();
        pull.arm();
        const refreshing = mgr.refreshSecrets();
        await pull.entered();

        let finishDown = (): void => {};
        h.holdDown(new Promise<void>((resolve) => { finishDown = resolve; }));
        const stopping = mgr.stop();
        await vi.waitFor(() => expect(downs(h)).toBe(1));
        pull.release();
        await refreshing;
        finishDown();
        await stopping;

        await vi.waitFor(() => expect(downs(h)).toBe(2));
        await flushStackQueue();
        expect(h.runs).toEqual(["up", "started", "up", "stop", "down", "started", "stop", "down"]);
        expect(h.net.has(NETWORK)).toBe(false);
      });

      // That `down` holds the session's stack queue, which has no timeout of its own.
      it("ends a second `down` that hangs, so that the next start of the session can run", async () => {
        const pull = heldOnce();
        const h = harness(setup(), { beforeUp: pull.hook });
        const mgr = h.manager();
        await mgr.start();
        h.destroyAgent();
        pull.arm();
        const refreshing = mgr.refreshSecrets();
        await pull.entered();
        await mgr.stop();
        await flushStackQueue();

        const limits: AbortController[] = [];
        const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
          limits.push(new AbortController());
          return limits.at(-1)!.signal;
        });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        h.holdDown(new Promise<void>(() => {}));
        pull.release();
        await refreshing;
        await vi.waitFor(() => expect(downs(h)).toBe(2));
        let nextStartRan = false;
        const nextStart = serializeStackOp(SESSION, async () => { nextStartRan = true; });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(nextStartRan).toBe(false);

        expect(timeout.mock.calls.at(-1)).toEqual([DEFAULT_STOP_GRACE_PERIOD_MS + GATED_TEARDOWN_GRACE_MARGIN_MS]);
        limits.at(-1)!.abort();
        await nextStart;

        expect(warn).toHaveBeenCalledWith(expect.stringContaining("down after a late up failed"), "killed");
        timeout.mockRestore();
        warn.mockRestore();
      });

      it("leaves what the late `up` created to a manager that owns the stack by then", async () => {
        const pull = heldOnce();
        const h = harness(setup(), { beforeUp: pull.hook });
        const first = h.manager();
        await first.start();

        pull.arm();
        const refreshing = first.refreshSecrets();
        await pull.entered();
        await first.stop();
        const resumed = h.manager();
        h.registered.add(resumed);
        await serializeStackOp(SESSION, () => resumed.start());

        pull.release();
        await refreshing;
        await new Promise((resolve) => setTimeout(resolve, 20));
        await flushStackQueue();

        expect(downs(h)).toBe(1);
        expect(h.net.attached(NETWORK)).toEqual([AGENT, ORCHESTRATOR, "web-1"].sort());
      });

      it("does not take the stack down again after the same manager started again", async () => {
        const pull = heldOnce();
        const h = harness(setup(), { beforeUp: pull.hook });
        const mgr = h.manager();
        await mgr.start();

        pull.arm();
        const refreshing = mgr.refreshSecrets();
        await pull.entered();
        await mgr.stop();
        await mgr.start();

        pull.release();
        await refreshing;
        await new Promise((resolve) => setTimeout(resolve, 20));
        await flushStackQueue();

        expect(downs(h)).toBe(1);
        expect(h.net.attached(NETWORK)).toEqual([AGENT, ORCHESTRATOR, "web-1"].sort());
      });
    });
  });

  describe("session network join when Compose has not created the network", () => {
    const SESSION = "test-session";
    const NETWORK = `shipit-session-${SESSION}`;
    const MANUAL = "services:\n  dev:\n    image: node:22\n    ports: ['3000:3000']\n    x-shipit-preview: manual\n";
    const AUTO = "services:\n  web:\n    image: node:22\n    ports: ['3000:3000']\n";

    // `up` succeeds and no network appears, which is what a join sees when the network is gone.
    function harness(dir: string, compose: string) {
      writeCompose(dir, compose);
      const net = fakeNetworkDocker();
      const joiner = {
        connectToNetwork: async (_sessionId: string, name: string) => {
          await net.docker.getNetwork(name).connect({ Container: "agent-test-session" });
        },
        dockerClient: net.docker,
      };
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let ups = 0;
      const hooks: { whileStartResolves?: () => void } = {};
      const mgr = testServiceManager({
        sessionId: SESSION,
        workspaceDir: dir,
        serviceEnvDir: serviceEnvOf(dir),
        composeConfig: { file: "docker-compose.yml", dockerSocket: false },
        composeRunner: (args) => {
          if (args.includes("up")) ups += 1;
          return Promise.resolve();
        },
        composeQuery: emptyComposeQuery,
        pollIntervalMs: 0,
        resolveWorkspaceDevice: () => {
          hooks.whileStartResolves?.();
          return Promise.resolve(dir);
        },
        networkJoinFn: (name, opts) => joinSessionNetworkEndpoints(joiner, SESSION, name, opts),
      });
      const joinWarnings = () =>
        warn.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes(NETWORK));
      return { mgr, net, warn, joinWarnings, hooks, ups: () => ups };
    }

    function stopWhileStartResolves(h: ReturnType<typeof harness>, name: string): () => Promise<void> {
      let stopped: Promise<void> | undefined;
      h.hooks.whileStartResolves = () => { stopped ??= h.mgr.stopService(name); };
      return async () => { await stopped; };
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("does not warn when an all-manual stack starts", async () => {
      const h = harness(setup(), MANUAL);

      await h.mgr.start();

      expect(h.net.calls).toContain(`connect:${NETWORK}:${os.hostname()}`);
      expect(h.joinWarnings()).toEqual([]);
    });

    it("does not warn while the install gate holds every auto service", async () => {
      const h = harness(setup(), AUTO);
      h.mgr.setInstallRunning(true);

      await h.mgr.start();

      expect(h.joinWarnings()).toEqual([]);
    });

    it("does not warn when a Stop cancels start()'s only up", async () => {
      const h = harness(setup(), AUTO);
      const stopSettled = stopWhileStartResolves(h, "web");

      await h.mgr.start();
      await stopSettled();

      expect(h.ups()).toBe(0);
      expect(h.joinWarnings()).toEqual([]);
    });

    it("does not warn when a Stop cancels the gated batch's only up", async () => {
      const h = harness(setup(), AUTO);
      h.mgr.setInstallRunning(true);
      await h.mgr.start();
      const stopSettled = stopWhileStartResolves(h, "web");
      const callsBefore = h.net.calls.length;

      h.mgr.setInstallRunning(false);
      await serializeStackOp(SESSION, async () => {});
      await stopSettled();

      expect(h.net.calls.slice(callsBefore)).toEqual(expect.arrayContaining([
        `connect:${NETWORK}:agent-test-session`,
        `connect:${NETWORK}:${os.hostname()}`,
      ]));
      expect(h.ups()).toBe(0);
      expect(h.joinWarnings()).toEqual([]);
    });

    it("still joins on a reconcile that finds a manual service running", async () => {
      const h = harness(setup(), MANUAL);
      await h.mgr.start();
      h.net.seed(NETWORK, ["dev-1"]);

      await h.mgr.reconcile();

      expect(h.net.attached(NETWORK)).toEqual(["agent-test-session", os.hostname(), "dev-1"].sort());
    });

    it("warns on both endpoints when the network is missing after start() brought a service up", async () => {
      const h = harness(setup(), AUTO);

      await h.mgr.start();

      expect(h.joinWarnings()).toEqual([
        expect.stringContaining("Failed to connect orchestrator to"),
        expect.stringContaining("joinSessionNetwork failed:"),
      ]);
    });

    it("warns on both endpoints when the network is missing after the gated batch brought a service up", async () => {
      const h = harness(setup(), AUTO);
      h.mgr.setInstallRunning(true);
      await h.mgr.start();

      h.mgr.setInstallRunning(false);
      await serializeStackOp(SESSION, async () => {});

      expect(h.ups()).toBe(1);
      expect(h.joinWarnings()).toEqual([
        expect.stringContaining("Failed to connect orchestrator to"),
        expect.stringContaining("joinSessionNetwork failed:"),
      ]);
    });

    it("warns on both endpoints when the network is missing after a manual service started", async () => {
      const h = harness(setup(), MANUAL);
      await h.mgr.start();
      h.warn.mockClear();

      await h.mgr.startService("dev");

      expect(h.joinWarnings()).toEqual([
        expect.stringContaining("Failed to connect orchestrator to"),
        expect.stringContaining("joinSessionNetwork failed:"),
      ]);
    });
  });

  it("throws for unknown service in startService", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n");
    const mgr = createManager(dir);
    await expect(mgr.startService("nonexistent")).rejects.toThrow("Unknown service");
  });

  it("throws for unknown service in stopService", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n");
    const mgr = createManager(dir);
    await expect(mgr.stopService("nonexistent")).rejects.toThrow("Unknown service");
  });

  it("throws for unknown service in restartService", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n");
    const mgr = createManager(dir);
    await expect(mgr.restartService("nonexistent")).rejects.toThrow("Unknown service");
  });

  it("names the failed project-file read, not an unknown service, and registers the services once a read works", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    x-shipit-preview: manual\n");
    const confined = new FakeConfinedCompose({ workspaceDir: dir, sessionId: "test-session" });
    const helperFailure = "ShipIt could not start its Compose helper container for `read` (exit 125): "
      + "docker: Error response from daemon: No such image: sha256:gone";
    vi.spyOn(confined, "readProjectFile").mockRejectedValueOnce(new ComposeHelperError(helperFailure, "start"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner: () => Promise.resolve(),
      composeQuery: emptyComposeQuery,
      pollIntervalMs: 0,
      confinedCompose: confined,
    });

    await expect(mgr.start()).rejects.toThrow(helperFailure);
    expect(mgr.getServices()).toEqual([]);
    for (const action of [mgr.startService, mgr.stopService, mgr.restartService]) {
      const err = await action.call(mgr, "web").catch((e: unknown) => e);
      expect((err as Error).message).toBe(
        `ShipIt has no service "web", and its last read of this session's Compose file failed: ${helperFailure}`,
      );
    }

    await mgr.reconcile();
    expect(mgr.getService("web")).toBeDefined();
    expect(mgr.projectComposeFailure).toBeNull();
    await expect(mgr.startService("nonexistent")).rejects.toThrow("Unknown service: nonexistent");
  });

  it("registers an 'error' listener on the log follower so a failed docker exec can't crash the process", () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");
    const mgr = createManager(dir);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    mgr.streamLogs("web");
    const logProcesses = (mgr as unknown as { logProcesses: Map<string, ChildProcess> }).logProcesses;
    const proc = logProcesses.get("web");
    expect(proc).toBeDefined();
    expect(proc!.listenerCount("error")).toBeGreaterThan(0);

    expect(() => proc!.emit("error", new Error("spawn docker ENOENT"))).not.toThrow();
    // `close` always follows a spawn error and owns the removal, so that it can also re-arm the
    // follower — removing the entry here would make its identity guard skip that (docs/332).
    expect(logProcesses.has("web")).toBe(true);
    proc!.emit("close");
    expect(logProcesses.has("web")).toBe(false);

    warn.mockRestore();
  });
});

describe("ServiceManager lifecycle (mocked docker)", () => {
  let tmpDir: string;

  function setup() {
    tmpDir = makeSessionDir("service-mgr-lc-");
    return path.join(tmpDir, SESSION_WORKSPACE_SUBDIR);
  }

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeCompose(dir: string, content: string): void {
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), content);
  }

  function createMockedManager(
    dir: string,
    queryResponses: Record<string, string> = {},
  ) {
    const composeRunner: ComposeRunner = () => Promise.resolve();
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      return Promise.resolve(queryResponses[key] ?? "");
    };
    return testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });
  }

  it("full start lifecycle emits stack_ready", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");

    const psOutput = JSON.stringify({
      Service: "web", ID: "abc123", State: "running", ExitCode: 0,
    });
    const inspectOutput = JSON.stringify([{
      NetworkSettings: {
        Networks: { "shipit-session-test-session": { IPAddress: "172.20.0.2" } },
      },
    }]);

    const mgr = createMockedManager(dir, { ps: psOutput, inspect: inspectOutput });
    let stackReady = false;
    mgr.on("stack_ready", () => { stackReady = true; });

    await mgr.start();

    expect(mgr.started).toBe(true);
    expect(stackReady).toBe(true);
    const web = mgr.getService("web");
    expect(web?.status).toBe("running");
    expect(web?.containerIp).toBe("172.20.0.2");
  });

  it("getServices derives an agent-reachable url for running services with a known IP+port (GH #1509)", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");

    const psOutput = JSON.stringify({
      Service: "web", ID: "abc123", State: "running", ExitCode: 0,
    });
    const inspectOutput = JSON.stringify([{
      NetworkSettings: {
        Networks: { "shipit-session-test-session": { IPAddress: "172.20.0.2" } },
      },
    }]);

    const mgr = createMockedManager(dir, { ps: psOutput, inspect: inspectOutput });
    await mgr.start();

    const running = mgr.getServices().find((s) => s.name === "web");
    expect(running?.url).toBe("http://172.20.0.2:5173/");

    expect(mgr.getService("web")).not.toHaveProperty("url");
  });

  it("getServices omits url when a service has a port but no detected IP (GH #1509)", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");

    const mgr = createMockedManager(dir, {});
    try { await mgr.start(); } catch { /* no real docker — registration is enough */ }

    const web = mgr.getServices().find((s) => s.name === "web");
    expect(web?.port).toBe(5173);
    expect(web?.status).not.toBe("running");
    expect(web?.url).toBeUndefined();
  });

  it("pollStatus maps exited with non-zero to error", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");

    const psRunning = JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 });
    const psCrashed = JSON.stringify({ Service: "web", ID: "abc", State: "exited", ExitCode: 1 });
    let psResponse = psRunning;

    const mgr = createMockedManager(dir, {
      get ps() { return psResponse; },
      inspect: JSON.stringify([{ NetworkSettings: { Networks: {} } }]),
    });

    await mgr.start();
    expect(mgr.getService("web")?.status).toBe("running");

    psResponse = psCrashed;
    await mgr.reconcile();
    const web = mgr.getService("web");
    expect(web?.status).toBe("error");
  });

  it("stop kills log processes and runs compose down", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");

    const psOutput = JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 });
    const mgr = createMockedManager(dir, {
      ps: psOutput,
      inspect: JSON.stringify([{ NetworkSettings: { Networks: {} } }]),
    });

    await mgr.start();
    expect(mgr.started).toBe(true);

    await mgr.stop();
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("stop({ removeVolumes: true }) appends --volumes to compose down", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");

    const composeCalls: string[][] = [];
    const composeRunner: ComposeRunner = (args) => {
      composeCalls.push(args);
      return Promise.resolve();
    };
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find((a) => a === "ps" || a === "inspect") ?? args[0];
      if (key === "ps") {
        return Promise.resolve(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));
      }
      if (key === "inspect") return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      return Promise.resolve("");
    };
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    await mgr.start();
    composeCalls.length = 0;

    await mgr.stop({ removeVolumes: true });

    const downCall = composeCalls.find((args) => args.includes("down"));
    expect(downCall).toBeDefined();
    expect(downCall).toContain("--remove-orphans");
    expect(downCall).toContain("--volumes");
  });

  it("stop() omits --volumes by default (resumable)", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");

    const composeCalls: string[][] = [];
    const composeRunner: ComposeRunner = (args) => {
      composeCalls.push(args);
      return Promise.resolve();
    };
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find((a) => a === "ps" || a === "inspect") ?? args[0];
      if (key === "ps") {
        return Promise.resolve(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));
      }
      if (key === "inspect") return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      return Promise.resolve("");
    };
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    await mgr.start();
    composeCalls.length = 0;

    await mgr.stop();

    const downCall = composeCalls.find((args) => args.includes("down"));
    expect(downCall).toBeDefined();
    expect(downCall).not.toContain("--volumes");
  });

  it("reconcile clears startError on success", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");

    const psOutput = JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 });
    const mgr = createMockedManager(dir, {
      ps: psOutput,
      inspect: JSON.stringify([{ NetworkSettings: { Networks: {} } }]),
    });

    mgr.startError = "previous error";
    await mgr.start();
    mgr.startError = "stale error";
    await mgr.reconcile();
    expect(mgr.startError).toBeNull();
  });

  describe("projectComposeFailure", () => {
    const PRIVILEGED_WEB = "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n    privileged: true\n";

    it("is null while the compose file parses", async () => {
      const dir = setup();
      writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");
      const mgr = createMockedManager(dir);
      await mgr.start();
      expect(mgr.projectComposeFailure).toBeNull();
    });

    it("records a REFUSED file with the rule's own message", async () => {
      const dir = setup();
      writeCompose(dir, PRIVILEGED_WEB);
      const mgr = createMockedManager(dir);

      await expect(mgr.start()).rejects.toThrow(/privileged/);

      expect(mgr.getService("web")?.status).toBe("error");
      expect(mgr.projectComposeFailure?.kind).toBe("refused");
      expect(mgr.projectComposeFailure?.message).toContain("web");
      expect(mgr.projectComposeFailure?.message).toContain("privileged");
    });

    // Distinct repositories, and the other settings cleared, so one setting cannot stand in for another.
    const IMAGE_SETTINGS: [string, string][] = [
      ["SESSION_WORKER_IMAGE", "test-worker:prod"],
      ["SESSION_WORKER_DOCKER_IMAGE", "test-worker-docker:prod"],
      ["SESSION_EGRESS_SIDECAR_IMAGE", "test-sidecar:prod"],
      [COMPOSE_HELPER_IMAGE_ENV, "test-helper:prod"],
    ];
    it.each(IMAGE_SETTINGS)("refuses a build that would tag the image %s names", async (env, image) => {
      for (const [key] of IMAGE_SETTINGS) vi.stubEnv(key, "");
      vi.stubEnv(env, image);
      try {
        const dir = setup();
        writeCompose(dir, `services:\n  web:\n    image: ${image}\n    build: .\n    ports: ['3000:3000']\n`);
        const mgr = createMockedManager(dir);

        await expect(mgr.start()).rejects.toThrow("is reserved for one of ShipIt's own images");
        expect(mgr.projectComposeFailure?.kind).toBe("refused");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("records a file it could not parse as MALFORMED, not refused", async () => {
      const dir = setup();
      writeCompose(dir, "not-a-compose-file: true\n");
      const mgr = createMockedManager(dir);

      await expect(mgr.start()).rejects.toThrow();
      expect(mgr.projectComposeFailure?.kind).toBe("malformed");
    });

    it("retracts the failure once the file parses again", async () => {
      const dir = setup();
      writeCompose(dir, PRIVILEGED_WEB);
      const mgr = createMockedManager(dir);
      await expect(mgr.start()).rejects.toThrow();
      expect(mgr.projectComposeFailure).not.toBeNull();

      writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");
      await mgr.reconcile();
      expect(mgr.projectComposeFailure).toBeNull();
    });

    it("drops a stale failure when the project stops declaring a compose file", async () => {
      const dir = setup();
      writeCompose(dir, PRIVILEGED_WEB);
      const mgr = createMockedManager(dir);
      await expect(mgr.start()).rejects.toThrow();

      mgr.updateComposeConfig(
        { file: "other-compose.yml", dockerSocket: false },
        { noProjectCompose: true },
      );
      await mgr.reconcile();
      expect(mgr.projectComposeFailure).toBeNull();
    });

    it("drops the failure the moment the compose config changes, before any reconcile", async () => {
      const dir = setup();
      writeCompose(dir, PRIVILEGED_WEB);
      const mgr = createMockedManager(dir);
      await expect(mgr.start()).rejects.toThrow();
      expect(mgr.projectComposeFailure).not.toBeNull();

      mgr.updateComposeConfig({ file: "deploy/compose.yml", dockerSocket: false });
      expect(mgr.projectComposeFailure).toBeNull();
    });

    it("keeps the failure when a reconcile dies before it reaches the parse", async () => {
      const dir = setup();
      writeCompose(dir, PRIVILEGED_WEB);
      let networkCalls = 0;
      const mgr = testServiceManager({
        sessionId: "test-session",
        workspaceDir: dir,
        serviceEnvDir: serviceEnvOf(dir),
        composeConfig: { file: "docker-compose.yml", dockerSocket: false },
        composeRunner: () => Promise.resolve(),
        composeQuery: () => Promise.resolve(""),
        pollIntervalMs: 0,
        ensureSessionNetworkModeFn: () =>
          ++networkCalls > 1 ? Promise.reject(new Error("daemon unreachable")) : Promise.resolve(),
      });

      await expect(mgr.start()).rejects.toThrow(/privileged/);
      const recorded = mgr.projectComposeFailure;
      expect(recorded?.kind).toBe("refused");

      await expect(mgr.reconcile()).rejects.toThrow("daemon unreachable");
      expect(mgr.projectComposeFailure).toEqual(recorded);
    });

    it("retracts the failure when the secrets-status refresh re-reads a fixed file", async () => {
      const dir = setup();
      writeCompose(dir, PRIVILEGED_WEB);
      const mgr = createMockedManager(dir);
      await expect(mgr.start()).rejects.toThrow();
      expect(mgr.projectComposeFailure).not.toBeNull();

      writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");
      await mgr.refreshSecretsStatus();
      expect(mgr.projectComposeFailure).toBeNull();
    });

    it("records a refusal the secrets-status refresh is the first to see", async () => {
      const dir = setup();
      writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");
      const mgr = createMockedManager(dir);
      await mgr.start();
      expect(mgr.projectComposeFailure).toBeNull();

      writeCompose(dir, "include:\n  - other.yml\nservices:\n  web:\n    image: node:20\n");
      await mgr.refreshSecretsStatus();
      expect(mgr.projectComposeFailure?.kind).toBe("refused");
    });

    it("files no reason against a project that declares no compose file at all", async () => {
      const dir = setup();
      const mgr = createMockedManager(dir);
      mgr.updateComposeConfig(
        { file: "docker-compose.yml", dockerSocket: false },
        { noProjectCompose: true },
      );
      await mgr.refreshSecretsStatus();
      expect(mgr.projectComposeFailure).toBeNull();
    });
  });

  it("getLogBuffer returns empty string for unknown service", () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n");
    const mgr = createMockedManager(dir);
    expect(mgr.getLogBuffer("nonexistent")).toBe("");
  });

  // #3419: a containment pass of the session can hold a container paused while `up` starts it.
  it.each([
    ["retries up once after containment settles", "Error response from daemon: cannot start a paused container, try unpause instead", ["stop", "up", "up"], "running"],
    ["does not retry any other failure of up", "Error response from daemon: port is already allocated", ["stop", "up"], "error"],
    ["retries up when containment never settles, after the deadline", "Error response from daemon: cannot start a paused container, try unpause instead", ["stop", "up", "up"], "running", true],
  ])("restartService %s", async (_title, upError, expected, status, hung = false) => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");
    const commands: string[] = [];
    let failNextUp = false;
    const composeRunner: ComposeRunner = (args) => {
      const subcommand = args.find(a => a === "up" || a === "stop" || a === "down");
      if (subcommand) commands.push(subcommand);
      if (subcommand === "up" && failNextUp) {
        failNextUp = false;
        return Promise.reject(new Error(`docker compose up failed (exit 1): ${upError}`));
      }
      return Promise.resolve();
    };
    const psOutput = JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 });
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") return Promise.resolve(psOutput);
      if (key === "inspect") return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      return Promise.resolve("");
    };
    const containmentSettledFn = vi.fn(() => (hung ? new Promise<void>(() => {}) : Promise.resolve()));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      containmentSettledFn,
      pollIntervalMs: 0,
    });
    await mgr.start();
    commands.length = 0;
    failNextUp = true;

    if (hung) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const restarting = mgr.restartService("web").catch(() => {});
      if (hung) {
        while (containmentSettledFn.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(CONTAINMENT_SETTLE_TIMEOUT_MS);
      }
      await restarting;
    } finally {
      vi.useRealTimers();
    }

    expect(commands).toEqual(expected);
    expect(containmentSettledFn).toHaveBeenCalledTimes(expected.length - 2);
    expect(mgr.getService("web")?.status).toBe(status);
    await mgr.stop();
  });

  it("restartService stops then starts a service", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n");

    const psOutput = JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 });
    const commands: string[] = [];
    const composeRunner: ComposeRunner = (args) => {
      const subcommand = args.find(a => a === "up" || a === "stop" || a === "down");
      if (subcommand) commands.push(subcommand);
      return Promise.resolve();
    };
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") return Promise.resolve(psOutput);
      if (key === "inspect") return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      return Promise.resolve("");
    };
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    await mgr.start();
    commands.length = 0;

    await mgr.restartService("web");

    expect(commands).toEqual(["stop", "up"]);
    expect(mgr.getService("web")?.status).toBe("running");
  });

  it("resolvePreviewTarget returns IP for matching service", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");

    const psOutput = JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 });
    const mgr = createMockedManager(dir, {
      ps: psOutput,
      inspect: JSON.stringify([{
        NetworkSettings: { Networks: { "shipit-session-test-session": { IPAddress: "172.20.0.5" } } },
      }]),
    });

    await mgr.start();
    expect(mgr.resolvePreviewTarget(5173)).toEqual({ containerIp: "172.20.0.5", port: 5173 });
    expect(mgr.resolvePreviewTarget(9999)).toBeUndefined();
  });
});

describe("ServiceManager secret injection", () => {
  let tmpDir: string;

  function setup() {
    tmpDir = makeSessionDir("service-mgr-secrets-");
    return path.join(tmpDir, SESSION_WORKSPACE_SUBDIR);
  }

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeCompose(dir: string, content: string): void {
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), content);
  }

  it("writes per-service env files when x-shipit-secrets is declared", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  web:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - STRIPE_KEY
  api:
    image: node:20
    x-shipit-secrets:
      - DATABASE_URL
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      secretsLoader: async () => ({ STRIPE_KEY: "sk_test_123", DATABASE_URL: "postgres://x" }),
      pollIntervalMs: 0,
    });

    try { await mgr.start(); } catch { /* expected — no docker */ }

    const webEnv = fs.readFileSync(serviceEnvFile(dir, "test-session", "web"), "utf-8");
    const apiEnv = fs.readFileSync(serviceEnvFile(dir, "test-session", "api"), "utf-8");
    expect(webEnv).toContain('STRIPE_KEY="sk_test_123"');
    expect(apiEnv).toContain('DATABASE_URL="postgres://x"');

    expect(fs.existsSync(path.join(dir, ".shipit"))).toBe(false);

    expect(webEnv).not.toContain("DATABASE_URL");
    expect(apiEnv).not.toContain("STRIPE_KEY");
  });

  it("skips env files for services that don't declare secrets", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  web:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - STRIPE_KEY
  db:
    image: postgres:16
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      secretsLoader: async () => ({ STRIPE_KEY: "sk" }),
      pollIntervalMs: 0,
    });

    try { await mgr.start(); } catch { /* expected */ }

    expect(fs.existsSync(serviceEnvFile(dir, "test-session", "web"))).toBe(true);
    expect(fs.existsSync(serviceEnvFile(dir, "test-session", "db"))).toBe(false);
  });

  it("writes an env file without values when no secretsLoader is provided", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  web:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - STRIPE_KEY
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      pollIntervalMs: 0,
    });

    try { await mgr.start(); } catch { /* expected */ }

    const webEnv = fs.readFileSync(serviceEnvFile(dir, "test-session", "web"), "utf-8");
    expect(webEnv).not.toContain("STRIPE_KEY=");
    expect(webEnv).toContain("# Generated by ShipIt");
  });

  it("refreshSecrets rewrites env files with new values", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - DATABASE_URL
`);
    let secrets: Record<string, string> = { DATABASE_URL: "postgres://old" };
    const composeRunner: ComposeRunner = () => Promise.resolve();
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") {
        return Promise.resolve(JSON.stringify({
          Service: "api", ID: "abc", State: "running", ExitCode: 0,
        }));
      }
      if (key === "inspect") return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      return Promise.resolve("");
    };
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      secretsLoader: async () => ({ ...secrets }),
      pollIntervalMs: 0,
    });

    await mgr.start();
    expect(fs.readFileSync(serviceEnvFile(dir, "test-session", "api"), "utf-8"))
      .toContain('DATABASE_URL="postgres://old"');

    secrets = { DATABASE_URL: "postgres://new" };
    await mgr.refreshSecrets();
    expect(fs.readFileSync(serviceEnvFile(dir, "test-session", "api"), "utf-8"))
      .toContain('DATABASE_URL="postgres://new"');
  });

  it("refreshSecrets rewrites secrets without starting an all-manual stack", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  worker:
    image: node:20
    x-shipit-preview: manual
    x-shipit-secrets:
      - API_KEY
`);
    let secret = "old";
    const composeRunner = vi.fn<ComposeRunner>(() => Promise.resolve());
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery: emptyComposeQuery,
      secretsLoader: async () => ({ API_KEY: secret }),
      pollIntervalMs: 0,
    });

    await mgr.start();
    secret = "new";
    await mgr.refreshSecrets();

    expect(fs.readFileSync(serviceEnvFile(dir, "test-session", "worker"), "utf-8"))
      .toContain('API_KEY="new"');
    expect(composeRunner.mock.calls.some(([args]) => args.includes("up"))).toBe(false);
  });

  it("refreshSecrets restarts only auto services in a mixed stack", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - API_KEY
  worker:
    image: node:20
    x-shipit-preview: manual
    x-shipit-secrets:
      - API_KEY
`);
    const composeRunner = vi.fn<ComposeRunner>(() => Promise.resolve());
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery: emptyComposeQuery,
      secretsLoader: async () => ({ API_KEY: "value" }),
      pollIntervalMs: 0,
    });

    await mgr.start();
    composeRunner.mockClear();
    await mgr.refreshSecrets();

    const upCall = composeRunner.mock.calls.find(([args]) => args.includes("up"));
    expect(upCall?.[0]).toContain("api");
    expect(upCall?.[0]).not.toContain("worker");
  });

  it("override file references env_file for services with secrets", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - DATABASE_URL
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      secretsLoader: async () => ({ DATABASE_URL: "postgres://x" }),
      pollIntervalMs: 0,
    });

    try { await mgr.start(); } catch { /* expected */ }

    const override = recordedOverride(dir, "api");
    expect(override).toContain("env_file:");
    expect(override).toContain(serviceEnvFile(dir, "test-session", "api"));
    expect(override).not.toContain(".shipit/.env.api");
  });

  it("getSecretsSnapshot declares the union across services", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  web:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - STRIPE_KEY
  api:
    image: node:20
    x-shipit-secrets:
      - DATABASE_URL
      - STRIPE_KEY
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      secretsLoader: async () => ({}),
      pollIntervalMs: 0,
    });

    try { await mgr.start(); } catch { /* expected */ }

    expect(mgr.getSecretsSnapshot().declared.map((d) => d.name)).toEqual(["DATABASE_URL", "STRIPE_KEY"]);
  });

  it("writes the state dir's .env.agent for `agent: true` declarations", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - name: DATABASE_URL
        agent: true
      - STRIPE_KEY
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      secretsLoader: async () => ({ DATABASE_URL: "postgres://x", STRIPE_KEY: "sk" }),
      pollIntervalMs: 0,
    });

    try { await mgr.start(); } catch { /* expected */ }

    expect(fs.existsSync(path.join(stateOf(dir), ".env.agent"))).toBe(true);
    const agentEnv = fs.readFileSync(path.join(stateOf(dir), ".env.agent"), "utf-8");
    expect(agentEnv).toContain('DATABASE_URL="postgres://x"');
    expect(agentEnv).not.toContain("STRIPE_KEY");

    const snap = mgr.getSecretsSnapshot();
    expect(snap.agentNames).toEqual(["DATABASE_URL"]);
    expect(snap.agentValues).toEqual({ DATABASE_URL: "postgres://x" });
  });

  it("keeps the reason a secret was refused in the service's log history (planning#624)", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - DATABASE_URL
`);
    const stored: { channel: string; text: string }[] = [];
    const logStore = {
      hasChannel: () => false,
      append: (_sid: string, channel: string, text: string) => { stored.push({ channel, text }); },
      snapshotText: () => "",
    } as unknown as ConstructorParameters<typeof ServiceManager>[0]["logStore"];
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: () => Promise.reject(new Error("no docker")),
      secretsLoader: async () => ({ DATABASE_URL: "postgres://a\0b" }),
      pollIntervalMs: 0,
      logStore,
    });

    try { await mgr.start(); } catch { /* expected */ }

    const reason = /\[shipit\] service "api": secret "DATABASE_URL" was not passed .* NUL character/;
    expect(stored.find((s) => reason.test(s.text))?.channel).toBe("service:api");
    expect(mgr.getLogBuffer("api")).toMatch(reason);
  });

  it("removes the state dir's .env.agent when no agent: true declarations remain", async () => {
    const dir = setup();
    fs.mkdirSync(stateOf(dir), { recursive: true });
    fs.writeFileSync(path.join(stateOf(dir), ".env.agent"), "OLD=1\n");

    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - STRIPE_KEY
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      secretsLoader: async () => ({ STRIPE_KEY: "sk" }),
      pollIntervalMs: 0,
    });

    try { await mgr.start(); } catch { /* expected */ }

    expect(fs.existsSync(path.join(stateOf(dir), ".env.agent"))).toBe(false);
  });

  it("Docker-secrets mode writes per-secret files outside the workspace and skips env_file", async () => {
    const dir = setup();
    const secretsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "isolated-secrets-root-"));
    const entrypointPath = path.join(secretsRoot, "secrets-entrypoint.sh");
    fs.writeFileSync(entrypointPath, "#!/bin/sh\nexec \"$@\"\n", { mode: 0o755 });
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - DATABASE_URL
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      secretsLoader: async () => ({ DATABASE_URL: "postgres://x" }),
      pollIntervalMs: 0,
      dockerSecretsConfig: {
        internalDir: secretsRoot,
        entrypointSourcePath: entrypointPath,
      },
    });

    try { await mgr.start(); } catch { /* expected */ }

    const secretFile = path.join(secretsRoot, "test-session", "DATABASE_URL");
    expect(fs.existsSync(secretFile)).toBe(true);
    expect(fs.readFileSync(secretFile, "utf-8")).toBe("postgres://x");

    expect(fs.existsSync(path.join(dir, ".shipit/.env.api"))).toBe(false);

    const stagedWrapper = path.join(secretsRoot, "_entrypoint", "secrets-entrypoint.sh");
    expect(fs.existsSync(stagedWrapper)).toBe(true);
    expect(fs.statSync(stagedWrapper).mode & 0o777).toBe(0o755);
    expect(fs.existsSync(path.join(dir, ".shipit/secrets-entrypoint.sh"))).toBe(false);

    const override = recordedOverride(dir, "api");
    expect(override).toContain("shipit-DATABASE_URL");
    expect(override).toContain("/shipit/secrets-entrypoint.sh");
    expect(override).toContain(stagedWrapper);
    expect(override).not.toContain("env_file");

    fs.rmSync(secretsRoot, { recursive: true, force: true });
  });

  it("Docker-secrets mode writes nothing into the clone", async () => {
    const dir = setup();
    const secretsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "isolated-secrets-root-"));
    const entrypointPath = path.join(secretsRoot, "baked-secrets-entrypoint.sh");
    fs.writeFileSync(entrypointPath, "#!/bin/sh\nexec \"$@\"\n", { mode: 0o755 });
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - DATABASE_URL
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      secretsLoader: async () => ({ DATABASE_URL: "postgres://x" }),
      pollIntervalMs: 0,
      dockerSecretsConfig: {
        internalDir: secretsRoot,
        entrypointSourcePath: entrypointPath,
      },
    });

    try { await mgr.start(); } catch { /* expected */ }

    expect(fs.readdirSync(dir).sort()).toEqual(["docker-compose.yml"]);

    const override = recordedOverride(dir, "api");
    expect(override).toContain(path.join(secretsRoot, "_entrypoint", "secrets-entrypoint.sh"));

    fs.rmSync(secretsRoot, { recursive: true, force: true });
  });

  it("Docker-secrets mode maps the staged wrapper through hostDir", async () => {
    const dir = setup();
    const secretsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "isolated-secrets-root-"));
    const entrypointPath = path.join(secretsRoot, "baked-secrets-entrypoint.sh");
    fs.writeFileSync(entrypointPath, "#!/bin/sh\nexec \"$@\"\n", { mode: 0o755 });
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - DATABASE_URL
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      secretsLoader: async () => ({ DATABASE_URL: "postgres://x" }),
      pollIntervalMs: 0,
      dockerSecretsConfig: {
        internalDir: secretsRoot,
        hostDir: "/var/lib/shipit/secrets",
        entrypointSourcePath: entrypointPath,
      },
    });

    try { await mgr.start(); } catch { /* expected */ }

    expect(fs.existsSync(path.join(secretsRoot, "_entrypoint", "secrets-entrypoint.sh"))).toBe(true);
    const override = recordedOverride(dir, "api");
    expect(override).toContain("/var/lib/shipit/secrets/_entrypoint/secrets-entrypoint.sh");
    expect(override).toContain("/var/lib/shipit/secrets/test-session/DATABASE_URL");
    expect(override).not.toContain(secretsRoot);

    fs.rmSync(secretsRoot, { recursive: true, force: true });
  });


  it("Docker-secrets mode removes the internal secrets dir on stop({ removeVolumes: true }) but keeps it otherwise", async () => {
    const dir = setup();
    const secretsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "isolated-secrets-root-"));
    const entrypointPath = path.join(secretsRoot, "secrets-entrypoint.sh");
    fs.writeFileSync(entrypointPath, "#!/bin/sh\nexec \"$@\"\n", { mode: 0o755 });
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - DATABASE_URL
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const make = () => testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      secretsLoader: async () => ({ DATABASE_URL: "postgres://x" }),
      pollIntervalMs: 0,
      dockerSecretsConfig: {
        internalDir: secretsRoot,
        entrypointSourcePath: entrypointPath,
      },
    });
    const sessionDir = path.join(secretsRoot, "test-session");

    const mgr1 = make();
    try { await mgr1.start(); } catch { /* expected */ }
    expect(fs.existsSync(sessionDir)).toBe(true);
    await mgr1.stop();
    expect(fs.existsSync(sessionDir)).toBe(true);

    const mgr2 = make();
    try { await mgr2.start(); } catch { /* expected */ }
    expect(fs.existsSync(sessionDir)).toBe(true);
    await mgr2.stop({ removeVolumes: true });
    expect(fs.existsSync(sessionDir)).toBe(false);

    fs.rmSync(secretsRoot, { recursive: true, force: true });
  });

  it("serviceEnvDir writes service env files outside the workspace and references them in the override", async () => {
    const dir = setup();
    const serviceEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), "service-env-root-"));
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - DATABASE_URL
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      secretsLoader: async () => ({ DATABASE_URL: "postgres://x" }),
      pollIntervalMs: 0,
      serviceEnvDir: serviceEnvRoot,
    });

    try { await mgr.start(); } catch { /* expected — no docker */ }

    const externalEnv = path.join(serviceEnvRoot, "test-session", ".env.api");
    expect(fs.existsSync(externalEnv)).toBe(true);
    expect(fs.readFileSync(externalEnv, "utf-8")).toContain('DATABASE_URL="postgres://x"');

    expect(fs.existsSync(path.join(dir, ".shipit/.env.api"))).toBe(false);

    const override = recordedOverride(dir, "api");
    expect(override).toContain("env_file:");
    expect(override).toContain(externalEnv);
    expect(override).not.toContain(".shipit/.env.api");

    fs.rmSync(serviceEnvRoot, { recursive: true, force: true });
  });

  it("regression: dogfood-style service-only secrets stay out of the workspace (.shipit/.env.dev absent)", async () => {
    const dir = setup();
    const serviceEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), "service-env-root-"));
    writeCompose(dir, `
services:
  dev:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - ANTHROPIC_API_KEY
      - GITHUB_TOKEN
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      secretsLoader: async () => ({ ANTHROPIC_API_KEY: "sk-ant-xxx", GITHUB_TOKEN: "ghp_xxx" }),
      pollIntervalMs: 0,
      serviceEnvDir: serviceEnvRoot,
    });

    try { await mgr.start(); } catch { /* expected */ }

    expect(fs.existsSync(path.join(dir, ".shipit/.env.dev"))).toBe(false);
    expect(fs.existsSync(path.join(stateOf(dir), ".env.agent"))).toBe(false);

    const externalEnv = path.join(serviceEnvRoot, "test-session", ".env.dev");
    const body = fs.readFileSync(externalEnv, "utf-8");
    expect(body).toContain('ANTHROPIC_API_KEY="sk-ant-xxx"');
    expect(body).toContain('GITHUB_TOKEN="ghp_xxx"');

    fs.rmSync(serviceEnvRoot, { recursive: true, force: true });
  });


  it("refreshSecrets in serviceEnvDir mode rewrites the external file and leaves the override's absolute path intact", async () => {
    const dir = setup();
    const serviceEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), "service-env-root-"));
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - DATABASE_URL
`);
    let secrets: Record<string, string> = { DATABASE_URL: "postgres://old" };
    const composeRunner: ComposeRunner = () => Promise.resolve();
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") {
        return Promise.resolve(JSON.stringify({ Service: "api", ID: "abc", State: "running", ExitCode: 0 }));
      }
      if (key === "inspect") return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      return Promise.resolve("");
    };
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      secretsLoader: async () => ({ ...secrets }),
      pollIntervalMs: 0,
      serviceEnvDir: serviceEnvRoot,
    });

    await mgr.start();
    const externalEnv = path.join(serviceEnvRoot, "test-session", ".env.api");
    const overrideBefore = recordedOverride(dir, "api");
    expect(fs.readFileSync(externalEnv, "utf-8")).toContain('DATABASE_URL="postgres://old"');
    expect(overrideBefore).toContain(externalEnv);

    secrets = { DATABASE_URL: "postgres://new" };
    await mgr.refreshSecrets();

    expect(fs.readFileSync(externalEnv, "utf-8")).toContain('DATABASE_URL="postgres://new"');
    const overrideAfter = recordedOverride(dir, "api");
    expect(overrideAfter).toContain(externalEnv);
    expect(fs.existsSync(path.join(dir, ".shipit/.env.api"))).toBe(false);

    fs.rmSync(serviceEnvRoot, { recursive: true, force: true });
  });

  it("removes the external service-env dir on stop({ removeVolumes: true }) but keeps it otherwise", async () => {
    const dir = setup();
    const serviceEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), "service-env-root-"));
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - DATABASE_URL
`);
    const composeRunner: ComposeRunner = () => Promise.resolve();
    const composeQuery: ComposeQuery = () => Promise.resolve("");
    const make = () => testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      secretsLoader: async () => ({ DATABASE_URL: "postgres://x" }),
      pollIntervalMs: 0,
      serviceEnvDir: serviceEnvRoot,
    });
    const sessionDir = path.join(serviceEnvRoot, "test-session");

    const mgr1 = make();
    try { await mgr1.start(); } catch { /* ok */ }
    expect(fs.existsSync(sessionDir)).toBe(true);
    await mgr1.stop();
    expect(fs.existsSync(sessionDir)).toBe(true);

    const mgr2 = make();
    try { await mgr2.start(); } catch { /* ok */ }
    expect(fs.existsSync(sessionDir)).toBe(true);
    await mgr2.stop({ removeVolumes: true });
    expect(fs.existsSync(sessionDir)).toBe(false);

    fs.rmSync(serviceEnvRoot, { recursive: true, force: true });
  });

  it("emits secrets_status with declared + missingRequired + agentNames", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
    x-shipit-secrets:
      - name: DATABASE_URL
        description: Postgres URL
        required: true
        agent: true
      - SENTRY_DSN
`);
    const fakeRunner: ComposeRunner = () => Promise.reject(new Error("no docker"));
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: fakeRunner,
      secretsLoader: async () => ({}),
      pollIntervalMs: 0,
    });

    const events: { declared: { name: string }[]; missingRequired: string[]; agentNames: string[] }[] = [];
    mgr.on("secrets_status", (snap: SecretsStatusInternalSnapshot) => {
      events.push({
        declared: snap.declared.map((d) => ({ name: d.name })),
        missingRequired: snap.missingRequired,
        agentNames: snap.agentNames,
      });
    });

    try { await mgr.start(); } catch { /* expected */ }

    expect(events.length).toBeGreaterThan(0);
    const last = events[events.length - 1];
    expect(last.declared.map((d) => d.name).sort()).toEqual(["DATABASE_URL", "SENTRY_DSN"]);
    expect(last.missingRequired).toEqual(["DATABASE_URL"]);
    expect(last.agentNames).toEqual([]);
  });

  it("refreshSecretsStatus re-publishes plugin needs without touching containers", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  api:
    image: node:20
    ports: ['3000:3000']
`);
    let declarations: PluginCredentialDeclaration[] = [];
    const composeCalls: string[][] = [];
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: (args: string[]) => {
        composeCalls.push(args);
        return Promise.reject(new Error("no docker"));
      },
      secretsLoader: async () => ({}),
      pluginCredentialsLoader: () => declarations,
      pollIntervalMs: 0,
    });

    const snapshots: SecretsStatusInternalSnapshot[] = [];
    mgr.on("secrets_status", (snap: SecretsStatusInternalSnapshot) => snapshots.push(snap));

    try { await mgr.start(); } catch { /* expected — no docker */ }
    expect(snapshots.at(-1)?.plugins).toEqual([]);

    declarations = [{ repo: "art-kit", plugin: "palette", alias: "artk", credentials: [{ name: "FAL_KEY", optional: false }] }];
    const callsBefore = composeCalls.length;
    await mgr.refreshSecretsStatus();

    expect(snapshots.at(-1)?.plugins).toEqual([
      {
        repo: "art-kit",
        plugin: "palette",
        alias: "artk",
        credentials: [{ name: "FAL_KEY", satisfied: false, optional: false }],
      },
    ]);
    expect(composeCalls.length).toBe(callsBefore);
  });

  it("refreshSecretsStatus leaves the snapshot alone when the compose file will not parse", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  api:\n    image: node:20\n");
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeQuery: emptyComposeQuery,
      composeRunner: () => Promise.reject(new Error("no docker")),
      secretsLoader: async () => ({}),
      pluginCredentialsLoader: () => [
        { repo: "art-kit", plugin: "palette", alias: "artk", credentials: [{ name: "FAL_KEY", optional: false }] },
      ],
      pollIntervalMs: 0,
    });

    fs.writeFileSync(path.join(dir, "docker-compose.yml"), "services: [unclosed\n  - broken");
    const seen: SecretsStatusInternalSnapshot[] = [];
    mgr.on("secrets_status", (snap: SecretsStatusInternalSnapshot) => seen.push(snap));
    await mgr.refreshSecretsStatus();
    expect(seen).toEqual([]);
  });
});

describe("ServiceManager install-running retry gate", () => {
  let tmpDir: string;

  function setup() {
    tmpDir = makeSessionDir("service-mgr-install-");
    return path.join(tmpDir, SESSION_WORKSPACE_SUBDIR);
  }

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function writeCompose(dir: string, content: string): void {
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), content);
  }

  function makeManager(dir: string) {
    const composeUpCalls: string[][] = [];
    const composeStopCalls: string[] = [];
    let psResponse = "";
    let oomKilled: boolean | undefined = false;

    const composeRunner: ComposeRunner = (args) => {
      const upIdx = args.indexOf("up");
      if (upIdx >= 0) {
        composeUpCalls.push(args.slice(upIdx));
      }
      const stopIdx = args.indexOf("stop");
      if (stopIdx >= 0) composeStopCalls.push(args.slice(stopIdx + 1).join(" "));
      return Promise.resolve();
    };

    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") return Promise.resolve(psResponse);
      if (key === "inspect") {
        return Promise.resolve(JSON.stringify([{
          ...(oomKilled === undefined ? {} : { State: { OOMKilled: oomKilled } }),
          NetworkSettings: { Networks: {} },
        }]));
      }
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    return {
      mgr,
      composeUpCalls,
      composeStopCalls,
      setPsResponse: (s: string) => { psResponse = s; },
      setOomKilled: (v: boolean | undefined) => { oomKilled = v; },
    };
  }

  function exitedPs(exitCode = 1): string {
    return JSON.stringify({
      Service: "web", ID: "abc", State: "exited", ExitCode: exitCode,
    });
  }

  function runningPs(): string {
    return JSON.stringify({
      Service: "web", ID: "abc", State: "running", ExitCode: 0,
    });
  }

  it("names the marked WebRTC services, and puts a note into a service's log", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n    x-shipit-webrtc: true\n  db:\n    image: postgres:16\n");
    const { mgr, setPsResponse } = makeManager(dir);
    setPsResponse(runningPs());
    await mgr.start();

    expect(mgr.webrtcServices()).toEqual(["web"]);
    // Before the follower starts, a line in the durable log would suppress the container's first output.
    const db = "db";
    mgr.streamLogs(db);
    (mgr as unknown as { logProcesses: Map<string, ChildProcess> }).logProcesses.get(db)!.emit("close");
    mgr.noteForService(db, "Live video works.");
    expect(mgr.getLogBuffer(db)).toBe("");
    mgr.streamLogs(db);
    expect(mgr.getLogBuffer(db)).toBe("[shipit] Live video works.\n");

    await mgr.stop();
    expect(mgr.webrtcServices()).toEqual([]);
  });

  it("follows the mark also when only the secrets are read again", async () => {
    const dir = setup();
    const compose = (mark: string): void => {
      writeCompose(dir, `services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n${mark}`);
    };
    compose("    x-shipit-webrtc: true\n");
    const { mgr, setPsResponse } = makeManager(dir);
    setPsResponse(runningPs());
    await mgr.start();
    const changed = vi.fn();
    const unregister = registerPreviewRelay(async () => undefined, changed);

    compose("");
    await mgr.refreshSecretsStatus();
    expect(mgr.webrtcServices()).toEqual([]);
    expect(changed).toHaveBeenCalledOnce();

    // No mark holds while the file cannot be read, and it comes back with the same file.
    compose("    x-shipit-webrtc: true\n");
    await mgr.refreshSecretsStatus();
    writeCompose(dir, "services: [");
    await mgr.refreshSecretsStatus();
    expect(mgr.webrtcServices()).toEqual([]);
    compose("    x-shipit-webrtc: true\n");
    await mgr.refreshSecretsStatus();
    expect(mgr.webrtcServices()).toEqual(["web"]);

    unregister();
    await mgr.stop();
  });

  it("keeps the WebRTC mark while a reconcile reads the file, and drops it when the file does", async () => {
    const dir = setup();
    const compose = (mark: string): void => {
      writeCompose(dir, `services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n${mark}`);
    };
    compose("    x-shipit-webrtc: true\n");
    const { mgr, setPsResponse } = makeManager(dir);
    setPsResponse(runningPs());
    await mgr.start();

    compose("");
    const reconciled = mgr.reconcile();
    expect(mgr.getServices()).toEqual([]);
    expect(mgr.webrtcServices()).toEqual(["web"]);
    await reconciled;
    expect(mgr.webrtcServices()).toEqual([]);

    await mgr.stop();
  });

  it("retries while install is running instead of marking error", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n    x-shipit-depends-on-install: false\n");
    const { mgr, setPsResponse } = makeManager(dir);

    setPsResponse(exitedPs(1));
    mgr.setInstallRunning(true);

    await mgr.start();

    const web = mgr.getService("web");
    expect(web?.status).toBe("starting");
    expect(web?.error).toBeUndefined();

    // Cancel the real retry timer before later tests switch to fake timers.
    await mgr.stop();
  });

  it("marks error when install has already finished", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, setPsResponse } = makeManager(dir);

    setPsResponse(exitedPs(1));
    await mgr.start();

    const web = mgr.getService("web");
    expect(web?.status).toBe("error");
    expect(web?.error).toContain("Exited with code 1");
  });

  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      await new Promise<void>((r) => setImmediate(r));
    }
  }

  it("restarts errored services when install finishes", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, composeUpCalls, setPsResponse } = makeManager(dir);

    setPsResponse(exitedPs(1));
    await mgr.start();
    expect(mgr.getService("web")?.status).toBe("error");

    const upCallsBeforeFlush = composeUpCalls.length;

    mgr.setInstallRunning(true);
    setPsResponse(runningPs());
    mgr.setInstallRunning(false);

    await flushMicrotasks();

    expect(composeUpCalls.length).toBeGreaterThan(upCallsBeforeFlush);
    expect(mgr.getService("web")?.status).toBe("running");
  });

  it("backoff retry restarts the service via composeUpService", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n    x-shipit-depends-on-install: false\n");
    const { mgr, composeUpCalls, setPsResponse } = makeManager(dir);

    setPsResponse(exitedPs(1));
    mgr.setInstallRunning(true);
    await mgr.start();
    expect(mgr.getService("web")?.status).toBe("starting");

    const upCallsBefore = composeUpCalls.length;

    setPsResponse(runningPs());
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.runAllTimersAsync();

    expect(composeUpCalls.length).toBeGreaterThan(upCallsBefore);
    expect(mgr.getService("web")?.status).toBe("running");
  });

  it("does not retry manual services even while install is running", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  web:
    image: postgres:16
    x-shipit-preview: manual
`);
    const { mgr, setPsResponse } = makeManager(dir);

    expect(mgr.installRunning).toBe(false);
    mgr.setInstallRunning(true);
    expect(mgr.installRunning).toBe(true);
    mgr.setInstallRunning(false);
    expect(mgr.installRunning).toBe(false);

    setPsResponse("");
    await mgr.start();
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("setInstallRunning is idempotent — repeating the same value is a no-op", () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr } = makeManager(dir);

    mgr.setInstallRunning(false);
    expect(mgr.installRunning).toBe(false);
    mgr.setInstallRunning(true);
    mgr.setInstallRunning(true);
    expect(mgr.installRunning).toBe(true);
  });

  it("stop() cancels pending retry timers", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n    x-shipit-depends-on-install: false\n");
    const { mgr, composeUpCalls, setPsResponse } = makeManager(dir);

    setPsResponse(exitedPs(1));
    mgr.setInstallRunning(true);
    await mgr.start();
    expect(mgr.getService("web")?.status).toBe("starting");

    const upCallsBefore = composeUpCalls.length;
    await mgr.stop();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(composeUpCalls.length).toBe(upCallsBefore);
  });

  it("auto-retries on OOM (exit 137) after install has finished", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, composeUpCalls, setPsResponse, setOomKilled } = makeManager(dir);

    setPsResponse(exitedPs(137));
    setOomKilled(true);
    await mgr.start();

    expect(mgr.getService("web")?.status).toBe("starting");
    expect(mgr.getService("web")?.error).toBeUndefined();

    const upCallsBefore = composeUpCalls.length;
    setPsResponse(runningPs());
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.runAllTimersAsync();

    expect(composeUpCalls.length).toBeGreaterThan(upCallsBefore);
    expect(mgr.getService("web")?.status).toBe("running");
  });

  it("latches to error after MAX_OOM_AUTO_RETRIES consecutive OOMs", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, setPsResponse, setOomKilled } = makeManager(dir);

    setPsResponse(exitedPs(137));
    setOomKilled(true);
    await mgr.start();
    expect(mgr.getService("web")?.status).toBe("starting");

    for (const delay of [1_000, 2_000, 4_000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await vi.runAllTimersAsync();
    }

    const web = mgr.getService("web");
    expect(web?.status).toBe("error");
    expect(web?.error).toContain("OOMKilled");
    expect(web?.error).toContain("gave up");
  });

  it("does not auto-retry manual services on OOM (user-initiated)", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  worker:
    image: node:20
    x-shipit-preview: manual
`);
    const { mgr, setPsResponse, setOomKilled } = makeManager(dir);

    await mgr.start();
    expect(mgr.getService("worker")?.status).toBe("stopped");

    setPsResponse(JSON.stringify({
      Service: "worker", ID: "abc", State: "exited", ExitCode: 137,
    }));
    setOomKilled(true);
    await mgr.startService("worker");

    const worker = mgr.getService("worker");
    expect(worker?.status).toBe("error");
    expect(worker?.error).toContain("Exited with code 137 (OOMKilled)");
  });

  it("resets OOM counter when user explicitly calls startService", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, setPsResponse, setOomKilled } = makeManager(dir);

    setPsResponse(exitedPs(137));
    setOomKilled(true);
    await mgr.start();
    for (const delay of [1_000, 2_000, 4_000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await vi.runAllTimersAsync();
    }
    expect(mgr.getService("web")?.status).toBe("error");

    await mgr.startService("web");
    expect(mgr.getService("web")?.status).toBe("starting");
  });

  it("does not treat exit 137 as OOM when the daemon reports OOMKilled: false", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n    x-shipit-depends-on-install: false\n");
    const { mgr, composeUpCalls, setPsResponse, setOomKilled } = makeManager(dir);

    setPsResponse(exitedPs(137));
    setOomKilled(false);
    await mgr.start();

    const web = mgr.getService("web");
    expect(web?.status).toBe("error");
    expect(web?.error).toBe("Exited with code 137 (SIGKILL — not an OOM kill)");
    expect(web?.error).not.toContain("memory");

    const upCallsBefore = composeUpCalls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.runAllTimersAsync();
    expect(composeUpCalls.length).toBe(upCallsBefore);
  });

  it("keeps the hedged 137 message when OOMKilled is unknown", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n    x-shipit-depends-on-install: false\n");
    const { mgr, setPsResponse, setOomKilled } = makeManager(dir);

    setPsResponse(exitedPs(137));
    setOomKilled(undefined);
    await mgr.start();

    const web = mgr.getService("web");
    expect(web?.status).toBe("error");
    expect(web?.error).toBe("Exited with code 137 (likely OOMKilled)");
  });

  it("an unconfirmed 137 inside the post-gate window takes the docs/137 recovery path", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, setPsResponse, setOomKilled } = makeManager(dir);

    mgr.setInstallRunning(true);
    await mgr.start();

    setPsResponse(exitedPs(137));
    setOomKilled(false);
    mgr.setInstallRunning(false);
    for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);

    expect(mgr.getService("web")?.status).toBe("starting");

    await vi.runAllTimersAsync();
    const web = mgr.getService("web");
    expect(web?.status).toBe("error");
    expect(web?.error).toBe("Exited with code 137 (SIGKILL — not an OOM kill)");
  });

  it("non-137 exits still latch to error post-install (no auto-retry)", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, setPsResponse } = makeManager(dir);

    setPsResponse(exitedPs(1));
    await mgr.start();
    expect(mgr.getService("web")?.status).toBe("error");
    expect(mgr.getService("web")?.error).toContain("Exited with code 1");
  });

  it("startService recovers from a container-name conflict by removing the squatter and retrying", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  dev:\n    image: node:20\n    x-shipit-preview: manual\n");

    const composeUpCalls: string[][] = [];
    const rmCalls: string[][] = [];
    let firstUpFails = true;

    const composeRunner: ComposeRunner = (args) => {
      const upIdx = args.indexOf("up");
      if (upIdx >= 0) {
        composeUpCalls.push(args.slice(upIdx));
        if (firstUpFails) {
          firstUpFails = false;
          return Promise.reject(new Error(
            `docker compose compose failed (exit 1): Container shipit-test-session-dev-1 Creating ` +
            `\n Container shipit-test-session-dev-1 Error response from daemon: Conflict. ` +
            `The container name "/shipit-test-session-dev-1" is already in use by container ` +
            `"6f943f7b45f75e4b321b707752b26f460155c64e6625243b312da9a3acdb0631". ` +
            `You have to remove (or rename) that container to be able to reuse that name.`,
          ));
        }
      }
      return Promise.resolve();
    };

    const composeQuery: ComposeQuery = (args) => {
      if (args[0] === "rm") {
        rmCalls.push(args.slice());
        return Promise.resolve("");
      }
      if (args.some((a) => a.startsWith("id="))) return Promise.resolve("6f943f7b45f7\t\n");
      if (args.includes("ps") && args.includes("--format")) {
        return Promise.resolve(JSON.stringify({
          Service: "dev", ID: "newid", State: "running", ExitCode: 0,
        }));
      }
      if (args[0] === "ps") return Promise.resolve("");
      if (args.includes("inspect")) {
        return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      }
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    await mgr.start();
    await mgr.startService("dev");

    expect(composeUpCalls.length).toBe(2);
    expect(rmCalls.length).toBe(1);
    expect(rmCalls[0]).toEqual([
      "rm", "-f",
      "6f943f7b45f75e4b321b707752b26f460155c64e6625243b312da9a3acdb0631",
    ]);
    expect(mgr.getService("dev")?.status).toBe("running");
  });

  it("killStaleContainers removes stale compose containers but spares the Tier B resolver + Tier C proxy", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  dev:\n    image: node:20\n    x-shipit-preview: manual\n");

    const rmCalls: string[][] = [];
    const composeRunner: ComposeRunner = () => Promise.resolve();
    const composeQuery: ComposeQuery = (args) => {
      if (args[0] === "rm") {
        rmCalls.push(args.slice());
        return Promise.resolve("");
      }
      if (args[0] === "ps") {
        if (args.some((a) => a.includes("shipit-egress-resolver=test-session"))) return Promise.resolve("resolver-id\n");
        if (args.some((a) => a.includes("shipit-egress-proxy=test-session"))) return Promise.resolve("proxy-id\n");
        if (args.includes("--format")) return Promise.resolve("");
        return Promise.resolve("resolver-id\nproxy-id\nstale-compose-id\n");
      }
      if (args.includes("inspect")) {
        return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      }
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    await mgr.start();

    const sweepRm = rmCalls.find((c) => c.includes("stale-compose-id"));
    expect(sweepRm).toEqual(["rm", "-f", "stale-compose-id"]);
    expect(rmCalls.flat()).not.toContain("proxy-id");
    expect(rmCalls.flat()).not.toContain("resolver-id");
  });

  it("reconcile of a running stack does not sweep its own healthy containers", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  dev:\n    image: node:20\n    x-shipit-preview: manual\n");

    const rmCalls: string[][] = [];
    const composeRunner: ComposeRunner = () => Promise.resolve();
    const composeQuery: ComposeQuery = (args) => {
      if (args[0] === "rm") {
        rmCalls.push(args.slice());
        return Promise.resolve("");
      }
      if (args[0] === "ps") {
        if (args.some((a) => a.includes("shipit-egress-"))) return Promise.resolve("");
        if (args.includes("--format")) return Promise.resolve("");
        return Promise.resolve("live-preview-id\n");
      }
      if (args.includes("inspect")) {
        return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      }
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    await mgr.start();
    expect(rmCalls.find((c) => c.includes("live-preview-id"))).toEqual([
      "rm", "-f", "live-preview-id",
    ]);

    rmCalls.length = 0;
    await mgr.reconcile();
    expect(rmCalls).toEqual([]);

    await mgr.stop();
  });

  it("startService surfaces the original error if the squatter can't be removed", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  dev:\n    image: node:20\n    x-shipit-preview: manual\n");

    const conflictMsg =
      `docker compose compose failed (exit 1): Container shipit-test-session-dev-1 Error response from daemon: ` +
      `Conflict. The container name "/shipit-test-session-dev-1" is already in use by container ` +
      `"6f943f7b45f75e4b321b707752b26f460155c64e6625243b312da9a3acdb0631". `;

    const composeRunner: ComposeRunner = (args) => {
      if (args.includes("up")) return Promise.reject(new Error(conflictMsg));
      return Promise.resolve();
    };
    const composeQuery: ComposeQuery = (args) => {
      if (args.some((a) => a.startsWith("id="))) return Promise.resolve("6f943f7b45f7\t\n");
      if (args[0] === "rm") return Promise.reject(new Error("docker rm failed: no such container"));
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    await mgr.start();
    await expect(mgr.startService("dev")).rejects.toThrow(/already in use by container/);
    expect(mgr.getService("dev")?.status).toBe("error");
  });

  it("non-conflict compose-up errors are not retried", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  dev:\n    image: node:20\n    x-shipit-preview: manual\n");

    const upCalls: string[][] = [];
    const rmCalls: string[][] = [];
    const composeRunner: ComposeRunner = (args) => {
      if (args.includes("up")) {
        upCalls.push(args.slice());
        return Promise.reject(new Error("docker compose compose failed (exit 1): image not found"));
      }
      return Promise.resolve();
    };
    const composeQuery: ComposeQuery = (args) => {
      if (args[0] === "rm") { rmCalls.push(args.slice()); return Promise.resolve(""); }
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    await mgr.start();
    await expect(mgr.startService("dev")).rejects.toThrow(/image not found/);
    expect(upCalls.length).toBe(1);
    expect(rmCalls.length).toBe(0);
  });
});

describe("ServiceManager install gate (x-shipit-depends-on-install)", () => {
  let tmpDir: string;

  function setup() {
    tmpDir = makeSessionDir("service-mgr-gate-");
    return path.join(tmpDir, SESSION_WORKSPACE_SUBDIR);
  }

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function writeCompose(dir: string, content: string): void {
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), content);
  }

  // Tests that hold the shared stack queue need separate session IDs to isolate failures.
  function makeManager(dir: string, sessionId = "test-session") {
    const upCalls: string[][] = [];
    const stopCalls: string[] = [];
    let psResponse = "";

    const composeRunner: ComposeRunner = (args) => {
      const upIdx = args.indexOf("up");
      if (upIdx >= 0) upCalls.push(args.slice(upIdx));
      const stopIdx = args.indexOf("stop");
      if (stopIdx >= 0) stopCalls.push(args[stopIdx + 1]);
      return Promise.resolve();
    };
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") return Promise.resolve(psResponse);
      if (key === "inspect") return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId,
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    return {
      mgr,
      upCalls,
      stopCalls,
      setPsResponse: (s: string) => { psResponse = s; },
    };
  }

  function upNames(upCalls: string[][]): string[] {
    const names: string[] = [];
    for (const call of upCalls) {
      for (const a of call) {
        if (a === "up" || a.startsWith("-")) continue;
        names.push(a);
      }
    }
    return names;
  }

  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      await new Promise<void>((r) => setImmediate(r));
    }
  }

  it("does not start a gated service while install is running", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, upCalls } = makeManager(dir);

    mgr.setInstallRunning(true);
    await mgr.start();

    expect(mgr.getService("web")?.status).toBe("starting");
    expect(upNames(upCalls)).not.toContain("web");
  });

  it("starts the gated service after install succeeds", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, upCalls, setPsResponse } = makeManager(dir);

    mgr.setInstallRunning(true);
    await mgr.start();
    expect(upNames(upCalls)).not.toContain("web");

    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));
    mgr.setInstallRunning(false);
    await flushMicrotasks();

    expect(upNames(upCalls)).toContain("web");
    expect(mgr.getService("web")?.status).toBe("running");
  });

  describe("a secrets refresh", () => {
    const COMPOSE = "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n"
      + "  db:\n    image: postgres:16\n    ports: ['5432:5432']\n    x-shipit-depends-on-install: false\n";

    it("leaves a service held while install runs", async () => {
      const dir = setup();
      writeCompose(dir, COMPOSE);
      const { mgr, upCalls } = makeManager(dir);
      mgr.setInstallRunning(true);
      await mgr.start();
      upCalls.length = 0;

      await mgr.refreshSecrets();

      expect(upNames(upCalls)).toEqual(["db"]);
    });

    it("leaves a service held after install failed, until the user starts it", async () => {
      const dir = setup();
      writeCompose(dir, COMPOSE);
      const { mgr, upCalls } = makeManager(dir);
      mgr.setInstallRunning(true);
      await mgr.start();
      mgr.setInstallRunning(false, { failed: true });
      await flushMicrotasks();
      const heldError = mgr.getService("web")?.error;
      expect(heldError).toBeTruthy();
      upCalls.length = 0;

      await mgr.refreshSecrets();
      expect(upNames(upCalls)).toEqual(["db"]);
      expect(mgr.getService("web")).toMatchObject({ status: "error", error: heldError });

      await mgr.startService("web");
      upCalls.length = 0;
      await mgr.refreshSecrets();
      expect(upNames(upCalls).sort()).toEqual(["db", "web"]);
    });

    it("still reaches a held service that the user started during the install", async () => {
      const dir = setup();
      writeCompose(dir, COMPOSE);
      const { mgr, upCalls } = makeManager(dir);
      mgr.setInstallRunning(true);
      await mgr.start();
      await mgr.startService("web");
      upCalls.length = 0;

      await mgr.refreshSecrets();
      expect(upNames(upCalls).sort()).toEqual(["db", "web"]);
    });
  });

  async function timingLines(run: () => Promise<void> | void): Promise<string[]> {
    const seen: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
      if (typeof msg === "string" && msg.startsWith("[timing]")) seen.push(msg);
    });
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return seen;
  }

  it("reports how long the install gate held the preview services", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, setPsResponse } = makeManager(dir, "test-session-gate-timing");

    mgr.setInstallRunning(true);
    await mgr.start();
    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));

    const seen = await timingLines(async () => {
      mgr.setInstallRunning(false);
      await flushMicrotasks();
    });

    const gate = seen.filter(l => l.includes("install-gate"));
    expect(gate).toHaveLength(1);
    expect(gate[0]).toContain("install-gate for test-session-gate-timing");
    expect(gate[0]).toMatch(/held=\d+ms/);
    expect(gate[0]).toContain("services=1 outcome=started");
  });

  it("starts the preview-ready clock for the port the gated service serves", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const sessionId = "test-session-gate-clock";
    const { mgr, setPsResponse } = makeManager(dir, sessionId);

    mgr.setInstallRunning(true);
    await mgr.start();
    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));

    const seen = await timingLines(async () => {
      mgr.setInstallRunning(false);
      await flushMicrotasks();
      markPreviewReachable(sessionId, 5173);
    });
    forgetStackUp(sessionId);

    const first = seen.filter(l => l.includes("preview.first-connect"));
    expect(first).toHaveLength(1);
    expect(first[0]).toContain(`port=5173`);
    expect(first[0]).toContain("service=web");
  });

  it("reports the gate wait as install-failed when the install fails", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr } = makeManager(dir, "test-session-gate-timing-failed");

    mgr.setInstallRunning(true);
    await mgr.start();

    const seen = await timingLines(async () => {
      mgr.setInstallRunning(false, { failed: true });
      await flushMicrotasks();
    });

    const gate = seen.filter(l => l.includes("install-gate"));
    expect(gate).toHaveLength(1);
    expect(gate[0]).toContain("outcome=install-failed");
  });

  it("says nothing about a gate that held no service", async () => {
    const dir = setup();
    writeCompose(
      dir,
      "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n    x-shipit-depends-on-install: false\n",
    );
    const { mgr } = makeManager(dir, "test-session-gate-timing-none");

    const seen = await timingLines(async () => {
      mgr.setInstallRunning(true);
      await mgr.start();
      mgr.setInstallRunning(false);
      await flushMicrotasks();
    });

    expect(seen.filter(l => l.includes("install-gate"))).toHaveLength(0);
  });

  it("holds the gated start behind an in-flight stack op instead of racing it", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const sessionId = "test-session-gate-queue";
    const { mgr, upCalls, setPsResponse } = makeManager(dir, sessionId);

    mgr.setInstallRunning(true);
    await mgr.start();
    expect(upNames(upCalls)).not.toContain("web");

    let release!: () => void;
    const reconcile = new Promise<void>((r) => { release = r; });
    const queued = serializeStackOp(sessionId, () => reconcile);

    try {
      setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));
      mgr.setInstallRunning(false);
      await flushMicrotasks();

      expect(mgr.getService("web")?.status).toBe("starting");
      expect(upNames(upCalls)).not.toContain("web");
    } finally {
      release();
    }
    await queued;
    await flushMicrotasks();

    expect(upNames(upCalls)).toContain("web");
    expect(mgr.getService("web")?.status).toBe("running");
  });

  it("latches the gated service to error when install fails", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, upCalls } = makeManager(dir);

    mgr.setInstallRunning(true);
    await mgr.start();

    mgr.setInstallRunning(false, { failed: true });
    await flushMicrotasks();

    const web = mgr.getService("web");
    expect(web?.status).toBe("error");
    expect(web?.error).toContain("agent.install failed");
    expect(upNames(upCalls)).not.toContain("web");
  });

  describe("a service started past the gate of a failed install (docs/121-compose-resilience req 2)", () => {
    const COMPOSE = "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n";
    const running = (...names: string[]): string =>
      names.map((name) => JSON.stringify({ Service: name, ID: name, State: "running", ExitCode: 0 })).join("\n");

    async function failedInstall(compose = COMPOSE) {
      const dir = setup();
      writeCompose(dir, compose);
      const made = makeManager(dir);
      made.mgr.setInstallRunning(true);
      await made.mgr.start();
      made.mgr.setInstallRunning(false, { failed: true });
      expect(made.mgr.getService("web")?.status).toBe("error");
      return { ...made, dir };
    }

    it.each(["startService", "restartService"] as const)("reports it as running after %s", async (start) => {
      const { mgr, setPsResponse } = await failedInstall();
      setPsResponse(running("web"));
      await mgr[start]("web");
      expect(mgr.getService("web")).toMatchObject({ status: "running", error: undefined });
    });

    it("reports its crash", async () => {
      const { mgr, setPsResponse } = await failedInstall();
      setPsResponse(JSON.stringify({ Service: "web", ID: "web", State: "exited", ExitCode: 3 }));
      await mgr.startService("web");
      expect(mgr.getService("web")).toMatchObject({ status: "error", error: "Exited with code 3" });
    });

    it("reports one that another service's start brought up", async () => {
      const { mgr, setPsResponse } = await failedInstall(
        `${COMPOSE}  tests:\n    image: node:20\n    depends_on: [web]\n    x-shipit-preview: manual\n`,
      );
      setPsResponse(running("web", "tests"));
      await mgr.startService("tests");
      expect(mgr.getService("web")?.status).toBe("running");
    });

    it("keeps it through a change of the Compose file, and still holds the others", async () => {
      const { mgr, dir, upCalls, setPsResponse } = await failedInstall();
      setPsResponse(running("web"));
      await mgr.startService("web");
      writeCompose(dir, `${COMPOSE}  other:\n    image: node:20\n    ports: ['3000:3000']\n`);
      upCalls.length = 0;
      await mgr.reconcile();
      expect(mgr.getService("web")?.status).toBe("running");
      expect(mgr.getService("other")?.status).toBe("error");
      expect(upNames(upCalls)).toEqual(["web"]);
    });

    it("restarts it after the next install succeeds, and holds it again after the next one fails", async () => {
      const { mgr, upCalls, stopCalls, setPsResponse } = await failedInstall();
      setPsResponse(running("web"));
      await mgr.startService("web");
      upCalls.length = 0;

      mgr.getService("web")!.containerIp = "172.30.0.5";
      mgr.setInstallRunning(true);
      expect(mgr.getService("web")?.status).toBe("starting");
      expect(mgr.resolvePreviewTarget(5173)).toBeUndefined();
      mgr.setInstallRunning(false);
      await flushMicrotasks();
      expect(stopCalls).toEqual(["web"]);
      expect(upNames(upCalls)).toEqual(["web"]);
      expect(mgr.getService("web")?.status).toBe("running");

      mgr.setInstallRunning(true);
      mgr.setInstallRunning(false, { failed: true });
      await flushMicrotasks();
      expect(mgr.getService("web")?.status).toBe("error");
    });

    it("does not call it failed when its start outlasts the teardown of the next install, which fails", async () => {
      const { mgr, setPsResponse } = await failedInstall();
      let finishUp!: () => void;
      const upHeld = new Promise<void>((resolve) => { finishUp = resolve; });
      const compose = (mgr as unknown as { compose: { up: (...args: unknown[]) => Promise<void> } }).compose;
      const up = vi.spyOn(compose, "up").mockImplementation(() => upHeld);
      const started = mgr.startService("web");
      await vi.waitFor(() => expect(up).toHaveBeenCalled());

      mgr.setInstallRunning(true);
      await flushMicrotasks();
      setPsResponse(running("web"));
      finishUp();
      await started;
      mgr.setInstallRunning(false, { failed: true });
      await vi.waitFor(() => expect(mgr.getService("web")?.status).toBe("running"));
    });

    it("reports a restart whose stop hangs", async () => {
      const { mgr } = await failedInstall();
      const internals = mgr as unknown as { stopContainer: () => Promise<void>; onStartingWatchdogFired: (name: string) => void };
      vi.spyOn(internals, "stopContainer").mockReturnValue(new Promise(() => { /* never */ }));
      void mgr.restartService("web");
      expect(mgr.getService("web")?.status).toBe("starting");
      internals.onStartingWatchdogFired("web");
      expect(mgr.getService("web")).toMatchObject({ status: "error", error: STARTING_TIMEOUT_MESSAGE });
    });

    it("drops a retry that was still waiting when the next install began", async () => {
      const { mgr, upCalls, setPsResponse } = await failedInstall();
      setPsResponse(running("web"));
      await mgr.startService("web");
      mgr.applyServiceExit("web", { exitCode: 137, oomKilled: true });
      expect(mgr.getService("web")?.status).toBe("starting");
      upCalls.length = 0;

      mgr.setInstallRunning(true);
      mgr.setInstallRunning(false, { failed: true });
      await flushMicrotasks();
      expect(mgr.getService("web")).toMatchObject({ status: "error", error: expect.stringContaining("agent.install failed") });
      expect(upCalls).toEqual([]);
    });

    it("holds a new service that takes the name of one that left the Compose file", async () => {
      const { mgr, dir, setPsResponse } = await failedInstall();
      setPsResponse(running("web"));
      await mgr.startService("web");
      const other = "services:\n  other:\n    image: node:20\n    ports: ['3000:3000']\n";
      writeCompose(dir, other);
      await mgr.reconcile();
      writeCompose(dir, COMPOSE);
      await mgr.reconcile();
      expect(mgr.getService("web")?.status).toBe("error");
    });

    it("does not call it failed when it was started during the install that fails", async () => {
      const dir = setup();
      writeCompose(dir, COMPOSE);
      const { mgr, setPsResponse } = makeManager(dir);
      mgr.setInstallRunning(true);
      await mgr.start();
      setPsResponse(running("web"));
      await mgr.startService("web");
      mgr.setInstallRunning(false, { failed: true });
      await vi.waitFor(() => expect(mgr.getService("web")?.status).toBe("running"));
    });
  });

  it("starts immediately when no install is in flight (vacuous open)", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, upCalls, setPsResponse } = makeManager(dir);

    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));
    await mgr.start();

    expect(upNames(upCalls)).toContain("web");
    expect(mgr.getService("web")?.status).toBe("running");
  });

  it("starts an opted-out service even while install is running", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  web:
    image: node:20
    ports: ['5173:5173']
    x-shipit-depends-on-install: false
`);
    const { mgr, upCalls, setPsResponse } = makeManager(dir);

    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));
    mgr.setInstallRunning(true);
    await mgr.start();

    expect(upNames(upCalls)).toContain("web");
    expect(mgr.getService("web")?.status).toBe("running");
  });

  it("starts non-gated services immediately while holding gated ones", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  gated:
    image: node:20
    ports: ['5173:5173']
  free:
    image: node:20
    ports: ['4000:4000']
    x-shipit-depends-on-install: false
`);
    const { mgr, upCalls, setPsResponse } = makeManager(dir);

    setPsResponse(JSON.stringify({ Service: "free", ID: "f1", State: "running", ExitCode: 0 }));
    mgr.setInstallRunning(true);
    await mgr.start();

    expect(upNames(upCalls)).toContain("free");
    expect(upNames(upCalls)).not.toContain("gated");
    expect(mgr.getService("gated")?.status).toBe("starting");
  });

  it("tears down and restarts gated services on a mid-session re-install", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, upCalls, stopCalls, setPsResponse } = makeManager(dir);

    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));
    mgr.setInstallRunning(true);
    await mgr.start();
    mgr.setInstallRunning(false);
    await flushMicrotasks();
    expect(mgr.getService("web")?.status).toBe("running");

    const upCountBefore = upNames(upCalls).filter(n => n === "web").length;

    mgr.setInstallRunning(true);
    await flushMicrotasks();
    expect(stopCalls).toContain("web");
    expect(mgr.getService("web")?.status).toBe("starting");

    mgr.setInstallRunning(false);
    await flushMicrotasks();
    const upCountAfter = upNames(upCalls).filter(n => n === "web").length;
    expect(upCountAfter).toBe(upCountBefore + 1);
    expect(mgr.getService("web")?.status).toBe("running");
  });

  it("batches multiple gated services into a single up after install", async () => {
    const dir = setup();
    writeCompose(dir, `
services:
  a:
    image: node:20
    ports: ['3001:3001']
  b:
    image: node:20
    ports: ['3002:3002']
`);
    const { mgr, upCalls, setPsResponse } = makeManager(dir);

    mgr.setInstallRunning(true);
    await mgr.start();
    const upCallCountBefore = upCalls.length;

    setPsResponse(
      `${JSON.stringify({ Service: "a", ID: "a1", State: "running", ExitCode: 0 })}\n${JSON.stringify({ Service: "b", ID: "b1", State: "running", ExitCode: 0 })}`,
    );
    mgr.setInstallRunning(false);
    await flushMicrotasks();

    expect(upCalls.length).toBe(upCallCountBefore + 1);
    const lastUp = upCalls[upCalls.length - 1];
    expect(lastUp).toContain("a");
    expect(lastUp).toContain("b");
  });

  it("holds gated services until the re-install teardown's SIGKILL has landed", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");

    let releaseStop = (): void => {};
    const stopLanded = new Promise<void>((resolve) => { releaseStop = resolve; });
    const upCalls: string[][] = [];
    let psResponse = JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 });

    const composeRunner: ComposeRunner = async (args) => {
      const upIdx = args.indexOf("up");
      if (upIdx >= 0) upCalls.push(args.slice(upIdx));
      if (args.includes("stop")) await stopLanded;
    };
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") return Promise.resolve(psResponse);
      if (key === "inspect") {
        return Promise.resolve(JSON.stringify([{
          State: { OOMKilled: false },
          NetworkSettings: { Networks: {} },
        }]));
      }
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });
    const poll = () => (mgr as unknown as { poller: { pollOnce(): Promise<void> } }).poller.pollOnce();
    const webUps = () => upNames(upCalls).filter(n => n === "web").length;

    mgr.setInstallRunning(true);
    await mgr.start();
    mgr.setInstallRunning(false);
    await flushMicrotasks();
    expect(mgr.getService("web")?.status).toBe("running");
    const upsBefore = webUps();

    mgr.setInstallRunning(true);
    psResponse = JSON.stringify({ Service: "web", ID: "abc", State: "exited", ExitCode: 137 });
    mgr.setInstallRunning(false);
    await flushMicrotasks();

    expect(webUps()).toBe(upsBefore);
    await poll();
    expect(mgr.getService("web")?.status).toBe("starting");
    expect(mgr.getService("web")?.error).toBeUndefined();

    releaseStop();
    await flushMicrotasks();
    expect(webUps()).toBe(upsBefore + 1);

    // Cancel the real retry timer before later tests switch to fake timers.
    await mgr.stop();
  });

  it("reopens the gate when the teardown's compose stop never returns (docs/283)", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");

    const upCalls: string[][] = [];
    const composeRunner: ComposeRunner = async (args) => {
      const upIdx = args.indexOf("up");
      if (upIdx >= 0) upCalls.push(args.slice(upIdx));
      if (args.includes("stop")) await new Promise<void>(() => { /* never settles */ });
    };
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") return Promise.resolve(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));
      if (key === "inspect") return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "gate-hung-teardown",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });
    const webUps = () => upNames(upCalls).filter(n => n === "web").length;

    mgr.setInstallRunning(true);
    await mgr.start();
    mgr.setInstallRunning(false);
    await flushMicrotasks();
    expect(mgr.getService("web")?.status).toBe("running");
    const upsBefore = webUps();

    vi.useFakeTimers();
    mgr.setInstallRunning(true);
    mgr.setInstallRunning(false);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(webUps()).toBe(upsBefore);
    expect(mgr.getService("web")?.status).toBe("starting");

    await vi.advanceTimersByTimeAsync(DEFAULT_STOP_GRACE_PERIOD_MS + GATED_TEARDOWN_GRACE_MARGIN_MS);
    expect(webUps()).toBe(upsBefore + 1);

    await mgr.stop();
  });

  it("waits out a long declared stop_grace_period before abandoning the teardown (docs/283)", async () => {
    const dir = setup();
    writeCompose(dir,
      "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n    stop_grace_period: 1m30s\n");

    const upCalls: string[][] = [];
    let releaseStop = (): void => {};
    const stopLanded = new Promise<void>((resolve) => { releaseStop = resolve; });
    const composeRunner: ComposeRunner = async (args) => {
      const upIdx = args.indexOf("up");
      if (upIdx >= 0) upCalls.push(args.slice(upIdx));
      if (args.includes("stop")) await stopLanded;
    };
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") return Promise.resolve(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));
      if (key === "inspect") return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "gate-long-grace",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });
    const webUps = () => upNames(upCalls).filter(n => n === "web").length;

    mgr.setInstallRunning(true);
    await mgr.start();
    mgr.setInstallRunning(false);
    await flushMicrotasks();
    const upsBefore = webUps();

    vi.useFakeTimers();
    mgr.setInstallRunning(true);
    mgr.setInstallRunning(false);

    await vi.advanceTimersByTimeAsync(75_000);
    expect(webUps()).toBe(upsBefore);
    expect(mgr.getService("web")?.status).toBe("starting");

    releaseStop();
    await vi.advanceTimersByTimeAsync(0);
    expect(webUps()).toBe(upsBefore + 1);

    await mgr.stop();
  });

  it("drops a queued gated start that a newer gate cycle has superseded (docs/283)", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");

    const upCalls: string[][] = [];
    let releaseQueueHolder = (): void => {};
    const queueHeld = new Promise<void>((resolve) => { releaseQueueHolder = resolve; });
    const composeRunner: ComposeRunner = (args) => {
      const upIdx = args.indexOf("up");
      if (upIdx >= 0) upCalls.push(args.slice(upIdx));
      return Promise.resolve();
    };
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") return Promise.resolve(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));
      if (key === "inspect") return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      return Promise.resolve("");
    };

    const sessionId = "gate-stale-queued-batch";
    const mgr = testServiceManager({
      sessionId,
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });
    const webUps = () => upNames(upCalls).filter(n => n === "web").length;

    mgr.setInstallRunning(true);
    await mgr.start();
    mgr.setInstallRunning(false);
    await flushMicrotasks();
    const upsBefore = webUps();

    const holder = serializeStackOp(sessionId, () => queueHeld);
    await flushMicrotasks();

    mgr.setInstallRunning(true);
    mgr.setInstallRunning(false);
    await flushMicrotasks();
    expect(webUps()).toBe(upsBefore);

    mgr.setInstallRunning(true);
    await flushMicrotasks();

    releaseQueueHolder();
    await holder;
    await flushMicrotasks();
    expect(webUps()).toBe(upsBefore);

    mgr.setInstallRunning(false);
    await flushMicrotasks();
    expect(webUps()).toBe(upsBefore + 1);

    await mgr.stop();
  });

  it("does not let an older teardown open a newer cycle's gate (docs/283)", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");

    const upCalls: string[][] = [];
    const stopReleases: (() => void)[] = [];
    const composeRunner: ComposeRunner = async (args) => {
      const upIdx = args.indexOf("up");
      if (upIdx >= 0) upCalls.push(args.slice(upIdx));
      if (args.includes("stop")) await new Promise<void>((r) => stopReleases.push(r));
    };
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") return Promise.resolve(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));
      if (key === "inspect") return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "gate-teardown-generations",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });
    const webUps = () => upNames(upCalls).filter(n => n === "web").length;

    mgr.setInstallRunning(true);
    await mgr.start();
    mgr.setInstallRunning(false);
    await flushMicrotasks();
    const upsBefore = webUps();

    mgr.setInstallRunning(true);
    await flushMicrotasks();
    mgr.setInstallRunning(false);
    await flushMicrotasks();
    expect(stopReleases.length).toBe(1);

    mgr.setInstallRunning(true);
    await flushMicrotasks();
    mgr.setInstallRunning(false);
    await flushMicrotasks();
    expect(stopReleases.length).toBe(2);

    stopReleases[0]();
    await flushMicrotasks();
    expect(webUps()).toBe(upsBefore);

    stopReleases[1]();
    await flushMicrotasks();
    expect(webUps()).toBe(upsBefore + 1);

    await mgr.stop();
  });

  it("retries instead of latching when a gated service crashes just after the gate opens", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, upCalls, setPsResponse } = makeManager(dir);

    mgr.setInstallRunning(true);
    await mgr.start();
    expect(upNames(upCalls)).not.toContain("web");

    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "exited", ExitCode: 127 }));
    mgr.setInstallRunning(false);
    await flushMicrotasks();

    expect(upNames(upCalls)).toContain("web");
    const web = mgr.getService("web");
    expect(web?.status).toBe("starting");
    expect(web?.error).toBeUndefined();

    // Cancel the real retry timer before later tests switch to fake timers.
    await mgr.stop();
  });

  it("recovers a post-gate crash once deps finish landing", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");

    let webUps = 0;
    const upCalls: string[][] = [];
    const composeRunner: ComposeRunner = (args) => {
      const upIdx = args.indexOf("up");
      if (upIdx >= 0) {
        const call = args.slice(upIdx);
        if (call.some(a => a === "web")) webUps++;
        upCalls.push(call);
      }
      return Promise.resolve();
    };
    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") {
        const running = webUps >= 2;
        return Promise.resolve(JSON.stringify({
          Service: "web", ID: "abc",
          State: running ? "running" : "exited",
          ExitCode: running ? 0 : 127,
        }));
      }
      if (key === "inspect") return Promise.resolve(JSON.stringify([{ NetworkSettings: { Networks: {} } }]));
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    mgr.setInstallRunning(true);
    await mgr.start();
    expect(webUps).toBe(0);

    mgr.setInstallRunning(false);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(mgr.getService("web")?.status).toBe("running");
    expect(webUps).toBeGreaterThanOrEqual(2);
  });

  it("keeps the post-gate window open while the service establishes — a crash after first `running` is retried", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, setPsResponse } = makeManager(dir);
    const poll = () => (mgr as unknown as { poller: { pollOnce(): Promise<void> } }).poller.pollOnce();

    mgr.setInstallRunning(true);
    await mgr.start();

    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));
    mgr.setInstallRunning(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(mgr.getService("web")?.status).toBe("running");

    await vi.advanceTimersByTimeAsync(10_000);
    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "exited", ExitCode: 1 }));
    await poll();

    const web = mgr.getService("web");
    expect(web?.status).toBe("starting");
    expect(web?.error).toBeUndefined();
  });

  it("closes the post-gate window once the service has been stably running", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, setPsResponse } = makeManager(dir);
    const poll = () => (mgr as unknown as { poller: { pollOnce(): Promise<void> } }).poller.pollOnce();

    mgr.setInstallRunning(true);
    await mgr.start();
    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 }));
    mgr.setInstallRunning(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(mgr.getService("web")?.status).toBe("running");

    await vi.advanceTimersByTimeAsync(61_000);

    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "exited", ExitCode: 1 }));
    await poll();
    expect(mgr.getService("web")?.status).toBe("error");
  });

  it("latches to error after exhausting the post-gate retry budget", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, setPsResponse } = makeManager(dir);

    mgr.setInstallRunning(true);
    await mgr.start();

    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "exited", ExitCode: 127 }));
    mgr.setInstallRunning(false);
    for (const delay of [1_000, 2_000, 4_000, 8_000, 10_000]) {
      await vi.advanceTimersByTimeAsync(delay);
    }

    const web = mgr.getService("web");
    expect(web?.status).toBe("error");
    expect(web?.error).toContain("Exited with code 127");
  });
});

describe("ServiceManager stuck-starting recovery (#2044)", () => {
  let tmpDir: string;

  function setup() {
    tmpDir = makeSessionDir("service-mgr-stuck-");
    return path.join(tmpDir, SESSION_WORKSPACE_SUBDIR);
  }

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function writeCompose(dir: string, content: string): void {
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), content);
  }

  const MANUAL_COMPOSE =
    "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n    x-shipit-preview: manual\n";

  interface ManagerOpts {
    up?: () => Promise<void>;
    networkJoinFn?: (networkName: string) => Promise<void>;
    pollIntervalMs?: number;
  }

  function makeManager(dir: string, opts: ManagerOpts = {}) {
    let psResponse = "";
    let psCalls = 0;

    const composeRunner: ComposeRunner = (args) =>
      args.includes("up") ? (opts.up?.() ?? Promise.resolve()) : Promise.resolve();

    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") {
        psCalls += 1;
        return Promise.resolve(psResponse);
      }
      if (key === "inspect") {
        return Promise.resolve(JSON.stringify([{
          State: { OOMKilled: false },
          NetworkSettings: { Networks: { "shipit-session-test-session": { IPAddress: "172.16.0.9" } } },
        }]));
      }
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: opts.pollIntervalMs ?? 0,
      ...(opts.networkJoinFn ? { networkJoinFn: opts.networkJoinFn } : {}),
    });

    return {
      mgr,
      setPsResponse: (s: string) => { psResponse = s; },
      psCalls: () => psCalls,
    };
  }

  const createdPs = JSON.stringify({ Service: "web", ID: "abc", State: "created", ExitCode: 0 });
  const runningPs = JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 });
  const exitedPs = JSON.stringify({ Service: "web", ID: "abc", State: "exited", ExitCode: 0 });

  it("publishes url while still `starting`, as soon as the container has an address", async () => {
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(createdPs);
    await mgr.startService("web");

    const web = mgr.getServices().find(s => s.name === "web");
    expect(web?.status).toBe("starting");
    expect(web?.containerIp).toBe("172.16.0.9");
    expect(web?.url).toBe("http://172.16.0.9:3000/");
  });

  it("withholds url once the container is known to be gone", async () => {
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, setPsResponse } = makeManager(dir);
    const poll = () => (mgr as unknown as { poller: { pollOnce(): Promise<void> } }).poller.pollOnce();

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");
    expect(mgr.getServices().find(s => s.name === "web")?.url).toBe("http://172.16.0.9:3000/");

    setPsResponse(exitedPs);
    await poll();
    const web = mgr.getServices().find(s => s.name === "web");
    expect(web?.status).toBe("stopped");
    expect(web?.url).toBeUndefined();
  });

  it("marks a service that never leaves `starting` as error, with a reason", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, setPsResponse } = makeManager(dir);

    await mgr.start();
    // A listed-but-never-running container is what the watchdog owns: a service with NO container
    // belongs to the missing-container rule, which reaches it first (docs/332).
    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "paused", ExitCode: 0 }));
    await mgr.startService("web");
    expect(mgr.getService("web")?.status).toBe("starting");

    await vi.advanceTimersByTimeAsync(STARTING_WATCHDOG_MS + 1_000);

    const web = mgr.getService("web");
    expect(web?.status).toBe("error");
    expect(web?.error).toBe(STARTING_TIMEOUT_MESSAGE);
    expect(web?.error).toContain("may in fact be running");
    expect(web?.error).toContain("restart loop");
  });

  it("does not fire the watchdog while a compose up is still in flight", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    let releaseUp: (() => void) | undefined;
    const { mgr, setPsResponse } = makeManager(dir, {
      up: () => new Promise<void>((resolve) => { releaseUp = resolve; }),
    });

    await mgr.start();
    setPsResponse(runningPs);
    const startPromise = mgr.startService("web");
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(STARTING_WATCHDOG_MS * 2 + 1_000);
    expect(mgr.getService("web")?.status).toBe("starting");

    releaseUp?.();
    await startPromise;
    expect(mgr.getService("web")?.status).toBe("running");
  });

  it("does not fire the watchdog while the install gate holds the service", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr } = makeManager(dir);

    mgr.setInstallRunning(true);
    await mgr.start();
    expect(mgr.getService("web")?.status).toBe("starting");

    await vi.advanceTimersByTimeAsync(STARTING_WATCHDOG_MS * 2 + 1_000);
    expect(mgr.getService("web")?.status).toBe("starting");
    expect(mgr.getService("web")?.error).toBeUndefined();
  });

  it("stop() cancels pending starting watchdogs", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse("");
    await mgr.startService("web");
    expect(mgr.getService("web")?.status).toBe("starting");

    await mgr.stop();
    await vi.advanceTimersByTimeAsync(STARTING_WATCHDOG_MS + 1_000);
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("starts the poll loop even when start() throws", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, psCalls } = makeManager(dir, {
      up: () => Promise.reject(new Error("docker daemon is unhappy")),
      pollIntervalMs: 5_000,
    });

    await expect(mgr.start()).rejects.toThrow("docker daemon is unhappy");
    const before = psCalls();

    await vi.advanceTimersByTimeAsync(11_000);
    expect(psCalls()).toBeGreaterThan(before);

    await mgr.stop();
  });

  it("resolves status and address even when the network join never returns", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, setPsResponse } = makeManager(dir, {
      networkJoinFn: () => new Promise<void>(() => { /* never settles */ }),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const stackPromise = mgr.start();
    await vi.advanceTimersByTimeAsync(NETWORK_JOIN_TIMEOUT_MS + 1_000);
    await stackPromise;
    // No `up` ran for this all-manual stack, and a join that hangs is reported all the same.
    expect(warn.mock.calls.map((call) => call.join(" "))).toContainEqual(
      expect.stringMatching(/joinSessionNetwork failed: .* did not complete within/),
    );
    warn.mockRestore();

    setPsResponse(runningPs);
    const startPromise = mgr.startService("web");

    await vi.advanceTimersByTimeAsync(NETWORK_JOIN_TIMEOUT_MS + 1_000);
    await startPromise;

    const web = mgr.getServices().find(s => s.name === "web");
    expect(web?.status).toBe("running");
    expect(web?.url).toBe("http://172.16.0.9:3000/");
  });
});

describe("ServiceManager starting-state address hygiene (#2044)", () => {
  let tmpDir: string;

  function setup() {
    tmpDir = makeSessionDir("service-mgr-addr-");
    return path.join(tmpDir, SESSION_WORKSPACE_SUBDIR);
  }

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function writeCompose(dir: string, content: string): void {
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), content);
  }

  const MANUAL_COMPOSE =
    "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n    x-shipit-preview: manual\n";

  function makeManager(dir: string, opts: { up?: () => Promise<void> } = {}) {
    let psResponse = "";
    let ip = "172.16.0.9";

    const composeRunner: ComposeRunner = (args) =>
      args.includes("up") ? (opts.up?.() ?? Promise.resolve()) : Promise.resolve();

    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") return Promise.resolve(psResponse);
      if (key === "inspect") {
        return Promise.resolve(JSON.stringify([{
          State: { OOMKilled: false },
          NetworkSettings: { Networks: { "shipit-session-test-session": { IPAddress: ip } } },
        }]));
      }
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    return {
      mgr,
      setPsResponse: (s: string) => { psResponse = s; },
      setIp: (v: string) => { ip = v; },
      url: () => mgr.getServices().find(s => s.name === "web")?.url,
    };
  }

  const runningPs = JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 });

  it("does not republish the previous container's address across a stop/start", async () => {
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, setPsResponse, setIp, url } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");
    expect(url()).toBe("http://172.16.0.9:3000/");

    await mgr.stopService("web");
    expect(mgr.getService("web")?.containerIp).toBeUndefined();

    setIp("172.16.0.42");
    setPsResponse("");
    await mgr.startService("web");
    expect(mgr.getService("web")?.status).toBe("starting");
    expect(url()).toBeUndefined();

    setPsResponse(runningPs);
    await (mgr as unknown as { poller: { pollOnce(): Promise<void> } }).poller.pollOnce();
    expect(url()).toBe("http://172.16.0.42:3000/");
  });

  it("keeps a running service and its URL when `docker compose run` left an exited container", async () => {
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, setPsResponse, url } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");
    expect(url()).toBe("http://172.16.0.9:3000/");

    setPsResponse([
      runningPs,
      JSON.stringify({
        Service: "web", ID: "run1", State: "exited", ExitCode: 0,
        Labels: "com.docker.compose.oneoff=True,com.docker.compose.service=web",
      }),
    ].join("\n"));
    await (mgr as unknown as { poller: { pollOnce(): Promise<void> } }).poller.pollOnce();
    expect(mgr.getService("web")?.status).toBe("running");
    expect(url()).toBe("http://172.16.0.9:3000/");
  });

  it("gives the watchdog a fresh window once the compose up finishes", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    let releaseUp: (() => void) | undefined;
    const { mgr, setPsResponse } = makeManager(dir, {
      up: () => new Promise<void>((resolve) => { releaseUp = resolve; }),
    });

    await mgr.start();
    // Paused, not absent: the missing-container rule would otherwise own this service (docs/332).
    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "paused", ExitCode: 0 }));
    const startPromise = mgr.startService("web");
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(STARTING_WATCHDOG_MS - 5_000);
    releaseUp?.();
    await startPromise;

    await vi.advanceTimersByTimeAsync(10_000);
    expect(mgr.getService("web")?.status).toBe("starting");

    await vi.advanceTimersByTimeAsync(STARTING_WATCHDOG_MS);
    expect(mgr.getService("web")?.status).toBe("error");
  });

  it("reconcile() drops a stale in-flight exemption", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, setPsResponse } = makeManager(dir, {
      up: () => new Promise<void>(() => { /* never settles */ }),
    });

    await mgr.start();
    setPsResponse("");
    void mgr.startService("web");
    await vi.advanceTimersByTimeAsync(0);
    expect(mgr.getService("web")?.status).toBe("starting");

    await mgr.reconcile();

    setPsResponse(JSON.stringify({ Service: "web", ID: "abc", State: "restarting", ExitCode: 0 }));
    await (mgr as unknown as { poller: { pollOnce(): Promise<void> } }).poller.pollOnce();
    expect(mgr.getService("web")?.status).toBe("starting");

    await vi.advanceTimersByTimeAsync(STARTING_WATCHDOG_MS + 1_000);
    expect(mgr.getService("web")?.status).toBe("error");

    await mgr.stop();
  });
});

describe("ServiceManager — compose up output reaches the service log", () => {
  let tmpDir: string;

  beforeEach(() => {
    fakeDocker.enabled = true;
  });

  afterEach(() => {
    fakeDocker.enabled = false;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const MANUAL_COMPOSE = `
services:
  dev:
    image: node:24
    ports: ["3000:3000"]
    x-shipit-preview: manual
`;

  function makeBuildingManager(dir: string) {
    const logs: { name: string; text: string }[] = [];
    const stored: string[] = [];
    let bufferDuringUp = "";
    let snapshotDuringUp = "";

    const composeRunner: ComposeRunner = async (args, _cwd, onOutput) => {
      if (!args.includes("up")) return;
      onOutput?.("#4 [2/9] RUN apt-get update\n#4 sha256:abc 0.4s done\n");
      onOutput?.("#5 [3/9] RUN playwright ");
      onOutput?.("install-deps chromium\n");
      onOutput?.("#5 DONE 92.1s");
      bufferDuringUp = mgr.getLogBuffer("dev");
      snapshotDuringUp = await mgr.snapshotLogs("dev");
    };

    const logStore = {
      hasChannel: () => false,
      append: (_sid: string, _channel: string, text: string) => { stored.push(text); },
      snapshotText: () => "",
    } as unknown as ConstructorParameters<typeof ServiceManager>[0]["logStore"];

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery: emptyComposeQuery,
      pollIntervalMs: 0,
      logStore,
    });
    mgr.on("service_log", (name: string, text: string) => { logs.push({ name, text }); });

    return {
      mgr, logs, stored,
      getBufferDuringUp: () => bufferDuringUp,
      getSnapshotDuringUp: () => snapshotDuringUp,
    };
  }

  it("relays build progress line by line while the container does not exist yet", async () => {
    tmpDir = makeSessionDir("service-mgr-");
    const dir = path.join(tmpDir, SESSION_WORKSPACE_SUBDIR);
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), MANUAL_COMPOSE);
    const { mgr, logs, getBufferDuringUp, getSnapshotDuringUp } = makeBuildingManager(dir);

    await mgr.start();
    logs.length = 0;
    await mgr.startService("dev");

    expect(logs.map(l => l.text)).toEqual([
      expect.stringContaining("Start requested"),
      "[compose] #4 [2/9] RUN apt-get update\n",
      "[compose] #4 sha256:abc 0.4s done\n",
      "[compose] #5 [3/9] RUN playwright install-deps chromium\n",
      "[compose] #5 DONE 92.1s\n",
    ]);
    expect(logs.every(l => l.name === "dev")).toBe(true);
    expect(getBufferDuringUp()).toContain("[compose] #5 [3/9] RUN playwright install-deps chromium");
    expect(getSnapshotDuringUp()).toContain("[compose] #4 [2/9] RUN apt-get update");

    await mgr.stop();
  }, 15_000);

  it("emits a record that never ends, instead of buffering it without bound", async () => {
    tmpDir = makeSessionDir("service-mgr-");
    const dir = path.join(tmpDir, SESSION_WORKSPACE_SUBDIR);
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), MANUAL_COMPOSE);

    const logs: string[] = [];
    const composeRunner: ComposeRunner = (args, _cwd, onOutput) => {
      if (args.includes("up")) {
        for (let i = 0; i < 5; i++) onOutput?.("x".repeat(MAX_COMPOSE_LOG_LINE / 2));
      }
      return Promise.resolve();
    };
    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery: emptyComposeQuery,
      pollIntervalMs: 0,
    });
    mgr.on("service_log", (_name: string, text: string) => { logs.push(text); });

    await mgr.start();
    logs.length = 0;
    await mgr.startService("dev");

    const output = logs.filter(t => t.startsWith(COMPOSE_LOG_PREFIX));
    expect(output.length).toBe(2);
    expect(output.reduce((n, t) => n + t.length, 0)).toBeGreaterThan(MAX_COMPOSE_LOG_LINE);

    await mgr.stop();
  });

  it("does not persist compose output to the durable log store", async () => {
    tmpDir = makeSessionDir("service-mgr-");
    const dir = path.join(tmpDir, SESSION_WORKSPACE_SUBDIR);
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), MANUAL_COMPOSE);
    const { mgr, logs, stored } = makeBuildingManager(dir);

    await mgr.start();
    await mgr.startService("dev");

    expect(logs.filter(l => l.text.includes("[compose]")).length).toBeGreaterThan(0);
    // Persisting build output would make the first follower skip the container's backlog.
    expect(stored.filter(t => t.includes("[compose]"))).toEqual([]);

    await mgr.stop();
  });
});

describe("ServiceManager service-lifecycle resilience (docs/121)", () => {
  let tmpDir: string;

  function setup() {
    tmpDir = makeSessionDir("service-mgr-121-");
    return path.join(tmpDir, SESSION_WORKSPACE_SUBDIR);
  }

  beforeEach(() => {
    fakeDocker.enabled = true;
  });

  afterEach(() => {
    fakeDocker.enabled = false;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function writeCompose(dir: string, content: string): void {
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), content);
  }

  const MANUAL_COMPOSE =
    "services:\n  web:\n    image: node:20\n    ports: ['3000:3000']\n    x-shipit-preview: manual\n";

  interface ManagerOpts {
    up?: (onOutput?: (chunk: string) => void) => Promise<void>;
    stop?: () => Promise<void>;
  }

  function makeManager(dir: string, opts: ManagerOpts = {}) {
    let psResponse = "";
    const upCalls: string[][] = [];
    const stopCalls: string[] = [];

    const composeRunner: ComposeRunner = (args, _cwd, onOutput) => {
      const upIdx = args.indexOf("up");
      if (upIdx >= 0) {
        upCalls.push(args.slice(upIdx));
        return opts.up?.(onOutput) ?? Promise.resolve();
      }
      const stopIdx = args.indexOf("stop");
      if (stopIdx >= 0) {
        stopCalls.push(args[stopIdx + 1]);
        return opts.stop?.() ?? Promise.resolve();
      }
      return Promise.resolve();
    };

    const composeQuery: ComposeQuery = (args) => {
      const key = args.find(a => a === "ps" || a === "inspect" || a === "rm" || a === "network") ?? args[0];
      if (key === "ps") return Promise.resolve(psResponse);
      if (key === "inspect") {
        return Promise.resolve(JSON.stringify([{
          State: { OOMKilled: false },
          NetworkSettings: { Networks: { "shipit-session-test-session": { IPAddress: "172.16.0.9" } } },
        }]));
      }
      return Promise.resolve("");
    };

    const mgr = testServiceManager({
      sessionId: "test-session",
      workspaceDir: dir,
      serviceEnvDir: serviceEnvOf(dir),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      composeRunner,
      composeQuery,
      pollIntervalMs: 0,
    });

    return {
      mgr,
      upCalls,
      stopCalls,
      poll: () => (mgr as unknown as { poller: { pollOnce(): Promise<void> } }).poller.pollOnce(),
      logProcesses: () =>
        (mgr as unknown as { logProcesses: Map<string, ChildProcess> }).logProcesses,
      setPsResponse: (s: string) => { psResponse = s; },
    };
  }

  const runningPs = JSON.stringify({ Service: "web", ID: "abc", State: "running", ExitCode: 0 });
  const exitedPs = (exitCode: number) =>
    JSON.stringify({ Service: "web", ID: "abc", State: "exited", ExitCode: exitCode });

  it("reports a compose up that has gone silent and never returned", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr } = makeManager(dir, { up: () => new Promise<void>(() => {}) });

    await mgr.start();
    const startPromise = mgr.startService("web");
    await vi.advanceTimersByTimeAsync(0);
    expect(mgr.getService("web")?.status).toBe("starting");

    await vi.advanceTimersByTimeAsync(UP_SILENCE_TIMEOUT_MS + STARTING_WATCHDOG_MS);

    const web = mgr.getService("web");
    expect(web?.status).toBe("error");
    expect(web?.error).toBe(UP_STALLED_MESSAGE);
    expect(mgr.getServices().find(s => s.name === "web")?.url).toBeUndefined();
    void startPromise;
  });

  it("never bounds a build that is still producing output", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    let emit: ((chunk: string) => void) | undefined;
    const { mgr } = makeManager(dir, {
      up: (onOutput) => new Promise<void>(() => { emit = onOutput; }),
    });

    await mgr.start();
    void mgr.startService("web");
    await vi.advanceTimersByTimeAsync(0);

    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(UP_SILENCE_TIMEOUT_MS / 2);
      emit?.(`#${i} [2/9] RUN npm ci\n`);
    }
    expect(mgr.getService("web")?.status).toBe("starting");
    expect(mgr.getService("web")?.error).toBeUndefined();

    await vi.advanceTimersByTimeAsync(UP_SILENCE_TIMEOUT_MS + STARTING_WATCHDOG_MS);
    expect(mgr.getService("web")?.status).toBe("error");
    expect(mgr.getService("web")?.error).toBe(UP_STALLED_MESSAGE);
  });

  it("recovers on its own if the slow up eventually succeeds", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    let finishUp: (() => void) | undefined;
    const { mgr, setPsResponse } = makeManager(dir, {
      up: () => new Promise<void>((resolve) => { finishUp = resolve; }),
    });

    await mgr.start();
    setPsResponse(runningPs);
    const startPromise = mgr.startService("web");
    await vi.advanceTimersByTimeAsync(UP_SILENCE_TIMEOUT_MS + STARTING_WATCHDOG_MS);
    expect(mgr.getService("web")?.status).toBe("error");

    finishUp?.();
    await startPromise;
    expect(mgr.getService("web")?.status).toBe("running");
    expect(mgr.getService("web")?.error).toBeUndefined();
  });

  it("re-attaches a log follower when a service comes back on its own", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, poll, logProcesses, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");
    const first = logProcesses().get("web");
    expect(first).toBeDefined();

    first!.emit("close", 0);
    expect(logProcesses().has("web")).toBe(false);

    setPsResponse(exitedPs(1));
    await poll();
    setPsResponse(runningPs);
    await poll();

    const second = logProcesses().get("web");
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
  });

  it("re-attaches even when the follower dies after the recovery poll", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, poll, logProcesses, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");
    const first = logProcesses().get("web");

    setPsResponse(exitedPs(1));
    await poll();
    setPsResponse(runningPs);
    await poll();
    first!.emit("close", 0);

    await poll();
    const second = logProcesses().get("web");
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
  });

  it("re-attaches a follower that dies on its own, without a poll", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, logProcesses, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");
    const first = logProcesses().get("web");

    first!.emit("close", 0);
    await vi.advanceTimersByTimeAsync(LOG_FOLLOWER_REARM_MS + 500);

    const second = logProcesses().get("web");
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
  });

  // Without the bound, a follower that cannot attach would keep a 2-second timer on an idle session
  // (docs/332-event-driven-service-status).
  it("gives up re-arming a follower that never attaches, rather than retrying for ever", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, logProcesses, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");

    for (let i = 0; i < MAX_LOG_FOLLOWER_REARMS + 2; i++) {
      logProcesses().get("web")?.emit("close", 1);
      await vi.advanceTimersByTimeAsync(LOG_FOLLOWER_REARM_MS + 500);
    }

    expect(logProcesses().has("web")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  // A `docker compose logs` that writes a diagnostic and exits proves the follower did NOT attach,
  // so crediting stderr to the budget made the bound meaningless.
  it("does not let a stderr diagnostic refill the re-arm budget", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, logProcesses, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");

    for (let i = 0; i < MAX_LOG_FOLLOWER_REARMS + 3; i++) {
      const proc = logProcesses().get("web");
      proc?.stderr?.emit("data", Buffer.from("error: no such service\n"));
      proc?.emit("close", 1);
      await vi.advanceTimersByTimeAsync(LOG_FOLLOWER_REARM_MS + 500);
    }

    expect(logProcesses().has("web")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refills the budget on real container output, so later disconnects still recover", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, logProcesses, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");

    for (let i = 0; i < MAX_LOG_FOLLOWER_REARMS + 3; i++) {
      const proc = logProcesses().get("web");
      proc?.stdout?.emit("data", Buffer.from("listening on 3000\n"));
      proc?.emit("close", 0);
      await vi.advanceTimersByTimeAsync(LOG_FOLLOWER_REARM_MS + 500);
      expect(logProcesses().has("web")).toBe(true);
    }
    vi.useRealTimers();
  });

  // The budget has to cover the attempt a RECONCILE makes too: `onRunning` runs on every one, so a
  // follower that can never attach would spawn a process on every backstop for ever (docs/332).
  it("spawns nothing more once the budget is spent, not even from a reconcile", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, poll, logProcesses, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");

    for (let i = 0; i < MAX_LOG_FOLLOWER_REARMS + 2; i++) {
      logProcesses().get("web")?.emit("close", 1);
      await vi.advanceTimersByTimeAsync(LOG_FOLLOWER_REARM_MS + 500);
    }
    expect(logProcesses().has("web")).toBe(false);

    await poll();
    await poll();

    expect(logProcesses().has("web")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("follows the logs again once the user restarts the service", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, logProcesses, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");
    for (let i = 0; i < MAX_LOG_FOLLOWER_REARMS + 2; i++) {
      logProcesses().get("web")?.emit("close", 1);
      await vi.advanceTimersByTimeAsync(LOG_FOLLOWER_REARM_MS + 500);
    }
    expect(logProcesses().has("web")).toBe(false);

    await mgr.startService("web");
    expect(logProcesses().has("web")).toBe(true);

    // And the NEW container's follower gets a fresh budget, so it can re-arm on its own again.
    logProcesses().get("web")?.emit("close", 1);
    await vi.advanceTimersByTimeAsync(LOG_FOLLOWER_REARM_MS + 500);

    expect(logProcesses().has("web")).toBe(true);
    vi.useRealTimers();
  });

  it("does not replace a follower that is still alive", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, poll, logProcesses, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");
    const follower = logProcesses().get("web");

    setPsResponse(exitedPs(0));
    await poll();
    setPsResponse(runningPs);
    await poll();

    expect(logProcesses().get("web")).toBe(follower);
  });

  it("retires a follower that exits so its liveness answer stays honest", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, logProcesses } = makeManager(dir);

    await mgr.start();
    mgr.streamLogs("web");
    const proc = logProcesses().get("web");
    expect(proc).toBeDefined();
    expect(proc!.listenerCount("close")).toBeGreaterThan(0);

    proc!.emit("close", 0);
    expect(logProcesses().has("web")).toBe(false);
  });

  it("leaves a service stopped when the stop lands during an in-flight start", async () => {
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    let finishUp: (() => void) | undefined;
    const { mgr, stopCalls, setPsResponse } = makeManager(dir, {
      up: () => new Promise<void>((resolve) => { finishUp = resolve; }),
    });

    await mgr.start();
    setPsResponse(runningPs);
    const startPromise = mgr.startService("web");
    await vi.waitFor(() => expect(finishUp).toBeDefined());

    const stopPromise = mgr.stopService("web");
    await Promise.resolve();
    expect(stopCalls).toEqual(["web"]);

    await stopPromise;
    expect(mgr.getService("web")?.status).toBe("stopped");

    finishUp?.();
    await startPromise;

    await vi.waitFor(() => expect(stopCalls).toEqual(["web", "web"]));
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("does not hang the stop on an up that never returns", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, stopCalls } = makeManager(dir, { up: () => new Promise<void>(() => {}) });

    await mgr.start();
    void mgr.startService("web");
    await vi.advanceTimersByTimeAsync(0);

    await mgr.stopService("web");

    expect(stopCalls).toEqual(["web"]);
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("stops again after every overlapping up, whichever ends last", async () => {
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const events: string[] = [];
    const releases: (() => void)[] = [];
    const { mgr } = makeManager(dir, {
      up: () => new Promise<void>((resolve) => {
        const idx = releases.length;
        releases.push(() => { events.push(`up${idx}-done`); resolve(); });
      }),
      stop: () => { events.push("stop"); return Promise.resolve(); },
    });

    await mgr.start();
    const firstUp = mgr.startService("web");
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    const secondUp = mgr.startService("web");
    await vi.waitFor(() => expect(releases).toHaveLength(2));

    await mgr.stopService("web");

    // The first `up` still hangs: the second one's container must not wait for it.
    releases[1]();
    await secondUp;
    await vi.waitFor(() => expect(events).toEqual(["stop", "up1-done", "stop"]));
    releases[0]();
    await firstUp;

    await vi.waitFor(() => expect(events).toEqual(["stop", "up1-done", "stop", "up0-done", "stop"]));
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("abandons a restart when the stop lands during its own compose stop", async () => {
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    let releaseStop: (() => void) | undefined;
    let stopSeen = 0;
    const { mgr, upCalls, setPsResponse } = makeManager(dir, {
      stop: () => {
        stopSeen += 1;
        return stopSeen === 1
          ? new Promise<void>((resolve) => { releaseStop = resolve; })
          : Promise.resolve();
      },
    });

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");
    const upsBefore = upCalls.length;

    const restartPromise = mgr.restartService("web");
    await Promise.resolve();
    const stopPromise = mgr.stopService("web");
    releaseStop?.();
    await restartPromise;
    await stopPromise;

    expect(upCalls.length).toBe(upsBefore);
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("leaves a gated service the user stopped alone when the gate opens", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, upCalls } = makeManager(dir);

    mgr.setInstallRunning(true);
    await mgr.start();
    expect(mgr.getService("web")?.status).toBe("starting");

    await mgr.stopService("web");
    const upsBefore = upCalls.length;

    mgr.setInstallRunning(false);
    await new Promise((r) => setTimeout(r, 10));

    expect(upCalls.length).toBe(upsBefore);
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("leaves a service the user stopped out of a re-install", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, upCalls } = makeManager(dir);

    await mgr.start();
    await mgr.stopService("web");
    const upsBefore = upCalls.length;

    mgr.setInstallRunning(true);
    expect(mgr.getService("web")?.status).toBe("stopped");
    mgr.setInstallRunning(false, { failed: true });
    await new Promise((r) => setTimeout(r, 10));

    expect(upCalls.length).toBe(upsBefore);
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("does not report the stop's own SIGKILL as a crash", async () => {
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, poll, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");
    await mgr.stopService("web");

    setPsResponse(exitedPs(137));
    await poll();
    expect(mgr.getService("web")?.status).toBe("stopped");
    expect(mgr.getService("web")?.error).toBeUndefined();

    setPsResponse(exitedPs(143));
    await poll();
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("corrects a running claim that raced the stop", async () => {
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, poll, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");
    await mgr.stopService("web");

    await poll();
    expect(mgr.getService("web")?.status).toBe("running");

    setPsResponse(exitedPs(137));
    await poll();
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("does not let an already-scheduled retry undo the stop", async () => {
    vi.useFakeTimers();
    const dir = setup();
    writeCompose(
      dir,
      "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n    x-shipit-depends-on-install: false\n",
    );
    const { mgr, upCalls, poll, setPsResponse } = makeManager(dir);

    mgr.setInstallRunning(true);
    await mgr.start();
    setPsResponse(exitedPs(1));
    await poll();
    expect(mgr.getService("web")?.status).toBe("starting");

    await mgr.stopService("web");
    const upsAtStop = upCalls.length;

    await vi.advanceTimersByTimeAsync(30_000);
    expect(upCalls.length).toBe(upsAtStop);
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("keeps a stopped manual service stopped after its Compose file changes", async () => {
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, poll, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");
    await mgr.stopService("web");
    setPsResponse(exitedPs(143));

    await mgr.reconcile();
    expect(mgr.getService("web")).toMatchObject({ status: "stopped" });
    expect(mgr.getService("web")?.error).toBeUndefined();

    await poll();
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("does not start an automatic service the user stopped when the Compose file changes, until it is started", async () => {
    const dir = setup();
    const compose = "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n    x-shipit-depends-on-install: false\n";
    writeCompose(dir, compose);
    const { mgr, upCalls, setPsResponse } = makeManager(dir);

    await mgr.start();
    await mgr.stopService("web");
    setPsResponse(exitedPs(143));
    const upsAtStop = upCalls.length;

    await mgr.reconcile();
    expect(upCalls.length).toBe(upsAtStop);
    expect(mgr.getService("web")?.status).toBe("stopped");

    setPsResponse(runningPs);
    await mgr.startService("web");
    expect(mgr.getService("web")?.status).toBe("running");
    await mgr.reconcile();
    expect(upCalls.length).toBe(upsAtStop + 2);
    expect(mgr.getService("web")?.status).toBe("running");
  });

  it("forgets the stop of a service that left the Compose file", async () => {
    const dir = setup();
    const auto = (name: string): string =>
      `services:\n  ${name}:\n    image: node:20\n    ports: ['5173:5173']\n    x-shipit-depends-on-install: false\n`;
    writeCompose(dir, auto("web"));
    const { mgr, upCalls } = makeManager(dir);

    await mgr.start();
    await mgr.stopService("web");
    writeCompose(dir, auto("other"));
    await mgr.reconcile();
    const ups = upCalls.length;
    writeCompose(dir, auto("web"));
    await mgr.reconcile();

    expect(upCalls.length).toBe(ups + 1);
  });

  const WEB_AND_DEPENDENT = [
    "services:", "  web:", "    image: node:20", "    x-shipit-preview: manual",
    "  api:", "    image: node:20", "    x-shipit-preview: manual", "    depends_on: [web]", "",
  ].join("\n");

  it("treats a stopped service as started once another start brings it up as a dependency", async () => {
    const dir = setup();
    writeCompose(dir, WEB_AND_DEPENDENT);
    const { mgr, poll, setPsResponse } = makeManager(dir);

    await mgr.start();
    await mgr.stopService("web");
    setPsResponse(runningPs);
    await mgr.startService("api");
    expect(mgr.getService("web")?.status).toBe("running");

    setPsResponse(exitedPs(1));
    await poll();
    expect(mgr.getService("web")).toMatchObject({ status: "error" });
  });

  it("keeps the stop of a dependency when the start that needs it fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = setup();
    writeCompose(dir, WEB_AND_DEPENDENT);
    const { mgr, poll, setPsResponse } = makeManager(dir, { up: () => Promise.reject(new Error("pull failed")) });

    await mgr.start();
    await mgr.stopService("web");
    setPsResponse(exitedPs(143));
    await expect(mgr.startService("api")).rejects.toThrow("pull failed");

    await poll();
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it.each([
    ["resolves", false],
    ["runs its up", true],
  ])("stops a dependency again that was stopped while the start that needs it %s", async (_when, duringUp) => {
    const dir = setup();
    writeCompose(dir, WEB_AND_DEPENDENT);
    let finishUp: (() => void) | undefined;
    const { mgr, stopCalls } = makeManager(dir, {
      up: () => new Promise<void>((resolve) => { finishUp = resolve; }),
    });

    await mgr.start();
    const starting = mgr.startService("api");
    if (duringUp) await vi.waitFor(() => expect(finishUp).toBeDefined());
    await mgr.stopService("web");
    await vi.waitFor(() => expect(finishUp).toBeDefined());
    const stopsBefore = stopCalls.length;
    finishUp?.();
    await starting;

    await vi.waitFor(() => expect(stopCalls.slice(stopsBefore)).toEqual(["web"]));
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("follows a start from before a Compose file change when its dependency is stopped", async () => {
    const dir = setup();
    writeCompose(dir, WEB_AND_DEPENDENT);
    let finishUp: (() => void) | undefined;
    const { mgr, stopCalls } = makeManager(dir, {
      up: () => new Promise<void>((resolve) => { finishUp = resolve; }),
    });

    await mgr.start();
    const starting = mgr.startService("api");
    await vi.waitFor(() => expect(finishUp).toBeDefined());
    await mgr.reconcile();
    await mgr.stopService("web");
    const stopsBefore = stopCalls.length;
    finishUp?.();
    await starting;

    await vi.waitFor(() => expect(stopCalls.slice(stopsBefore)).toEqual(["web"]));
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it.each([
    ["a service entry", "services:\n  web: node:20\n", "not a mapping"],
    ["the services section", "services:\n  - web:\n      image: node:20\n", "must have a `services` section"],
  ])("removes nothing when an edit leaves %s that is not a mapping", async (_what, content, message) => {
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr } = makeManager(dir);
    await mgr.start();

    const { compose } = mgr as unknown as { compose: { removeOrphanContainers(keep: ReadonlySet<string>): Promise<string[]> } };
    const removeOrphans = vi.spyOn(compose, "removeOrphanContainers");
    writeCompose(dir, content);

    await expect(mgr.reconcile()).rejects.toThrow(message);
    expect(removeOrphans).not.toHaveBeenCalled();
    expect(mgr.projectComposeFailure?.kind).toBe("malformed");
  });

  it("removes a service that left the Compose file when nothing else has to start", async () => {
    const dir = setup();
    const web = "  web:\n    image: node:20\n    ports: ['5173:5173']\n    x-shipit-depends-on-install: false\n";
    writeCompose(dir, `services:\n${web}  api:\n    image: node:20\n    ports: ['3000:3000']\n    x-shipit-depends-on-install: false\n`);
    const { mgr } = makeManager(dir);
    await mgr.start();
    await mgr.stopService("web");

    const { compose } = mgr as unknown as { compose: { removeOrphanContainers(keep: ReadonlySet<string>): Promise<string[]> } };
    const removeOrphans = vi.spyOn(compose, "removeOrphanContainers");
    writeCompose(dir, `services:\n${web}`);
    await mgr.reconcile();

    expect(removeOrphans).toHaveBeenCalledWith(new Set(["web"]));
  });

  it("starts a stopped service with the install gate once the user starts it during a re-install", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr, upCalls } = makeManager(dir);

    await mgr.start();
    await mgr.stopService("web");
    mgr.setInstallRunning(true);
    await mgr.startService("web");
    const ups = upCalls.length;
    mgr.setInstallRunning(false);

    await vi.waitFor(() => expect(upCalls.length).toBe(ups + 1));
  });

  it("does not turn a service stopped at the install gate into an error when the install fails", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n");
    const { mgr } = makeManager(dir);

    mgr.setInstallRunning(true);
    await mgr.start();
    await mgr.stopService("web");
    mgr.setInstallRunning(false, { failed: true });

    expect(mgr.getService("web")?.status).toBe("stopped");
    await mgr.reconcile();
    expect(mgr.getService("web")?.status).toBe("stopped");
  });

  it("forgets every stop when the project has no Compose file any more", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n    x-shipit-depends-on-install: false\n");
    const { mgr, upCalls } = makeManager(dir);
    const config = { file: "docker-compose.yml", dockerSocket: false };

    await mgr.start();
    await mgr.stopService("web");
    mgr.updateComposeConfig(config, { noProjectCompose: true });
    await mgr.reconcile();
    const ups = upCalls.length;
    mgr.updateComposeConfig(config);
    await mgr.reconcile();

    expect(upCalls.length).toBe(ups + 1);
  });

  it("starts everything again after the whole stack was stopped", async () => {
    const dir = setup();
    writeCompose(dir, "services:\n  web:\n    image: node:20\n    ports: ['5173:5173']\n    x-shipit-depends-on-install: false\n");
    const { mgr, upCalls } = makeManager(dir);

    await mgr.start();
    await mgr.stopService("web");
    await mgr.stop();
    const ups = upCalls.length;
    await mgr.start();

    expect(upCalls.length).toBe(ups + 1);
  });

  it("treats a later start as the newest instruction", async () => {
    const dir = setup();
    writeCompose(dir, MANUAL_COMPOSE);
    const { mgr, poll, setPsResponse } = makeManager(dir);

    await mgr.start();
    setPsResponse(runningPs);
    await mgr.startService("web");
    await mgr.stopService("web");
    await mgr.startService("web");
    expect(mgr.getService("web")?.status).toBe("running");

    setPsResponse(exitedPs(1));
    await poll();
    expect(mgr.getService("web")?.status).toBe("error");
    expect(mgr.getService("web")?.error).toContain("Exited with code 1");
  });
});
