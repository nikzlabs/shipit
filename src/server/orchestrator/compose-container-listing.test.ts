import { describe, it, expect, vi } from "vitest";
import type Docker from "dockerode";

import {
  connectContainerViaApi,
  mapEngineContainer,
  listProjectContainers,
  listAllComposeProjects,
  inspectContainerViaApi,
} from "./compose-container-listing.js";

function row(overrides: Partial<Docker.ContainerInfo> = {}): Docker.ContainerInfo {
  return {
    Id: "c1",
    State: "running",
    Labels: {
      "com.docker.compose.project": "shipit-abc123",
      "com.docker.compose.service": "web",
    },
    NetworkSettings: { Networks: { "shipit-session-s1": { IPAddress: "172.20.0.4" } } },
    ...overrides,
  } as Docker.ContainerInfo;
}

describe("mapEngineContainer", () => {
  it("reads the service, state and per-network address a listing row carries", () => {
    expect(mapEngineContainer(row())).toEqual({
      ref: "c1",
      service: "web",
      state: "running",
      oneOff: false,
      networks: { "shipit-session-s1": "172.20.0.4" },
    });
  });

  it("marks a `docker compose run` container one-off, so it is never mistaken for the service", () => {
    const mapped = mapEngineContainer(row({
      Labels: {
        "com.docker.compose.project": "shipit-abc123",
        "com.docker.compose.service": "web",
        "com.docker.compose.oneoff": "True",
      },
    } as Partial<Docker.ContainerInfo>));
    expect(mapped.oneOff).toBe(true);
  });

  it("reports an empty network map rather than none, so no address is read as unknown", () => {
    const mapped = mapEngineContainer(row({ NetworkSettings: undefined } as Partial<Docker.ContainerInfo>));
    expect(mapped.networks).toEqual({});
  });

  it("says when Docker restarts the container by its policy", () => {
    const Labels = { ...row().Labels, "shipit-docker-restarts": "true" };
    expect(mapEngineContainer(row({ Labels })).restarts).toBe(true);
    expect(mapEngineContainer(row({ Labels: { ...Labels, "shipit-docker-restarts": "false" } }))).not.toHaveProperty("restarts");
  });

  // The listing never carries one, which is why an exited container still needs an inspect.
  it("reports no exit code", () => {
    expect(mapEngineContainer(row({ State: "exited" }))).not.toHaveProperty("exitCode");
  });
});

describe("a service on a namespace holder", () => {
  const holder = row({
    Id: "holder-1",
    Labels: { "com.docker.compose.project": "shipit-abc123", "shipit-egress-netns-holder": "web" },
  });
  const service = row({
    HostConfig: { NetworkMode: "container:holder-1" },
    NetworkSettings: { Networks: {} },
  } as Partial<Docker.ContainerInfo>);
  const docker = { listContainers: async () => [service, holder] } as unknown as Docker;

  it("has the holder's address, and the holder is no row of its own", async () => {
    const expected = [expect.objectContaining({ ref: "c1", networks: { "shipit-session-s1": "172.20.0.4" } })];
    expect(await listProjectContainers(docker, "shipit-abc123")()).toEqual(expected);
    expect((await listAllComposeProjects(docker)).get("shipit-abc123")).toEqual(expected);
  });

  it.each([
    ["is gone", [service], "exited"],
    ["stopped", [service, { ...holder, State: "exited" }], "exited"],
    ["lost the session network", [service, { ...holder, NetworkSettings: { Networks: { "shipit-egress-s1": { IPAddress: "172.21.0.2" } } } }], "exited"],
    ["is paused for a rule refresh", [service, { ...holder, State: "paused" }], "running"],
    ["is gone while Docker waits to restart it", [{ ...service, State: "restarting" }], "exited"],
    ["runs while Docker waits to restart it", [{ ...service, State: "restarting" }, holder], "restarting"],
  ])("reads as %3$s when its holder %1$s", async (_what, list, state) => {
    const [mapped] = await listProjectContainers({ listContainers: async () => list } as unknown as Docker, "shipit-abc123")();
    expect(mapped.state).toBe(state);
    expect(mapped.exitCode).toBe(state === "exited" ? 1 : undefined);
    expect(mapped.failure).toBe(state === "exited" ? "The container that holds its network ended. Start the service again." : undefined);
  });
});

