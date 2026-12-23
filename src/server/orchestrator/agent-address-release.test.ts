import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELEASED_ADDRESS_MS } from "./agent-address-release.js";
import { createPreviewCallerCheck } from "./api-container-guard.js";
import { SessionContainerManager, type SessionContainer } from "./session-container.js";

const A = "aa11bb22-cc33-dd44-ee55-ff6677889900";
const B = "bb11bb22-cc33-dd44-ee55-ff6677889900";
const MAIN = "shipit-test";
const SESSION_NET = `shipit-session-${A}`;
const DOCKER_NET = `shipit-session-${A.slice(0, 12)}`;
const PRIMARY = "172.18.0.5";
const ON_SESSION_NET = "172.31.0.2";
const ON_DOCKER_NET = "172.32.0.2";
const BROWSER = "10.0.0.9";

interface FakeContainer { id: string; labels: Record<string, string>; networks: Map<string, string>; running: boolean }

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Docker as far as addresses go. Each `gate` holds one call back; a reading call has its answer by then. */
function fakeDocker() {
  const containers = new Map<string, FakeContainer>();
  const networks = new Map<string, { subnet: string; next: number }>();
  const events = new EventEmitter();
  const gate: Partial<Record<"stop" | "list" | "inspect" | "networkRemove" | "networkInspect" | "disconnect" | "cleanup", Promise<void>>> = {};
  const missing = (what: string) => Object.assign(new Error(`no such ${what}`), { statusCode: 404 });
  const networksOf = (c: FakeContainer) =>
    Object.fromEntries([...c.networks].map(([name, IPAddress]) => [name, { IPAddress }]));
  const state = { fail: false };
  const docker = {
    listContainers: vi.fn(async (args: { all?: boolean; filters?: { label?: string[] } } = {}) => {
      if (state.fail) throw new Error("dockerd unavailable");
      const wanted = args.filters?.label ?? [];
      const answer = [...containers.values()]
        .filter((c) => args.all || c.running)
        .filter((c) => wanted.every((label) => {
          const [key, value] = label.split("=", 2);
          return key in c.labels && (value === undefined || c.labels[key] === value);
        }))
        .map((c) => ({
          Id: c.id, Labels: c.labels, State: c.running ? "running" : "exited",
          NetworkSettings: { Networks: c.running ? networksOf(c) : {} },
        }));
      if (!args.all) await gate.list;
      return answer;
    }),
    getContainer: (id: string) => ({
      inspect: async () => {
        const c = containers.get(id);
        if (!c) throw missing("container");
        const answer = { State: { Running: c.running }, NetworkSettings: { Networks: networksOf(c) } };
        await gate.inspect;
        return answer;
      },
      stop: async () => {
        await gate.stop;
        const c = containers.get(id);
        if (c) c.running = false;
      },
      remove: async () => { containers.delete(id); },
    }),
    getNetwork: (name: string) => ({
      inspect: async () => {
        const net = networks.get(name);
        await gate.networkInspect;
        if (!net) throw missing("network");
        const members = [...containers.values()].filter((c) => c.networks.has(name));
        return {
          Internal: false,
          IPAM: { Config: [{ Subnet: net.subnet }] },
          Containers: Object.fromEntries(members.map((c) => [c.id, {}])),
        };
      },
      connect: async ({ Container }: { Container: string }) => {
        const net = networks.get(name);
        if (!net) throw missing("network");
        containers.get(Container)?.networks.set(name, net.subnet.replace(/\.0\/16$/, `.${net.next++}`));
      },
      disconnect: async ({ Container }: { Container: string }) => {
        await gate.disconnect;
        if (!containers.get(Container)?.networks.delete(name)) throw missing("endpoint");
      },
      remove: async () => {
        await gate.networkRemove;
        networks.delete(name);
      },
    }),
    listNetworks: async () => { await gate.cleanup; return []; },
    listVolumes: async () => ({ Volumes: [] }),
    getEvents: async () => events,
  };
  return { docker, containers, networks, events, gate, state };
}

