import { describe, expect, it, vi } from "vitest";
import type Docker from "dockerode";
import {
  COMPOSE_NETNS_HOLDER_LABEL,
  ensureNetnsHolders,
  pruneNetnsHolders,
  releaseNetnsHolders,
  retireNetnsHolders,
  startClosure,
  takeServiceNamespaces,
  waitForHolderListeners,
  type ServiceNamespaceSpec,
} from "./compose-netns-holder.js";

const SESSION = "0123456789abcdef";
const NETWORK = `shipit-session-${SESSION}`;

function take(services: Record<string, Record<string, unknown>>): Map<string, ServiceNamespaceSpec> {
  return new Map(takeServiceNamespaces(new Map(Object.entries(services))).map((spec) => [spec.service, spec]));
}

describe("takeServiceNamespaces", () => {
  it("moves every network field to the holder, which Docker refuses beside a container network mode", () => {
    const web: Record<string, unknown> = {
      image: "node:24",
      container_name: "my-web",
      networks: { front: null },
      hostname: "web.local",
      domainname: "example",
      extra_hosts: ["db.local=10.0.0.5", "gw:host-gateway"],
      dns: "9.9.9.9",
      dns_search: ["corp"],
      dns_opt: ["ndots:2"],
      expose: ["3000"],
      sysctls: { "net.core.somaxconn": 1024, "kernel.shm_rmid_forced": 1 },
    };
    expect(take({ web }).get("web")).toEqual({
      service: "web",
      aliases: ["my-web", "web"],
      hostname: "web.local",
      domainname: "example",
      extraHosts: ["db.local:10.0.0.5", "gw:host-gateway"],
      dns: ["9.9.9.9"],
      dnsSearch: ["corp"],
      dnsOptions: ["ndots:2"],
      sysctls: { "net.core.somaxconn": "1024" },
    });
    expect(web).toEqual({ image: "node:24", container_name: "my-web", sysctls: { "kernel.shm_rmid_forced": "1" } });
  });

  it("gives the target of a link its alias", () => {
    const app: Record<string, unknown> = { links: ["db:database", "cache"] };
    const specs = take({ app, db: {}, cache: {} });
    expect(specs.get("db")?.aliases).toEqual(["database", "db"]);
    expect(specs.get("cache")?.aliases).toEqual(["cache"]);
    expect(app.links).toBeUndefined();
  });

  it("reads links from the whole project, so a holder does not depend on what else starts", () => {
    const [db] = takeServiceNamespaces(new Map([["db", {}]]), [{ links: ["db:database"] }, null]);
    expect(db.aliases).toEqual(["database", "db"]);
  });

  it("takes an interpolated link from its resolved definition", () => {
    const specs = takeServiceNamespaces(
      new Map<string, Record<string, unknown>>([["db", {}], ["app", { links: ["db:database"] }]]),
      [{ links: ["db:$DB_ALIAS"] }],
    );
    expect(specs.find((spec) => spec.service === "db")?.aliases).toEqual(["database", "db"]);
  });

  it.each([
    ["several replicas", { deploy: { replicas: 2 } }],
    ["a scale", { scale: 3 }],
    ["its own network mode", { network_mode: "service:db" }],
  ])("leaves a service with %s as it is", (_what, svc) => {
    const before = structuredClone(svc);
    expect(take({ web: svc }).size).toBe(0);
    expect(svc).toEqual(before);
  });
});

it.each([
  ["always", "unless-stopped"],
  ["on-failure:3", "on-failure:3"],
])("a service on a holder with `restart: %s` gets %s, so a stopped one stays stopped", (declared, passed) => {
  const web: Record<string, unknown> = { restart: declared };
  take({ web });
  expect(web.restart).toBe(passed);
});

