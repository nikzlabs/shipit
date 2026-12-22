import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import { Resolver } from "node:dns/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  MIN_ACTIVATABLE_MAJOR,
  PATH_HANDOFF_FILE,
  distArch,
  findComposeNodeConflicts,
  formatNodeRuntimeNotice,
  installDirName,
  isMountPoint,
  listCachedVersions,
  prefixPromptWithNotice,
  probeDistHost,
  provisionNodeRuntime,
  resetNodeRuntimeForTests,
  resolveNodeCacheDir,
  startNodeRuntimeProvisioning,
  whenNodeRuntimeReady,
  type ProvisionDeps,
} from "./node-runtime.js";
import { parseVersion, type NodeVersion } from "../shared/node-pin.js";

const ARCH = distArch() ?? "x64";

function v(text: string): NodeVersion {
  const parsed = parseVersion(text);
  if (!parsed) throw new Error(`bad test version ${text}`);
  return parsed;
}

function seedCached(cacheDir: string, version: string): string {
  const dir = path.join(cacheDir, installDirName(v(version), ARCH));
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "node"), "#!/bin/sh\n");
  return dir;
}

describe("node-runtime provisioning", () => {
  let workspace: string;
  let cacheDir: string;
  let originalPath: string | undefined;

  let installed: string[];

  function deps(overrides: Partial<ProvisionDeps> = {}): Partial<ProvisionDeps> {
    return {
      currentVersion: () => "v24.15.0",
      probeDistHost: async () => ({ state: "reachable" }),
      listRemoteVersions: async () => [v("18.20.4"), v("20.19.0"), v("22.9.0"), v("22.20.1"), v("24.15.0")],
      install: async (version, dir) => {
        installed.push(`${version.major}.${version.minor}.${version.patch}`);
        return seedCached(dir, `${version.major}.${version.minor}.${version.patch}`);
      },
      ...overrides,
    };
  }

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "node-rt-ws-"));
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "node-rt-cache-"));
    originalPath = process.env.PATH;
    installed = [];
    resetNodeRuntimeForTests();
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    delete process.env.SHIPIT_PINNED_NODE;
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it("does nothing at all when the repo pins nothing", async () => {
    const status = await provisionNodeRuntime({ workspaceDir: workspace, cacheDir, deps: deps() });
    expect(status.state).toBe("no-pin");
    expect(status.mismatch).toBe(false);
    expect(status.composeNodeConflicts).toEqual([]);
    expect(installed).toEqual([]);
    expect(process.env.SHIPIT_PINNED_NODE).toBeUndefined();
  });

  it("provisions the pinned major and puts it first on PATH — the reported bug", async () => {
    fs.writeFileSync(path.join(workspace, ".nvmrc"), "22\n");

    const status = await provisionNodeRuntime({ workspaceDir: workspace, cacheDir, deps: deps() });

    expect(status.state).toBe("provisioned");
    expect(status.pinSource).toBe(".nvmrc");
    expect(status.pinRaw).toBe("22");
    expect(status.resolvedVersion).toBe("22.20.1");
    expect(status.activeVersion).toBe("22.20.1");
    expect(status.imageVersion).toBe("24.15.0");
    expect(status.mismatch).toBe(false);
    expect(installed).toEqual(["22.20.1"]);

    const binDir = path.join(cacheDir, installDirName(v("22.20.1"), ARCH), "bin");
    expect(process.env.PATH?.split(path.delimiter)[0]).toBe(binDir);
  });

  it("exports the resolved version so the install marker keys on the right ABI", async () => {
    fs.writeFileSync(path.join(workspace, ".nvmrc"), "22");
    await provisionNodeRuntime({ workspaceDir: workspace, cacheDir, deps: deps() });
    expect(process.env.SHIPIT_PINNED_NODE).toBe("22.20.1");
  });

  it("leaves the runtime alone when the container's Node already satisfies the pin", async () => {
    fs.writeFileSync(
      path.join(workspace, "package.json"),
      JSON.stringify({ engines: { node: ">=20" } }),
    );

    const status = await provisionNodeRuntime({ workspaceDir: workspace, cacheDir, deps: deps() });

    expect(status.state).toBe("satisfied");
    expect(status.activeVersion).toBe("24.15.0");
    expect(status.mismatch).toBe(false);
    expect(installed).toEqual([]);
    expect(process.env.PATH).toBe(originalPath);
    expect(process.env.SHIPIT_PINNED_NODE).toBeUndefined();
  });

  it("reuses a cached toolchain without touching the network", async () => {
    fs.writeFileSync(path.join(workspace, ".nvmrc"), "22");
    seedCached(cacheDir, "22.20.1");

    const status = await provisionNodeRuntime({
      workspaceDir: workspace,
      cacheDir,
      deps: deps({
        listRemoteVersions: async () => {
          throw new Error("must not hit the network on a warm cache");
        },
      }),
    });

    expect(status.state).toBe("provisioned");
    expect(status.resolvedVersion).toBe("22.20.1");
  });

  it("reports an unsupported pin instead of guessing at it", async () => {
    fs.writeFileSync(path.join(workspace, ".nvmrc"), "lts/jod");

    const status = await provisionNodeRuntime({ workspaceDir: workspace, cacheDir, deps: deps() });

    expect(status.state).toBe("unsupported");
    expect(status.mismatch).toBe(true);
    expect(status.reason).toContain("lts/jod");
    expect(installed).toEqual([]);
  });

  it("refuses to activate a pin below the floor, and says why", async () => {
    fs.writeFileSync(path.join(workspace, ".nvmrc"), "18");

    const status = await provisionNodeRuntime({ workspaceDir: workspace, cacheDir, deps: deps() });

    expect(status.state).toBe("below-floor");
    expect(status.resolvedVersion).toBe("18.20.4");
    expect(status.activeVersion).toBe("24.15.0");
    expect(status.mismatch).toBe(true);
    expect(status.reason).toContain(String(MIN_ACTIVATABLE_MAJOR));
    expect(installed).toEqual([]);
  });

  it("reports a failed download instead of throwing", async () => {
    fs.writeFileSync(path.join(workspace, ".nvmrc"), "22");

    const status = await provisionNodeRuntime({
      workspaceDir: workspace,
      cacheDir,
      deps: deps({
        install: async () => {
          throw new Error("checksum mismatch for node-v22.20.1-linux-x64.tar.gz");
        },
      }),
    });

    expect(status.state).toBe("failed");
    expect(status.mismatch).toBe(true);
    expect(status.reason).toContain("checksum mismatch");
    expect(status.activeVersion).toBe("24.15.0");
  });

  it("reports a failure when nodejs.org can't be reached and the cache is cold", async () => {
    fs.writeFileSync(path.join(workspace, ".nvmrc"), "22");

    const status = await provisionNodeRuntime({
      workspaceDir: workspace,
      cacheDir,
      deps: deps({
        listRemoteVersions: async () => {
          throw new Error("getaddrinfo EAI_AGAIN nodejs.org");
        },
      }),
    });

    expect(status.state).toBe("failed");
    expect(status.reason).toContain("nodejs.org");
  });

  it("reports a pin no released version satisfies", async () => {
    fs.writeFileSync(path.join(workspace, ".nvmrc"), "99");

    const status = await provisionNodeRuntime({ workspaceDir: workspace, cacheDir, deps: deps() });

    expect(status.state).toBe("failed");
    expect(status.reason).toContain("no released Node version");
  });
});