describe("an address that an agent container gives up", () => {
  let fake: ReturnType<typeof fakeDocker>;
  let manager: SessionContainerManager;
  let tracked: Map<string, SessionContainer>;

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fake = fakeDocker();
    fake.networks.set(MAIN, { subnet: "172.18.0.0/16", next: 6 });
    fake.networks.set(SESSION_NET, { subnet: "172.31.0.0/16", next: 3 });
    fake.networks.set(DOCKER_NET, { subnet: "172.32.0.0/16", next: 3 });
    fake.containers.set("agent-a", {
      id: "agent-a",
      labels: { "shipit-session-id": A },
      networks: new Map([[MAIN, PRIMARY], [SESSION_NET, ON_SESSION_NET], [DOCKER_NET, ON_DOCKER_NET]]),
      running: true,
    });
    manager = new SessionContainerManager({
      docker: fake.docker as never, imageName: "worker:test", networkName: MAIN, skipHealthCheck: true,
    });
    tracked = (manager as unknown as { containers: Map<string, SessionContainer> }).containers;
    tracked.set(A, {
      id: "agent-a", sessionId: A, containerIp: PRIMARY, workerUrl: `http://${PRIMARY}:9100`, status: "running",
      hostWorkspaceDir: "/x", dockerAccess: true,
      otherAddresses: new Map([[ON_SESSION_NET, SESSION_NET], [ON_DOCKER_NET, DOCKER_NET]]),
    });
  });

  afterEach(async () => {
    await manager.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const agentAt = (ip: string) => manager.getSessionByContainerIp(ip)?.sessionId;
  const giveTo = (ip: string, network: string) => {
    fake.containers.set("service-b", {
      id: "service-b", labels: { "shipit-parent-session": B }, networks: new Map([[network, ip]]), running: true,
    });
  };
  const refusedPreviews = async (ip: string) => {
    const check = createPreviewCallerCheck({ containerManager: manager, ownAddresses: () => [] });
    return Promise.all([A, B].map(async (id) => (await check(ip, id)) !== undefined));
  };
  const beginListing = () => (manager as unknown as { refreshContainerOriginIndex(): Promise<void> }).refreshContainerOriginIndex();

  it("stops being the agent's before a teardown stops the container", async () => {
    const stopping = deferred();
    fake.gate.stop = stopping.promise;
    const done = manager.destroy(A);
    await vi.waitFor(() => expect(tracked.get(A)?.status).toBe("stopping"));

    for (const ip of [PRIMARY, ON_SESSION_NET, ON_DOCKER_NET]) expect(agentAt(ip)).toBeUndefined();
    // A listing during the stop still shows the container.
    await beginListing();
    for (const ip of [PRIMARY, ON_SESSION_NET, ON_DOCKER_NET]) expect(agentAt(ip)).toBeUndefined();

    stopping.resolve();
    await done;
  });

  it("belongs to the next container that has it, also while the old session's teardown goes on", async () => {
    // Known to the index, and fresh.
    expect(await manager.getSessionByAnyContainerIp(BROWSER)).toBeUndefined();
    const cleaning = deferred();
    fake.gate.cleanup = cleaning.promise;
    const done = manager.destroy(A);
    await vi.waitFor(() => expect(fake.containers.get("agent-a")?.running).toBe(false));
    await new Promise((resolve) => setImmediate(resolve));
    giveTo(PRIMARY, MAIN);

    expect(tracked.has(A)).toBe(true);
    expect(await manager.getSessionByAnyContainerIp(PRIMARY)).toEqual({ sessionId: B });
    expect(await refusedPreviews(PRIMARY)).toEqual([true, false]);

    cleaning.resolve();
    await done;
  });

  it("does not lend the next container's session to a request that the leaving agent sent", async () => {
    const stopping = deferred();
    fake.gate.stop = stopping.promise;
    const done = manager.destroy(A);
    await vi.waitFor(() => expect(tracked.get(A)?.status).toBe("stopping"));
    const listing = deferred();
    fake.gate.list = listing.promise;
    const older = beginListing();
    const lookup = manager.getSessionByAnyContainerIp(PRIMARY);
    fake.containers.get("agent-a")!.running = false;
    giveTo(PRIMARY, MAIN);
    stopping.resolve();
    await done;
    listing.resolve();
    await older;

    expect(await lookup).toEqual({ sessionId: A, uncertain: true });
    expect(await manager.getSessionByAnyContainerIp(PRIMARY)).toEqual({ sessionId: B });
  });

  it("is released again before the removal when the stop failed", async () => {
    const { getContainer } = fake.docker;
    const atRemoval: (string | undefined)[] = [];
    fake.docker.getContainer = (id) => ({
      ...getContainer(id),
      stop: async () => { throw new Error("daemon busy"); },
      remove: async () => {
        atRemoval.push(agentAt(ON_SESSION_NET));
        fake.containers.delete(id);
      },
    });
    const cleaning = deferred();
    fake.gate.cleanup = cleaning.promise;
    const done = manager.destroy(A);
    await vi.waitFor(() => expect(tracked.get(A)?.status).toBe("stopping"));
    await new Promise((resolve) => setImmediate(resolve));
    // The container still runs, so a listing gives it its addresses back.
    await beginListing();
    expect(agentAt(ON_SESSION_NET)).toBe(A);
    cleaning.resolve();
    await done;

    expect(atRemoval).toEqual([undefined]);
  });

  it("stays the agent's when a listing began before the container started", async () => {
    const sc = tracked.get(A)!;
    sc.containerIp = "";
    sc.otherAddresses = undefined;
    fake.containers.get("agent-a")!.running = false;
    const listing = deferred();
    fake.gate.list = listing.promise;
    const listed = beginListing();
    fake.containers.get("agent-a")!.running = true;
    sc.containerIp = PRIMARY;
    listing.resolve();
    await listed;

    expect(agentAt(PRIMARY)).toBe(A);
  });

  it("is not lost without a trace when a listing shows that the agent left a network by itself", async () => {
    fake.containers.get("agent-a")!.networks.delete(SESSION_NET);
    await beginListing();

    expect(agentAt(ON_SESSION_NET)).toBeUndefined();
    expect(agentAt(ON_DOCKER_NET)).toBe(A);
    expect(await manager.getSessionByAnyContainerIp(ON_SESSION_NET)).toEqual({ sessionId: A, uncertain: true });
  });

  it.each([
    ["a teardown", async () => { await manager.destroy(A); }],
    ["an agent container that ended by itself", async () => {
      await manager.startHealthMonitor();
      fake.containers.get("agent-a")!.running = false;
      fake.events.emit("data", Buffer.from(JSON.stringify({
        Action: "die", Actor: { ID: "agent-a", Attributes: { "shipit-session-id": A, exitCode: "1" } },
      })));
    }],
    ["a container found gone", async () => {
      fake.containers.get("agent-a")!.running = false;
      expect(await manager.markContainerGone(A, "agent-a")).toBe(true);
    }],
  ])("is never the browser after %s, for a request that was still on its way", async (_name, end) => {
    expect(await manager.getSessionByAnyContainerIp(BROWSER)).toBeUndefined();
    await end();

    expect(tracked.has(A)).toBe(false);
    expect(await manager.getSessionByAnyContainerIp(PRIMARY)).toEqual({ sessionId: A, uncertain: true });
    expect(await refusedPreviews(PRIMARY)).toEqual([true, true]);
    fake.state.fail = true;
    await beginListing();
    expect(await manager.getSessionByAnyContainerIp(PRIMARY)).toEqual({ sessionId: A, uncertain: true });
  });

  it("is an ordinary address again once a later listing shows it free", async () => {
    vi.useFakeTimers({ toFake: ["performance", "Date"] });
    await manager.destroy(A);
    vi.advanceTimersByTime(RELEASED_ADDRESS_MS - 1);
    expect(await manager.getSessionByAnyContainerIp(PRIMARY)).toEqual({ sessionId: A, uncertain: true });
    vi.advanceTimersByTime(1);
    expect(await manager.getSessionByAnyContainerIp(PRIMARY)).toBeUndefined();
  });

  it("goes with its network alone when ShipIt removes the session network", async () => {
    const removing = deferred();
    fake.gate.networkRemove = removing.promise;
    const done = manager.resetSessionNetwork(A);
    await vi.waitFor(() => expect(fake.containers.get("agent-a")!.networks.has(SESSION_NET)).toBe(false));

    expect(agentAt(ON_SESSION_NET)).toBeUndefined();
    expect(agentAt(PRIMARY)).toBe(A);
    expect(agentAt(ON_DOCKER_NET)).toBe(A);

    removing.resolve();
    await done;
    giveTo(ON_SESSION_NET, `shipit-session-${B}`);
    expect(await manager.getSessionByAnyContainerIp(ON_SESSION_NET)).toEqual({ sessionId: B });
  });

  it("is not put back by a listing that began before the removal", async () => {
    const listing = deferred();
    fake.gate.list = listing.promise;
    const listed = beginListing();
    await manager.resetSessionNetwork(A);
    listing.resolve();
    await listed;

    expect(agentAt(ON_SESSION_NET)).toBeUndefined();
    expect(agentAt(ON_DOCKER_NET)).toBe(A);
  });

  it("is not put back by an inspection that began before the removal", async () => {
    const inspecting = deferred();
    fake.gate.inspect = inspecting.promise;
    const joined = manager.connectToNetwork(A, DOCKER_NET);
    await vi.waitFor(() => expect(fake.networks.get(DOCKER_NET)!.next).toBe(4));
    await new Promise((resolve) => setImmediate(resolve));
    await manager.resetSessionNetwork(A);
    inspecting.resolve();
    await joined;

    expect(agentAt(ON_SESSION_NET)).toBeUndefined();
    // Asked again after the removal, so the new address is not lost.
    expect(agentAt("172.32.0.3")).toBe(A);
  });

  it("is not put back by a listing that began before the disconnect took effect", async () => {
    const disconnecting = deferred();
    fake.gate.disconnect = disconnecting.promise;
    const removed = manager.resetSessionNetwork(A);
    await vi.waitFor(() => expect(agentAt(ON_SESSION_NET)).toBeUndefined());
    const listing = deferred();
    fake.gate.list = listing.promise;
    const listed = beginListing();
    disconnecting.resolve();
    await removed;
    listing.resolve();
    await listed;

    expect(agentAt(ON_SESSION_NET)).toBeUndefined();
  });

  it("does not lose a new address to a listing that began before the agent joined", async () => {
    await manager.resetSessionNetwork(A);
    const listing = deferred();
    fake.gate.list = listing.promise;
    const listed = beginListing();
    fake.networks.set(SESSION_NET, { subnet: "172.31.0.0/16", next: 9 });
    await manager.connectToNetwork(A, SESSION_NET);
    listing.resolve();
    await listed;

    expect(agentAt("172.31.0.9")).toBe(A);
  });

  it.each([
    ["a later listing omits the agent", async () => { await beginListing(); }],
    ["the event stream comes back", async () => {
      manager.emit("health_monitor_resumed", { gapMs: 1 });
      await vi.waitFor(() => expect(agentAt(PRIMARY)).toBeUndefined());
    }],
    ["the event stream comes back during an older listing", async () => {
      fake.containers.get("agent-a")!.running = true;
      const listing = deferred();
      fake.gate.list = listing.promise;
      const older = beginListing();
      fake.containers.get("agent-a")!.running = false;
      manager.emit("health_monitor_resumed", { gapMs: 1 });
      listing.resolve();
      await older;
      await vi.waitFor(() => expect(agentAt(PRIMARY)).toBeUndefined());
    }],
    ["the event stream opens for the first time", async () => {
      await manager.startHealthMonitor();
      await vi.waitFor(() => expect(agentAt(PRIMARY)).toBeUndefined());
    }],
  ])("does not stay the agent's when its exit was missed and %s", async (_name, notice) => {
    fake.containers.get("agent-a")!.running = false;
    await notice();

    for (const ip of [PRIMARY, ON_SESSION_NET, ON_DOCKER_NET]) expect(agentAt(ip)).toBeUndefined();
    expect(await manager.getSessionByAnyContainerIp(PRIMARY)).toEqual({ sessionId: A, uncertain: true });
  });

  it("stays refused for a lookup that began within the time limit and ends after it", async () => {
    vi.useFakeTimers({ toFake: ["performance", "Date"] });
    await manager.destroy(A);
    vi.advanceTimersByTime(RELEASED_ADDRESS_MS - 1);
    const listing = deferred();
    fake.gate.list = listing.promise;
    const older = beginListing();
    const lookup = manager.getSessionByAnyContainerIp(PRIMARY);
    vi.advanceTimersByTime(10);
    listing.resolve();
    await older;

    expect(await lookup).toEqual({ sessionId: A, uncertain: true });
    expect(await manager.getSessionByAnyContainerIp(PRIMARY)).toBeUndefined();
  });

  it("keeps a network's range when only that inspection fails", async () => {
    vi.stubEnv("SESSION_EGRESS_ENFORCE", "1");
    try {
      await manager.prepareComposeServiceStart(A, []);
      const { getNetwork } = fake.docker;
      fake.docker.getNetwork = (name) => (name === SESSION_NET
        ? { ...getNetwork(name), inspect: async () => { throw Object.assign(new Error("daemon busy"), { statusCode: 500 }); } }
        : getNetwork(name));
      await manager.prepareComposeServiceStart(A, []);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(manager.isLikelySessionContainerIp("172.31.0.77")).toBe(true);
    expect(manager.isLikelySessionContainerIp("172.32.0.77")).toBe(true);
  });

  it("does not lose a network's range to an inspection that began before the network", async () => {
    vi.stubEnv("SESSION_EGRESS_ENFORCE", "1");
    try {
      fake.networks.delete(SESSION_NET);
      const inspecting = deferred();
      fake.gate.networkInspect = inspecting.promise;
      const older = manager.prepareComposeServiceStart(A, []);
      fake.gate.networkInspect = undefined;
      fake.networks.set(SESSION_NET, { subnet: "172.31.0.0/16", next: 3 });
      await manager.prepareComposeServiceStart(A, []);
      inspecting.resolve();
      await older;
    } finally {
      vi.unstubAllEnvs();
    }
    expect(manager.isLikelySessionContainerIp("172.31.0.77")).toBe(true);
  });

  it("does not keep refusing the browser on a range whose network has gone", async () => {
    vi.stubEnv("SESSION_EGRESS_ENFORCE", "1");
    try {
      await manager.prepareComposeServiceStart(A, []);
    } finally {
      vi.unstubAllEnvs();
    }
    fake.networks.delete(SESSION_NET);
    expect(await manager.getSessionByAnyContainerIp("172.31.0.77")).toEqual({ sessionId: A, uncertain: true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(await manager.getSessionByAnyContainerIp("172.31.0.77")).toBeUndefined();
  });

  it("does not take a service for another session's agent by a label that the repository wrote", async () => {
    fake.containers.set("service-b", {
      id: "service-b", labels: { "shipit-parent-session": B, "shipit-session-id": A }, networks: new Map([[MAIN, "172.18.0.44"]]), running: true,
    });
    // The first of the two listings can miss a container that the second one shows.
    const { listContainers } = fake.docker;
    fake.docker.listContainers = vi.fn(async (args) =>
      args?.filters?.label?.[0] === "shipit-parent-session" ? [] : listContainers(args)) as never;
    expect(await manager.getSessionByAnyContainerIp("172.18.0.44")).toEqual({ sessionId: B });
  });

  it("is the agent's again when the agent gets it back", async () => {
    await manager.resetSessionNetwork(A);
    fake.networks.set(SESSION_NET, { subnet: "172.31.0.0/16", next: 2 });
    await manager.connectToNetwork(A, SESSION_NET);

    expect(agentAt(ON_SESSION_NET)).toBe(A);
  });

  it("lets go of a stale address before it joins the network again", async () => {
    fake.containers.get("agent-a")!.networks.delete(SESSION_NET);
    const disconnecting = deferred();
    fake.gate.disconnect = disconnecting.promise;
    const joined = manager.ensureConnectedToSessionNetwork(A, SESSION_NET);
    await vi.waitFor(() => expect(agentAt(ON_SESSION_NET)).toBeUndefined());
    expect(fake.networks.get(SESSION_NET)!.next).toBe(3);
    disconnecting.resolve();
    await joined;

    expect(agentAt(ON_SESSION_NET)).toBeUndefined();
    expect(agentAt("172.31.0.3")).toBe(A);
  });

  it("makes no miss count as absence while the agent joins a network", async () => {
    expect(await manager.getSessionByAnyContainerIp(BROWSER)).toBeUndefined();
    const inspecting = deferred();
    fake.gate.inspect = inspecting.promise;
    // A network whose range ShipIt has not read yet.
    fake.networks.set("shipit-session-new", { subnet: "172.33.0.0/16", next: 2 });
    const joined = manager.connectToNetwork(A, "shipit-session-new");
    await vi.waitFor(() => expect(fake.networks.get("shipit-session-new")!.next).toBe(3));

    expect(await manager.getSessionByAnyContainerIp("172.33.0.2")).toEqual({ sessionId: A });
    inspecting.resolve();
    await joined;
  });

  it("refuses a service that ended before Docker could list it, while its network exists", async () => {
    vi.stubEnv("SESSION_EGRESS_ENFORCE", "1");
    try {
      await manager.prepareComposeServiceStart(A, []);
    } finally {
      vi.unstubAllEnvs();
    }
    manager.noteContainerTopologyChanged();
    expect(await refusedPreviews("172.31.0.77")).toEqual([true, true]);

    // Docker can give the range to another network once this session's are gone.
    fake.networks.delete(SESSION_NET);
    fake.networks.delete(DOCKER_NET);
    await manager.destroy(A);
    expect(manager.isLikelySessionContainerIp("172.31.0.77")).toBe(false);
  });
});