it("startClosure follows both depends_on forms", () => {
  const definitions = new Map<string, Record<string, unknown>>([
    ["web", { depends_on: { api: { condition: "service_started" } } }],
    ["api", { depends_on: ["db"] }],
    ["db", {}],
    ["other", {}],
  ]);
  expect([...startClosure(["web"], definitions)].sort()).toEqual(["api", "db", "web"]);
});

interface FakeContainer {
  Id: string;
  State: string;
  Labels: Record<string, string>;
  HostConfig?: { NetworkMode: string };
  NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
}

function fakeDocker(opts: { network?: boolean; startFails?: string } = {}) {
  const containers = new Map<string, FakeContainer>();
  const removed: string[] = [];
  const signals: string[] = [];
  const networks: Docker.NetworkCreateOptions[] = [];
  const requests: Docker.ContainerCreateOptions[] = [];
  let created = 0;
  const docker = {
    getNetwork: () => ({
      inspect: async () => {
        if (!opts.network && networks.length === 0) throw Object.assign(new Error("no such network"), { statusCode: 404 });
        return {};
      },
    }),
    createNetwork: async (request: Docker.NetworkCreateOptions) => { networks.push(request); },
    listContainers: async ({ filters }: { filters: { label: string[] } }) => [...containers.values()].filter((entry) =>
      !filters.label[0].startsWith("shipit-egress-resolver") || "shipit-egress-resolver" in entry.Labels),
    createContainer: async (request: Docker.ContainerCreateOptions) => {
      requests.push(request);
      const id = `holder-${++created}`;
      containers.set(id, {
        Id: id, State: "created", Labels: request.Labels ?? {},
        NetworkSettings: { Networks: { [NETWORK]: { IPAddress: "172.20.0.2" } } },
      });
      return {
        id,
        start: async () => {
          if (opts.startFails === request.Labels?.[COMPOSE_NETNS_HOLDER_LABEL]) throw new Error("no subnet");
          // A slow daemon: other holders are still being made when one fails.
          await new Promise((resolve) => setTimeout(resolve, 5));
          containers.get(id)!.State = "running";
        },
      };
    },
    getContainer: (id: string) => ({
      remove: async () => { removed.push(id); containers.delete(id); },
      kill: async ({ signal }: { signal: string }) => { signals.push(`${id} ${signal}`); },
      inspect: async () => { throw Object.assign(new Error("gone"), { statusCode: 404 }); },
    }),
  };
  return { docker: docker as unknown as Docker, containers, removed, signals, networks, requests };
}

function ensure(docker: Docker, services: Record<string, Record<string, unknown>>, policy: Partial<{ dns: boolean; proxy: boolean }> = {}) {
  return ensureNetnsHolders({
    docker, sessionId: SESSION, sidecarImage: "egress:test", specs: [...take(services).values()],
    dnsEnabled: policy.dns ?? true, proxyEnabled: policy.proxy ?? true, labels: { "shipit-stack": "prod" },
  });
}