describe("a network that is not ready at worker boot", () => {
  let workspace: string;
  let cacheDir: string;
  let originalPath: string | undefined;
  let attempts: number;

  function fetchFailed(code: string, message = `${code} nodejs.org`): Error {
    return new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });
  }

  function stubDistFetch(respond: typeof fetch): void {
    vi.spyOn(globalThis, "fetch").mockImplementation(respond);
  }

  function stubResolver(code: string): void {
    vi.spyOn(Resolver.prototype, "resolve4").mockRejectedValue(Object.assign(new Error(code), { code }));
  }

  const productionProbe: Partial<ProvisionDeps> = { probeDistHost };

  function start(overrides: Partial<ProvisionDeps>): void {
    startNodeRuntimeProvisioning({
      workspaceDir: workspace,
      cacheDir,
      deps: {
        currentVersion: () => "v24.15.0",
        probeDistHost: async () => ({ state: "reachable" }),
        listRemoteVersions: async () => [v("22.20.1")],
        install: async (version, dir) => seedCached(dir, `${version.major}.${version.minor}.${version.patch}`),
        ...overrides,
      },
    });
  }

  function listFails(error: Error): Partial<ProvisionDeps> {
    return {
      listRemoteVersions: async () => {
        attempts++;
        throw error;
      },
    };
  }

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "node-rt-net-"));
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "node-rt-netc-"));
    fs.writeFileSync(path.join(workspace, ".nvmrc"), "22");
    originalPath = process.env.PATH;
    attempts = 0;
    resetNodeRuntimeForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetNodeRuntimeForTests();
    process.env.PATH = originalPath;
    for (const d of [workspace, cacheDir]) fs.rmSync(d, { recursive: true, force: true });
  });

  it("activates the pin when the network comes up after a real fetch failed", async () => {
    let connections = 0;
    const server = http.createServer((_req, res) => res.end("ok"));
    server.on("connection", (socket) => {
      if (++connections === 1) socket.destroy();
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const { port } = server.address() as AddressInfo;

    start({
      listRemoteVersions: async () => {
        attempts++;
        await fetch(`http://127.0.0.1:${port}/`, { headers: { connection: "close" } });
        return [v("22.20.1")];
      },
    });
    const status = await whenNodeRuntimeReady();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });

    expect(attempts).toBe(2);
    expect(status).toMatchObject({ state: "provisioned", activeVersion: "22.20.1", mismatch: false });
  });

  it("keeps probing through a slow setup while no request waits", async () => {
    vi.useFakeTimers();
    const readyAt = Date.now() + 30_000;
    stubDistFetch(async () => {
      if (Date.now() < readyAt) throw fetchFailed("EAI_AGAIN");
      return new Response("");
    });
    stubResolver("ECONNREFUSED");
    start({ ...productionProbe, listRemoteVersions: async () => { attempts++; return [v("22.20.1")]; } });

    await vi.advanceTimersByTimeAsync(31_000);

    expect(await whenNodeRuntimeReady()).toMatchObject({ state: "provisioned" });
    expect(attempts).toBe(1);
  });

  it("retries a download that breaks after the version list succeeded", async () => {
    vi.useFakeTimers();
    start({
      install: async (_version, dir) => {
        if (++attempts === 1) throw fetchFailed("UND_ERR_SOCKET", "other side closed");
        return seedCached(dir, "22.20.1");
      },
    });

    await vi.advanceTimersByTimeAsync(1_000);

    expect(await whenNodeRuntimeReady()).toMatchObject({ state: "provisioned" });
    expect(attempts).toBe(2);
  });

  const abortedBy = (signal: AbortSignal | null | undefined): Promise<never> =>
    new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason as Error));
    });

  it.each<[string, typeof fetch, string]>([
    ["refuses connections", async () => { throw fetchFailed("ECONNREFUSED"); }, "fetch failed: ECONNREFUSED"],
    ["hangs", (_url, init) => abortedBy(init?.signal), "timeout"],
  ])("releases a waiting request within 10 s when the network %s for good", async (_name, respond, reason) => {
    // AbortSignal.timeout does not use the faked timers.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("aborted due to timeout", "TimeoutError")), ms);
      return controller.signal;
    });
    vi.useFakeTimers();
    stubDistFetch(respond);
    start({ ...productionProbe, ...listFails(new Error("not reached")) });
    await vi.advanceTimersByTimeAsync(20_000);
    const requestedAt = Date.now();
    const waitForPin = async () => ({ status: await whenNodeRuntimeReady(), heldMs: Date.now() - requestedAt });
    const waited = waitForPin();

    await vi.advanceTimersByTimeAsync(12_000);
    const { status, heldMs } = await waited;

    expect(heldMs).toBeGreaterThan(3_000);
    expect(heldMs).toBeLessThan(10_000);
    expect(attempts).toBe(0);
    expect(status.state).toBe("failed");
    expect(status.reason).toContain(reason);
  });

  it("ends a DNS query that gets no answer with the probe's limit", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const cancel = vi.spyOn(Resolver.prototype, "cancel").mockImplementation(() => {});
    vi.spyOn(Resolver.prototype, "resolve4").mockImplementation(() => abortedBy(controller.signal));
    stubDistFetch(async () => { throw fetchFailed("EAI_AGAIN"); });
    start(productionProbe);
    const waited = whenNodeRuntimeReady();
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).not.toHaveBeenCalled();

    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(cancel).toHaveBeenCalled();
    expect((await waited).state).toBe("failed");
  });

  it("gives up on its own when no request ever arrives", async () => {
    vi.useFakeTimers();
    let probes = 0;
    start({
      probeDistHost: async () => { probes++; return { state: "not-ready", error: fetchFailed("EAI_AGAIN") }; },
    });
    await vi.advanceTimersByTimeAsync(61_000);
    const probesByLimit = probes;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes).toBe(probesByLimit);
    expect((await whenNodeRuntimeReady()).state).toBe("failed");
  });

  it("stops at a host that the resolver refuses, and says so", async () => {
    stubDistFetch(async () => { throw fetchFailed("EAI_AGAIN"); });
    stubResolver("EREFUSED");
    start({ ...productionProbe, ...listFails(new Error("not reached")) });
    const status = await whenNodeRuntimeReady();
    expect(attempts).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(status.reason).toMatch(/: the DNS resolver refuses nodejs\.org.*: fetch failed: EAI_AGAIN nodejs\.org$/);
  });

  it.each([
    ["an unknown host", fetchFailed("ENOTFOUND")],
    ["an HTTP error", new Error("GET https://nodejs.org/dist/index.json → 404")],
    ["a certificate error", fetchFailed("CERT_HAS_EXPIRED")],
  ])("does not retry %s", async (_name, error) => {
    start(listFails(error));
    expect((await whenNodeRuntimeReady()).state).toBe("failed");
    expect(attempts).toBe(1);
  });

  it("needs no network for a cached version", async () => {
    seedCached(cacheDir, "22.9.0");
    stubDistFetch(async () => { throw fetchFailed("EAI_AGAIN"); });
    start(productionProbe);
    expect(await whenNodeRuntimeReady()).toMatchObject({ state: "provisioned", resolvedVersion: "22.9.0" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("gives up on a host that answers when each download still fails", async () => {
    vi.useFakeTimers();
    start(listFails(fetchFailed("ECONNRESET")));
    const waited = whenNodeRuntimeReady();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await waited).toMatchObject({ state: "failed" });
    expect(attempts).toBeGreaterThan(5);
  });

  it("does not retry a checksum mismatch", async () => {
    start({ install: async () => { attempts++; throw new Error("checksum mismatch for node.tar.gz"); } });
    expect((await whenNodeRuntimeReady()).reason).toContain("checksum mismatch");
    expect(attempts).toBe(1);
  });

  it("names the code of a cause that has no message", async () => {
    start(listFails(new TypeError("fetch failed", {
      cause: Object.assign(new AggregateError([], ""), { code: "ENOTFOUND" }),
    })));
    expect((await whenNodeRuntimeReady()).reason).toContain("fetch failed: (ENOTFOUND)");
  });
});

describe("login-shell PATH handoff", () => {
  let workspace: string;
  let cacheDir: string;
  let stateDir: string;
  let originalPath: string | undefined;

  const fakeInstall = async (version: { major: number; minor: number; patch: number }, dir: string) =>
    seedCached(dir, `${version.major}.${version.minor}.${version.patch}`);

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "node-rt-hw-"));
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "node-rt-hc-"));
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "node-rt-hs-"));
    originalPath = process.env.PATH;
    resetNodeRuntimeForTests();
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    delete process.env.SHIPIT_PINNED_NODE;
    for (const d of [workspace, cacheDir, stateDir]) fs.rmSync(d, { recursive: true, force: true });
  });

  it("publishes the pinned bin dir for login shells", async () => {
    fs.writeFileSync(path.join(workspace, ".nvmrc"), "22");
    await provisionNodeRuntime({
      workspaceDir: workspace,
      cacheDir,
      stateDir,
      deps: {
        currentVersion: () => "v24.15.0",
        probeDistHost: async () => ({ state: "reachable" }),
        listRemoteVersions: async () => [v("22.20.1")],
        install: fakeInstall,
      },
    });
    const published = fs.readFileSync(path.join(stateDir, PATH_HANDOFF_FILE), "utf-8");
    expect(published).toBe(path.join(cacheDir, installDirName(v("22.20.1"), ARCH), "bin"));
  });

  it("retracts a stale handoff when the repo no longer pins anything", async () => {
    fs.writeFileSync(path.join(stateDir, PATH_HANDOFF_FILE), "/stale/bin");
    const status = await provisionNodeRuntime({
      workspaceDir: workspace,
      cacheDir,
      stateDir,
      deps: { currentVersion: () => "v24.15.0" },
    });
    expect(status.state).toBe("no-pin");
    expect(fs.existsSync(path.join(stateDir, PATH_HANDOFF_FILE))).toBe(false);
  });

  it("retracts the handoff when the pin can't be honored", async () => {
    fs.writeFileSync(path.join(stateDir, PATH_HANDOFF_FILE), "/stale/bin");
    fs.writeFileSync(path.join(workspace, ".nvmrc"), "18");
    const status = await provisionNodeRuntime({
      workspaceDir: workspace,
      cacheDir,
      stateDir,
      deps: {
        currentVersion: () => "v24.15.0",
        probeDistHost: async () => ({ state: "reachable" }),
        listRemoteVersions: async () => [v("18.20.4")],
        install: fakeInstall,
      },
    });
    expect(status.state).toBe("below-floor");
    expect(fs.existsSync(path.join(stateDir, PATH_HANDOFF_FILE))).toBe(false);
  });
});

