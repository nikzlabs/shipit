import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { containComposeServices } = vi.hoisted(() => ({ containComposeServices: vi.fn(async () => {}) }));
vi.mock("./compose-service-egress.js", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  containComposeServices,
}));
vi.mock("./local-block.js", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  hostAddresses: vi.fn(async () => []),
}));

import { SessionContainerManager } from "./session-container.js";
import { takeServiceNamespaces } from "./compose-netns-holder.js";

const SESSION = "0123456789abcdef";

function fakeDocker() {
  const containers = new Map<string, Record<string, unknown>>();
  let created = 0;
  let stopOld!: () => void;
  const stopped = new Promise<void>((resolve) => { stopOld = resolve; });
  return {
    stopOld,
    containers,
    docker: {
      getNetwork: () => ({ inspect: async () => ({}) }),
      listContainers: async () => [...containers.values()],
      createContainer: async (request: { Labels: Record<string, string>; HostConfig: { NetworkMode: string } }) => {
        const id = `holder-${++created}`;
        containers.set(id, {
          Id: id, State: "running", Labels: request.Labels,
          NetworkSettings: { Networks: { [request.HostConfig.NetworkMode]: { IPAddress: "172.20.0.2" } } },
        });
        return { id, start: async () => undefined };
      },
      getContainer: (id: string) => ({
        wait: async () => { await stopped; },
        remove: async () => { containers.delete(id); },
        inspect: async () => { throw Object.assign(new Error("gone"), { statusCode: 404 }); },
      }),
    },
  };
}

describe("ensureServiceNamespaces", () => {
  let savedEnv: NodeJS.ProcessEnv;
  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.SESSION_EGRESS_ENFORCE = "1";
    process.env.SESSION_EGRESS_SIDECAR_IMAGE = "shipit-egress-sidecar:test";
    containComposeServices.mockReset();
  });
  afterEach(() => {
    process.env = savedEnv;
  });

  function setup(networks?: Record<string, string>) {
    const { docker, containers, stopOld } = fakeDocker();
    if (networks) {
      docker.getNetwork = ((name: string) => ({
        inspect: async () => {
          if (!networks[name]) throw Object.assign(new Error("no such network"), { statusCode: 404 });
          return { IPAM: { Config: [{ Subnet: networks[name] }] } };
        },
      })) as never;
      Object.assign(docker, { createNetwork: async ({ Name }: { Name: string }) => { networks[Name] = "172.31.0.0/16"; } });
    }
    const manager = new SessionContainerManager({
      docker: docker as never, imageName: "worker:test", networkName: "shipit-test", skipHealthCheck: true,
      resolveEgressConfig: () => ({ contained: true, extraHosts: [] }),
    });
    const ensure = (svc: Record<string, unknown>) =>
      manager.ensureServiceNamespaces(SESSION, takeServiceNamespaces(new Map([["db", svc]])), ["db"]);
    return { containers, ensure, stopOld, manager };
  }

  it("keeps the namespace of one start while another settles", async () => {
    const { containers, ensure } = setup();
    const first = await ensure({});
    const second = await ensure({ hostname: "changed" });
    expect([...containers.keys()]).toEqual(["holder-1", "holder-2"]);
    await second.settle();
    // No service joined holder-2, and the first start's `up` can still need holder-1.
    expect([...containers.keys()]).toEqual(["holder-1"]);
    await first.settle();
    expect(containers.size).toBe(0);
  });

  it("does not retire a namespace that a later start took while its old service stopped", async () => {
    const { containers, ensure, stopOld } = setup();
    const first = await ensure({});
    const old = first.holders.get("db")!;
    containers.set("db-1", {
      Id: "db-1", State: "running", Labels: { "shipit-service-name": "db" }, HostConfig: { NetworkMode: `container:${old}` },
    });
    await first.settle();
    await ensure({ hostname: "changed" });
    const later = await ensure({});
    expect(later.holders.get("db")).toBe(old);
    stopOld();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(containers.has(old)).toBe(true);
  });

  it("knows the range of a network that the first start makes, before a service can call from it", async () => {
    const { ensure, manager } = setup({});
    await manager.prepareComposeServiceStart(SESSION, ["db"]);
    expect(manager.isLikelySessionContainerIp("172.31.0.9")).toBe(false);
    await ensure({});
    expect(manager.isLikelySessionContainerIp("172.31.0.9")).toBe(true);
  });

  it("removes what it made when a namespace cannot be contained", async () => {
    const { containers, ensure } = setup();
    containComposeServices.mockRejectedValueOnce(new Error("iptables failed"));
    await expect(ensure({})).rejects.toThrow("iptables failed");
    expect(containers.size).toBe(0);
  });
});