describe("ensureNetnsHolders", () => {
  it("starts a holder without capabilities on the internal session network only", async () => {
    const { docker, networks, requests } = fakeDocker();
    expect([...(await ensure(docker, { web: {} })).holders]).toEqual([["web", "holder-1"]]);
    expect(networks).toEqual([expect.objectContaining({
      Name: NETWORK, Internal: true, Options: { "com.docker.network.bridge.inhibit_ipv4": "true" },
    })]);
    // The Docker proxy gives the session what carries this label on a network.
    expect(networks[0].Labels).not.toHaveProperty("shipit-parent-session");
    expect(requests[0]).toMatchObject({
      Image: "egress:test",
      StopSignal: "SIGKILL",
      Labels: { [COMPOSE_NETNS_HOLDER_LABEL]: "web", "shipit-parent-session": SESSION, "shipit-stack": "prod" },
      HostConfig: {
        NetworkMode: NETWORK, Dns: ["192.0.2.1"], CapDrop: ["ALL"],
        Sysctls: { "net.ipv4.conf.all.route_localnet": "1" },
      },
      NetworkingConfig: { EndpointsConfig: { [NETWORK]: { Aliases: ["web"] } } },
    });
    // Compose reads every container with its config hash as a service.
    expect(requests[0].Labels).not.toHaveProperty("com.docker.compose.config-hash");
  });

  it("keeps the project's own DNS in an open session", async () => {
    const { docker, requests } = fakeDocker({ network: true });
    await ensure(docker, { web: { dns: ["9.9.9.9"] } }, { dns: false, proxy: false });
    expect(requests[0].HostConfig).toMatchObject({ Dns: ["9.9.9.9"], Sysctls: {} });
  });

  it("keeps a running holder, so Compose does not recreate the service on it", async () => {
    const { docker, removed, requests } = fakeDocker();
    const { holders: first } = await ensure(docker, { web: {}, db: {} });
    const again = await ensure(docker, { db: {}, web: {} });
    expect([...again.holders].sort()).toEqual([...first].sort());
    expect(again.replaced).toEqual([]);
    expect(requests).toHaveLength(2);
    expect(removed).toEqual([]);
  });

  it.each<[string, (entry: FakeContainer) => void, Record<string, unknown>]>([
    ["stopped", (entry) => { entry.State = "exited"; }, {}],
    ["lost the session network", (entry) => { entry.NetworkSettings.Networks = {}; }, {}],
    ["has another configuration", () => undefined, { hostname: "new" }],
    ["has other aliases", () => undefined, { container_name: "new" }],
  ])("makes a new holder when the old one %s, and leaves the old one to the service on it", async (_what, change, svc) => {
    const { docker, containers, removed } = fakeDocker();
    await ensure(docker, { web: {} });
    change(containers.get("holder-1")!);
    const { holders, replaced } = await ensure(docker, { web: svc });
    expect(holders.get("web")).toBe("holder-2");
    expect(replaced).toEqual(["holder-1"]);
    expect(removed).toEqual([]);
  });

  it("fails only once every holder is made, so that a cleanup finds them all", async () => {
    const { docker, containers } = fakeDocker({ startFails: "web" });
    await expect(ensure(docker, { web: {}, db: {} })).rejects.toThrow("no subnet");
    expect([...containers.values()].map((entry) => entry.State)).toEqual(["created", "running"]);
    await pruneNetnsHolders(docker, SESSION, new Set());
    expect(containers.size).toBe(0);
  });
});