describe("findComposeNodeConflicts", () => {
  let workspace: string;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "node-rt-compose-"));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  function writeCompose(body: string): void {
    fs.writeFileSync(path.join(workspace, "docker-compose.yml"), body);
  }

  it("reports a service pinned to a different Node major", () => {
    writeCompose("services:\n  web:\n    image: node:22\n");
    expect(findComposeNodeConflicts(workspace, 24)).toEqual([
      { service: "web", image: "node:22", major: 22 },
    ]);
  });

  it("says nothing when the majors agree", () => {
    writeCompose("services:\n  web:\n    image: node:22-alpine\n");
    expect(findComposeNodeConflicts(workspace, 22)).toEqual([]);
  });

  it("handles tag suffixes and registry prefixes", () => {
    writeCompose(
      "services:\n  a:\n    image: node:20-bookworm-slim\n  b:\n    image: docker.io/library/node:18.20.4\n",
    );
    expect(findComposeNodeConflicts(workspace, 24).map((c) => c.major).sort()).toEqual([18, 20]);
  });

  it("ignores services that pin no Node major", () => {
    writeCompose(
      "services:\n  db:\n    image: postgres:16\n  app:\n    image: node:latest\n  built:\n    build: .\n",
    );
    expect(findComposeNodeConflicts(workspace, 24)).toEqual([]);
  });

  it("is silent when there is no compose file or it is unparseable", () => {
    expect(findComposeNodeConflicts(workspace, 24)).toEqual([]);
    writeCompose("services: [this is not: a map\n");
    expect(findComposeNodeConflicts(workspace, 24)).toEqual([]);
  });
});