describe("listProjectContainers", () => {
  it("asks only for the one project's containers, stopped ones included", async () => {
    const listContainers = vi.fn(async () => [row()]);
    const docker = { listContainers } as unknown as Docker;

    const result = await listProjectContainers(docker, "shipit-abc123", ["stack=x"])();

    expect(listContainers).toHaveBeenCalledWith({
      all: true,
      filters: { label: ["com.docker.compose.project=shipit-abc123", "stack=x"] },
    });
    expect(result).toHaveLength(1);
  });
});

describe("listAllComposeProjects", () => {
  it("groups one host-wide listing by project, which is what makes the backstop flat", async () => {
    const docker = {
      listContainers: vi.fn(async () => [
        row(),
        row({ Id: "c2", Labels: { "com.docker.compose.project": "shipit-def456", "com.docker.compose.service": "db" } } as Partial<Docker.ContainerInfo>),
        row({ Id: "c3" }),
      ]),
    } as unknown as Docker;

    const byProject = await listAllComposeProjects(docker);

    expect([...byProject.keys()].sort()).toEqual(["shipit-abc123", "shipit-def456"]);
    expect(byProject.get("shipit-abc123")?.map((c) => c.ref)).toEqual(["c1", "c3"]);
  });

  it("drops a container carrying no project label, which belongs to no session", async () => {
    const docker = {
      listContainers: vi.fn(async () => [row({ Labels: {} } as Partial<Docker.ContainerInfo>)]),
    } as unknown as Docker;

    expect((await listAllComposeProjects(docker)).size).toBe(0);
  });
});

describe("connectContainerViaApi", () => {
  it.each([undefined, new Error("daemon busy")])("tells the caller check before the running container gets an address (failure: %s)", async (failure) => {
    const steps: string[] = [];
    const docker = {
      getNetwork: () => ({
        connect: async () => {
          steps.push("connect");
          if (failure) throw failure;
        },
      }),
    } as unknown as Docker;
    const connect = connectContainerViaApi(docker, () => {
      steps.push("begin");
      return () => { steps.push("end"); };
    });

    const outcome = connect("shipit-session-s1", "c1");
    if (failure) await expect(outcome).rejects.toBe(failure);
    else await outcome;

    expect(steps).toEqual(["begin", "connect", "end"]);
  });
});

describe("inspectContainerViaApi", () => {
  it("reads the exit code and the OOM flag the listing omits", async () => {
    const docker = {
      getContainer: vi.fn(() => ({
        inspect: vi.fn(async () => ({
          State: { ExitCode: 137, OOMKilled: true },
          NetworkSettings: { Networks: {} },
        })),
      })),
    } as unknown as Docker;

    expect(await inspectContainerViaApi(docker)("c1")).toEqual({
      exitCode: 137,
      oomKilled: true,
      networks: {},
    });
  });

  it("omits an OOM flag the daemon did not state, rather than reporting false", async () => {
    const docker = {
      getContainer: vi.fn(() => ({
        inspect: vi.fn(async () => ({ State: { ExitCode: 1 }, NetworkSettings: { Networks: {} } })),
      })),
    } as unknown as Docker;

    expect(await inspectContainerViaApi(docker)("c1")).not.toHaveProperty("oomKilled");
  });

  it("says why Docker could not start it, which no event and no exit code tells", async () => {
    const failure = async (error: string) => (await inspectContainerViaApi({
      getContainer: () => ({ inspect: async () => ({ State: { ExitCode: 0, Error: error } }) }),
    } as unknown as Docker)("c1")).failure;
    expect(await failure("path escapes the base directory")).toBe("Docker could not start it: path escapes the base directory");
    expect(await failure("cannot join network namespace of a non running container: container h is exited"))
      .toBe("The container that holds its network ended. Start the service again.");
    expect(await failure("joining network namespace of container: No such container: abc"))
      .toBe("The container that holds its network ended. Start the service again.");
    expect(await failure("runc create failed: unable to create new parent process: namespace path: lstat /proc/48789/ns/net: no such file or directory"))
      .toBe("The container that holds its network ended. Start the service again.");
    expect(await failure("")).toBeUndefined();
  });
});