describe("retireNetnsHolders", () => {
  async function withService(state: string) {
    const fake = fakeDocker();
    await ensure(fake.docker, { db: {} });
    fake.containers.set("db-1", {
      Id: "db-1", State: state, Labels: { "shipit-service-name": "db" },
      HostConfig: { NetworkMode: "container:holder-1" }, NetworkSettings: { Networks: {} },
    });
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    const getContainer = fake.docker.getContainer.bind(fake.docker);
    fake.docker.getContainer = ((id: string) => Object.assign(getContainer(id), {
      wait: ({ abortSignal }: { abortSignal: AbortSignal }) => Promise.race([
        stopped,
        new Promise((_resolve, reject) => { abortSignal.addEventListener("abort", () => reject(new Error("aborted"))); }),
      ]),
    })) as never;
    return { ...fake, stop };
  }

  it("removes a replaced holder as soon as its service stops, so its name has one address", async () => {
    const { docker, containers, removed, signals, stop } = await withService("running");
    containers.set("resolver", {
      Id: "resolver", State: "running", Labels: { "shipit-egress-resolver": SESSION }, NetworkSettings: { Networks: {} },
    });
    const retired = retireNetnsHolders(docker, SESSION, ["holder-1"], new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(removed).toEqual([]);
    stop();
    await retired;
    expect(removed).toEqual(["holder-1"]);
    // The resolvers would answer with the old address from their cache.
    expect(signals).toEqual(["resolver SIGHUP"]);
  });

  it("keeps it while Docker's restart policy runs its service again, until Compose stops that", async () => {
    const { docker, containers, removed, stop } = await withService("restarting");
    const getContainer = docker.getContainer.bind(docker);
    let looks = 0;
    docker.getContainer = ((id: string) => Object.assign(getContainer(id), {
      inspect: async () => ({ State: { Running: ++looks < 3 } }),
    })) as never;
    const retired = retireNetnsHolders(docker, SESSION, ["holder-1"], new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(removed).toEqual([]);
    expect(containers.has("holder-1")).toBe(true);
    stop();
    await retired;
    expect(looks).toBe(3);
    expect(removed).toEqual(["holder-1"]);
  });

  it("removes one whose service is already stopped at once", async () => {
    const { docker, removed } = await withService("exited");
    await retireNetnsHolders(docker, SESSION, ["holder-1"], new AbortController().signal);
    expect(removed).toEqual(["holder-1"]);
  });

  it("leaves it to a service that still runs when the start failed", async () => {
    const { docker, removed } = await withService("running");
    const start = new AbortController();
    const retired = retireNetnsHolders(docker, SESSION, ["holder-1"], start.signal);
    await new Promise((resolve) => setTimeout(resolve, 5));
    start.abort();
    await expect(retired).rejects.toThrow("aborted");
    expect(removed).toEqual([]);
  });
});

it("pruneNetnsHolders keeps a holder that a stopped service or a start in progress uses", async () => {
  const { docker, containers, removed, signals } = fakeDocker();
  const { holders } = await ensure(docker, { web: {}, starting: {}, gone: {} });
  const add = (id: string, labels: Record<string, string>, holder: string) => containers.set(id, {
    Id: id, State: "exited", Labels: labels, HostConfig: { NetworkMode: `container:${holder}` }, NetworkSettings: { Networks: {} },
  });
  add("web-1", { "shipit-service-name": "web" }, holders.get("web")!);
  add("resolver", { "shipit-egress-resolver": SESSION }, holders.get("gone")!);
  await pruneNetnsHolders(docker, SESSION, new Set([holders.get("starting")!]));
  expect(removed).toEqual([holders.get("gone")]);
  // A peer can have cached its address while both existed.
  expect(signals).toEqual(["resolver SIGHUP"]);
});

it("releaseNetnsHolders removes the session's holders, except those a later start needs", async () => {
  const { docker, removed } = fakeDocker();
  const { holders } = await ensure(docker, { web: {}, db: {} });
  await releaseNetnsHolders(docker, SESSION, new Set([holders.get("db")!]));
  expect(removed).toEqual([holders.get("web")]);
  await releaseNetnsHolders(docker, SESSION);
  expect(removed).toHaveLength(2);
});

describe("waitForHolderListeners", () => {
  function withExit(code: number) {
    const exec = vi.fn(async (_opts: { Cmd: string[] }) => ({
      start: async () => ({
        on(event: string, listener: () => void) { if (event === "end") setImmediate(listener); },
        resume() { /* drained */ },
      }),
      inspect: async () => ({ ExitCode: code }),
    }));
    return { docker: { getContainer: () => ({ exec }) } as unknown as Docker, exec };
  }

  it("waits for every sidecar address", async () => {
    const { docker, exec } = withExit(0);
    await waitForHolderListeners(docker, "holder", ["127.0.0.1:53", "127.0.0.1:8443"]);
    expect(exec.mock.calls[0][0].Cmd[2]).toContain("' 127.0.0.1:53 ' && netstat");
  });

  it("fails the start when a sidecar never listens", async () => {
    await expect(waitForHolderListeners(withExit(1).docker, "holder", ["127.0.0.1:53"])).rejects.toThrow("did not listen on 127.0.0.1:53");
  });

  it("asks nothing of an open namespace, which has no sidecar", async () => {
    const { docker, exec } = withExit(0);
    await waitForHolderListeners(docker, "holder", []);
    expect(exec).not.toHaveBeenCalled();
  });
});