describe("formatNodeRuntimeNotice", () => {
  const base = {
    pinSource: null,
    pinRaw: null,
    resolvedVersion: null,
    activeVersion: "24.15.0",
    imageVersion: "24.15.0",
    reason: null,
    mismatch: false,
    composeNodeConflicts: [],
  };

  it("says nothing for the sessions that are fine — which is almost all of them", () => {
    expect(formatNodeRuntimeNotice({ ...base, state: "no-pin" })).toBeNull();
    expect(formatNodeRuntimeNotice({ ...base, state: "satisfied" })).toBeNull();
    expect(
      formatNodeRuntimeNotice({
        ...base,
        state: "provisioned",
        activeVersion: "22.20.1",
        resolvedVersion: "22.20.1",
        pinRaw: "22",
        pinSource: ".nvmrc",
      }),
    ).toBeNull();
  });

  it("fires on every un-honored state, not just a failed download", () => {
    for (const state of ["failed", "unsupported", "below-floor"] as const) {
      const notice = formatNodeRuntimeNotice({
        ...base,
        state,
        mismatch: true,
        pinRaw: "22",
        pinSource: ".nvmrc",
      });
      expect(notice, state).not.toBeNull();
    }
  });

  it("carries what the agent needs to act on", () => {
    const notice = formatNodeRuntimeNotice({
      ...base,
      state: "failed",
      mismatch: true,
      pinSource: ".nvmrc",
      pinRaw: "22",
      resolvedVersion: "22.20.1",
      reason: "getaddrinfo EAI_AGAIN nodejs.org",
    })!;
    expect(notice.startsWith("<system>")).toBe(true);
    expect(notice.trimEnd().endsWith("</system>")).toBe(true);
    expect(notice).toContain("24.15.0");
    expect(notice).toContain("22 (.nvmrc)");
    expect(notice).toContain("22.20.1");
    expect(notice).toContain("EAI_AGAIN");
  });

  it("omits the rows it has no value for", () => {
    const notice = formatNodeRuntimeNotice({ ...base, state: "failed", mismatch: true })!;
    expect(notice).not.toContain("repo pin:");
    expect(notice).not.toContain("wanted:");
    expect(notice).not.toContain("reason:");
  });
});

