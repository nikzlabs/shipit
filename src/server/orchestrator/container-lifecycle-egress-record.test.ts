import { describe, it, expect, afterEach, vi } from "vitest";

const { installEgressFirewall, buildTierAEgressInputs, launchEgressResolver } = vi.hoisted(() => ({
  installEgressFirewall: vi.fn(async () => {}),
  buildTierAEgressInputs: vi.fn(async () => ({ hosts: [], cidrs: [] })),
  launchEgressResolver: vi.fn(async (_docker: unknown, _opts: { configB64: string }) => "resolver-id"),
}));
vi.mock("./egress-firewall-install.js", async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return { ...actual, installEgressFirewall, buildTierAEgressInputs };
});
vi.mock("./egress-dns-install.js", async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return { ...actual, launchEgressResolver };
});

import { createContainer, type LifecycleDeps } from "./container-lifecycle.js";
import type { ResolvedEgressConfig } from "./egress-allowlist.js";
import {
  fakeCreatedContainer,
  fakeLifecycleDocker,
  lifecycleDeps,
  sessionConfig,
} from "./container-lifecycle-test-helpers.js";

/**
 * `egressUserHostsExcluded` is what `services/settings-read.ts` tells the user
 * about whether the egress allowlist is doing anything to their session
 * (docs/299-agent-settings-access req 3). It must come from the policy this
 * container ACTUALLY had applied — true only where a sealing one was installed,
 * because "sealed" said of a container that reaches everything is the failure
 * that requirement exists to prevent.
 */

afterEach(() => {
  installEgressFirewall.mockClear();
});

async function createWith(
  egress: ResolvedEgressConfig,
  over: Partial<LifecycleDeps> = {},
): Promise<{ egressUserHostsExcluded?: boolean; egressContainedAtStart?: boolean }> {
  const docker = fakeLifecycleDocker({ createContainer: async () => fakeCreatedContainer("cid-egress") });
  return createContainer(
    lifecycleDeps(docker, { resolveEgressConfig: () => egress, ...over }),
    sessionConfig("sess-egress-record"),
  );
}

const SEALED: ResolvedEgressConfig = {
  contained: true,
  extraHosts: [],
  base: ["lifeline.example"],
  userHostsExcluded: true,
};

describe("createContainer — the applied egress exclusion it records", () => {
  it("records the sealing it installed", async () => {
    const sc = await createWith(SEALED, {
      egressEnforce: true,
      egressSidecarImage: "shipit-egress-sidecar:test",
    } as Partial<LifecycleDeps>);

    expect(installEgressFirewall).toHaveBeenCalledTimes(1);
    expect(sc.egressUserHostsExcluded).toBe(true);
  });

  it("records no sealing where enforcement installs no firewall at all", async () => {
    // SESSION_EGRESS_ENFORCE=0
    const sc = await createWith(SEALED, { egressEnforce: false } as Partial<LifecycleDeps>);

    expect(installEgressFirewall).not.toHaveBeenCalled();
    expect(sc.egressUserHostsExcluded).toBe(false);
  });

  it("records no sealing for a container nothing contains", async () => {
    const sc = await createWith(
      { contained: false, extraHosts: [] },
      { egressEnforce: true, egressSidecarImage: "shipit-egress-sidecar:test" } as Partial<LifecycleDeps>,
    );

    expect(sc.egressContainedAtStart).toBe(false);
    expect(sc.egressUserHostsExcluded).toBe(false);
  });

  it("records no sealing for an ordinary contained container", async () => {
    const sc = await createWith(
      { contained: true, extraHosts: ["api.example.com"] },
      { egressEnforce: true, egressSidecarImage: "shipit-egress-sidecar:test" } as Partial<LifecycleDeps>,
    );

    expect(sc.egressUserHostsExcluded).toBe(false);
  });
});

describe("createContainer — the agent's resolver", () => {
  it("lets a contained agent look up its session's Compose services by name", async () => {
    launchEgressResolver.mockClear();
    await createWith(
      { contained: true, extraHosts: [] },
      { egressEnforce: true, egressSidecarImage: "shipit-egress-sidecar:test", egressDns: true } as Partial<LifecycleDeps>,
    );
    expect(launchEgressResolver).toHaveBeenCalledTimes(1);
    const config = Buffer.from(launchEgressResolver.mock.calls[0]![1].configB64, "base64").toString("utf-8");
    expect(config.split("\n")).toContain("server=//127.0.0.11");
  });
});

/** docs/319 req 2 — the local block reaches the agent in open mode too. */
describe("createContainer — the local block in open mode", () => {
  const blockDeps = {
    egressEnforce: true,
    egressSidecarImage: "shipit-egress-sidecar:test",
    localBlock: true,
    hostAddresses: async () => ["203.0.113.7"],
    orchestratorTcp: async () => [{ subnet: "172.20.0.0/16", port: 4123 }],
  } as Partial<LifecycleDeps>;

  it("installs the open policy for an open session, with the host, orchestrator and SSH inputs", async () => {
    const sc = await createWith(
      { contained: false, extraHosts: [], sshTargets: [{ address: "10.0.0.5", port: 22 }] },
      blockDeps,
    );
    expect(installEgressFirewall).toHaveBeenCalledTimes(1);
    const calls = installEgressFirewall.mock.calls as unknown as [unknown, Record<string, unknown>][];
    expect(calls[0]![1]).toMatchObject({
      policy: "open",
      inputs: { hosts: [], cidrs: [] },
      hostAddresses: ["203.0.113.7"],
      localTcp: [{ subnet: "172.20.0.0/16", port: 4123 }],
      sshTargets: [{ address: "10.0.0.5", port: 22 }],
      resolverUid: undefined,
      proxyUid: undefined,
    });
    expect(sc).toMatchObject({ egressUserHostsExcluded: false });
  });

  it("installs the open policy when egress limits are off for the whole install", async () => {
    await createWith({ contained: true, extraHosts: [] }, { ...blockDeps, egressEnforce: false });
    const calls = installEgressFirewall.mock.calls as unknown as [unknown, Record<string, unknown>][];
    expect(calls[0]![1]).toMatchObject({ policy: "open" });
  });

  it("installs nothing where the host cannot run the block and egress is open", async () => {
    await createWith({ contained: false, extraHosts: [] }, { ...blockDeps, localBlock: false });
    expect(installEgressFirewall).not.toHaveBeenCalled();
  });
});