describe("prefixPromptWithNotice", () => {
  const notice = "<system>\nheads up\n</system>";

  it("leads with the notice so the agent reads it before the request", () => {
    expect(prefixPromptWithNotice("fix the build", notice)).toBe(`${notice}\n\nfix the build`);
  });

  it("keeps a slash command at position 0 or the CLI stops parsing it", () => {
    expect(prefixPromptWithNotice("/compact", notice)).toBe(`/compact\n\n${notice}`);
    expect(prefixPromptWithNotice("  /code-review now", notice))
      .toBe(`  /code-review now\n\n${notice}`);
  });

  it("does not mistake a path or division for a slash command", () => {
    expect(prefixPromptWithNotice("/ is the root", notice).startsWith(notice)).toBe(true);
  });
});

describe("listCachedVersions", () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "node-rt-list-"));
  });

  afterEach(() => {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it("returns nothing for a missing cache dir", () => {
    expect(listCachedVersions(path.join(cacheDir, "nope"), ARCH)).toEqual([]);
  });

  it("skips a half-extracted tree left by a crash", () => {
    fs.mkdirSync(path.join(cacheDir, installDirName(v("22.20.1"), ARCH)), { recursive: true });
    expect(listCachedVersions(cacheDir, ARCH)).toEqual([]);
  });

  it("ignores unrelated entries and other architectures", () => {
    fs.mkdirSync(path.join(cacheDir, "npm"), { recursive: true });
    fs.mkdirSync(path.join(cacheDir, "node-v22.20.1-linux-sparc", "bin"), { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "node-v22.20.1-linux-sparc", "bin", "node"), "");
    expect(listCachedVersions(cacheDir, ARCH)).toEqual([]);
  });

  it("finds a complete toolchain", () => {
    const dir = path.join(cacheDir, installDirName(v("22.20.1"), ARCH), "bin");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "node"), "");
    expect(listCachedVersions(cacheDir, ARCH)).toEqual([v("22.20.1")]);
  });
});

describe("resolveNodeCacheDir", () => {
  it("prefers the shared dep cache when it is a real mount", () => {
    expect(resolveNodeCacheDir("/dep-cache", "/session-state", () => true)).toBe(
      "/dep-cache/node-versions",
    );
  });

  it("falls back to the state dir when the mount is absent", () => {
    expect(resolveNodeCacheDir("/dep-cache", "/session-state", () => false)).toBe(
      path.join("/session-state", "node-versions"),
    );
  });

  it("does not treat a plain directory as the shared cache", () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "dep-cache-"));
    try {
      expect(isMountPoint(plain)).toBe(false);
      expect(resolveNodeCacheDir(plain, "/session-state")).toBe("/session-state/node-versions");
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});
