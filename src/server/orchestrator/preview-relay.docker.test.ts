/**
 * The preview relay's life on a real Docker daemon (docs/352-preview-webrtc). Runs in the CI job
 * that builds the sidecar image; elsewhere it needs PREVIEW_RELAY_IMAGE and PREVIEW_RELAY_PEER
 * (`go build ./testdata/peer` in docker/egress-sidecar/preview-relay).
 */
import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isUntrustedContainerIp } from "./api-container-guard.js";
import { ensureNetnsHolders, retireHolder } from "./compose-netns-holder.js";
import { composeProjectName } from "./compose-stack-reaper.js";
import { PreviewRelay, removePreviewRelay } from "./preview-relay.js";
import { withoutPreviewRelay } from "./preview-relay-hooks.js";

const run = promisify(execFile);
const IMAGE = process.env.PREVIEW_RELAY_IMAGE;
const PEER = process.env.PREVIEW_RELAY_PEER;
const STACK = "relaytest";
const RELAY = `shipit-preview-relay-${STACK}`;
const PORT = 4925;
const MEDIA = 7882;
const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const network = (id: string): string => `shipit-session-${id}`;
const containers = new Set<string>();

async function docker(...args: string[]): Promise<string> {
  return (await run("docker", args)).stdout.trim();
}

async function exists(kind: "container" | "network", name: string): Promise<boolean> {
  try { await docker(kind, "inspect", name); return true; } catch { return false; }
}

async function createSessionNetwork(id: string, subnet: string): Promise<void> {
  await docker("network", "create", "--internal", "-o", "com.docker.network.bridge.inhibit_ipv4=true", "--subnet", subnet, network(id));
  await docker("network", "connect", network(id), "relaytest-shipit");
}

async function startService(id: string, service: string, ip?: string): Promise<void> {
  const name = `relaytest-${service}`;
  containers.add(name);
  await docker("run", "-d", "--name", name, "--network", network(id), ...(ip ? ["--ip", ip] : []),
    "--label", `shipit-parent-session=${id}`, "--label", `shipit-service-name=${service}`,
    "--label", `com.docker.compose.project=${composeProjectName(id)}`,
    "-e", `PEER_NAME=${service}`, "-v", `${PEER}:/peer:ro`, "--entrypoint", "/peer", IMAGE!, "echo", String(MEDIA));
}

/** ShipIt's own holder for a service (docs/263-compose-service-egress); another host name makes a new one. */
async function ensureHolder(id: string, service: string, hostname: string): Promise<{ id: string; replaced: string[] }> {
  const { holders, replaced } = await ensureNetnsHolders({
    docker: new Docker(), sessionId: id, sidecarImage: IMAGE!, dnsEnabled: false, proxyEnabled: false, labels: {},
    specs: [{ service, aliases: [service], hostname, extraHosts: [], dns: [], dnsSearch: [], dnsOptions: [], sysctls: {} }],
  });
  const holder = holders.get(service)!;
  containers.add(holder);
  return { id: holder, replaced };
}

/** `labelled`: the service itself, or some other program in its network. */
async function startOn(holder: string, id: string, service: string, labelled = true): Promise<void> {
  const name = `relaytest-${service}`;
  containers.add(name);
  await docker("run", "-d", "--name", name, "--network", `container:${holder}`,
    ...(labelled ? ["--label", `shipit-parent-session=${id}`, "--label", `shipit-service-name=${service}`,
      "--label", `com.docker.compose.project=${composeProjectName(id)}`] : []),
    "-e", `PEER_NAME=${service}`, "-v", `${PEER}:/peer:ro`, "--entrypoint", "/peer", IMAGE!, "echo", String(MEDIA));
}

async function addressOf(container: string, on: string): Promise<string> {
  return docker("inspect", container, "--format", `{{with index .NetworkSettings.Networks "${on}"}}{{.IPAddress}}{{end}}`);
}

describe.skipIf(!IMAGE || !PEER)("PreviewRelay on real Docker networks", () => {
  const marks = new Map<string, string[]>([[A, []], [B, []]]);
  const notes: string[] = [];
  const serviceManagers = new Map([A, B].map((id) => [id, {
    webrtcServices: () => marks.get(id)!,
    noteForService: (name: string, text: string) => { notes.push(`${name}: ${text}`); },
  }]));
  const create = (): PreviewRelay => new PreviewRelay({
    docker: new Docker(),
    serviceManagers,
    password: (id) => `secret-${id}`,
    tailnetHost: async () => undefined,
    image: IMAGE,
    port: PORT,
    stackName: STACK,
    ownPort: 4123,
    firewallAvailable: () => true,
    selfId: () => "relaytest-shipit",
    coalesceMs: 10,
    retryMinMs: 500,
  });
  let relay: PreviewRelay;

  const through = async (transport: string, id: string, address: string, password = `secret-${id}`): Promise<string> =>
    (await run(PEER!, ["turn", transport, `127.0.0.1:${PORT}`, id, password, `${address}:${MEDIA}`])).stdout.trim();
  const reaches = async (transport: string, id: string, service: string): Promise<void> => {
    await vi.waitFor(async () => {
      expect(await through(transport, id, await addressOf(`relaytest-${service}`, network(id)))).toBe(`answered ${service}:probe`);
    }, { timeout: 30_000, interval: 300 });
  };

  const cleanUp = async (): Promise<void> => {
    await removePreviewRelay(new Docker(), STACK).catch(() => undefined);
    for (const name of [...containers, "relaytest-shipit"]) await docker("rm", "-f", name).catch(() => "");
    for (const name of [network(A), network(B), "relaytest-own"]) await docker("network", "rm", name).catch(() => "");
  };

  beforeAll(async () => {
    await cleanUp();
    await docker("network", "create", "relaytest-own");
    await docker("run", "-d", "--name", "relaytest-shipit", "--network", "relaytest-own", "-p", "127.0.0.1:4923:4123",
      "-v", `${PEER}:/peer:ro`, "--entrypoint", "/peer", IMAGE!, "echo", String(MEDIA));
    await createSessionNetwork(A, "10.214.1.0/24");
    await createSessionNetwork(B, "10.214.2.0/24");
    await startService(A, "media-a");
    await startService(A, "database-a");
    await startService(B, "media-b");
    relay = create();
    await relay.start();
  }, 120_000);

  afterAll(async () => {
    await relay?.stop();
    await cleanUp();
  }, 120_000);

  it("runs nothing while no project has the mark", async () => {
    relay.request();
    await new Promise((resolve) => { setTimeout(resolve, 1_000); });
    expect(await exists("container", RELAY)).toBe(false);
    expect(await exists("network", RELAY)).toBe(false);
    expect(relay.forPage(A)).toBeUndefined();
  }, 60_000);

  it("carries a marked session's media over UDP and TCP, and to nothing else", async () => {
    marks.set(A, ["media-a"]);
    relay.request();
    await reaches("udp", A, "media-a");
    await reaches("tcp", A, "media-a");
    expect(await through("udp", A, await addressOf("relaytest-database-a", network(A)))).toMatch(/^silent/);
    expect(await through("udp", A, await addressOf("relaytest-shipit", network(A)))).toMatch(/^silent/);
    expect(await through("udp", B, await addressOf("relaytest-media-b", network(B)))).toMatch(/^refused/);
    expect(await through("tcp", A, await addressOf("relaytest-media-a", network(A)), "wrong")).toMatch(/^refused/);
    expect(notes).toContain(`media-a: Live video: the relay is ready on port ${PORT} (UDP and TCP).`);
    expect(relay.forPage(A)).toEqual({ port: PORT, hosts: [], username: A, credential: `secret-${A}` });
  }, 120_000);

  it("is created without rights, and only on ShipIt's own addresses", async () => {
    const info = JSON.parse(await docker("inspect", RELAY))[0];
    expect(info.HostConfig).toMatchObject({
      CapDrop: ["ALL"], ReadonlyRootfs: true, SecurityOpt: ["no-new-privileges"], RestartPolicy: { Name: "no" },
    });
    expect(info.HostConfig.Binds ?? []).toEqual([]);
    expect(info.Config.User).toBe("913:913");
    expect(info.Config.Labels["shipit-parent-session"]).toBeUndefined();
    expect(JSON.stringify(info)).not.toContain("secret-");
    expect(info.HostConfig.PortBindings).toEqual({
      [`${PORT}/tcp`]: [{ HostIp: "127.0.0.1", HostPort: String(PORT) }],
      [`${PORT}/udp`]: [{ HostIp: "127.0.0.1", HostPort: String(PORT) }],
    });
  }, 60_000);

  it("keeps two sessions apart, and ShipIt's API refuses each address of the relay", async () => {
    marks.set(B, ["media-b"]);
    relay.request();
    await reaches("udp", B, "media-b");
    await reaches("udp", A, "media-a");
    expect(await through("udp", A, await addressOf("relaytest-media-b", network(B)))).toMatch(/^silent/);
    expect(await through("udp", B, await addressOf("relaytest-media-a", network(A)))).toMatch(/^silent/);
    for (const on of [RELAY, network(A), network(B)]) {
      expect(isUntrustedContainerIp(await addressOf(RELAY, on))).toBe(true);
    }
  }, 120_000);

  it("follows a media server that comes back at another address", async () => {
    const old = await addressOf("relaytest-media-a", network(A));
    await docker("rm", "-f", "relaytest-media-a");
    await startService(A, "worker-a", old);
    await startService(A, "media-a");
    relay.request();
    await reaches("udp", A, "media-a");
    expect(await addressOf("relaytest-media-a", network(A))).not.toBe(old);
    expect(await through("udp", A, old)).toMatch(/^silent/);
  }, 120_000);

  it("reaches a server through its namespace holder, only while the server runs on it", async () => {
    marks.set(A, ["media-a", "held-a"]);
    const first = await ensureHolder(A, "held-a", "one");
    const old = await addressOf(first.id, network(A));
    const answers = async (address: string, name: string): Promise<void> => {
      relay.request();
      await vi.waitFor(async () => { expect(await through("udp", A, address)).toBe(`answered ${name}:probe`); }, { timeout: 30_000, interval: 300 });
    };
    await startOn(first.id, A, "held-a");
    await answers(old, "held-a");

    // The holder keeps its address, and something else answers there.
    await docker("rm", "-f", "relaytest-held-a");
    await startOn(first.id, A, "other-a", false);
    relay.request();
    await vi.waitFor(async () => { expect(await through("udp", A, old)).toMatch(/^silent/); }, { timeout: 30_000, interval: 300 });

    const second = await ensureHolder(A, "held-a", "two");
    expect(second.replaced).toEqual([first.id]);
    await startOn(second.id, A, "held-a");
    await answers(await addressOf(second.id, network(A)), "held-a");
    expect(await through("udp", A, old)).toMatch(/^silent/);

    for (const name of ["relaytest-held-a", "relaytest-other-a"]) await docker("rm", "-f", name);
    for (const { id } of [first, second]) await retireHolder(new Docker(), A, id);
    marks.set(A, ["media-a"]);
  }, 180_000);

  it("leaves a network that ShipIt removes, and joins the one that replaces it", async () => {
    const before = await addressOf(RELAY, network(B));
    await withoutPreviewRelay(B, async () => {
      expect(await addressOf(RELAY, network(B))).toBe("");
      expect(isUntrustedContainerIp(before)).toBe(false);
      await docker("rm", "-f", "relaytest-media-b");
      await docker("network", "disconnect", network(B), "relaytest-shipit");
      await docker("network", "rm", network(B));
      await createSessionNetwork(B, "10.214.2.0/24");
      await startService(B, "media-b");
    });
    await reaches("tcp", B, "media-b");
    await reaches("udp", A, "media-a");
  }, 120_000);

  it("is built again after it dies", async () => {
    const id = await docker("inspect", RELAY, "--format", "{{.Id}}");
    await docker("kill", RELAY);
    await reaches("udp", A, "media-a");
    expect(await docker("inspect", RELAY, "--format", "{{.Id}}")).not.toBe(id);
  }, 120_000);

  it("is replaced when ShipIt restarts", async () => {
    const id = await docker("inspect", RELAY, "--format", "{{.Id}}");
    await relay.stop();
    expect(await exists("container", RELAY)).toBe(false);
    // One that ShipIt could not take down, as after a crash.
    await docker("run", "-d", "--name", RELAY, "--network", network(A),
      "--label", `shipit-stack=${STACK}`, "--label", "shipit-egress-preview-relay=true", "--entrypoint", "sleep", IMAGE!, "600");
    relay = create();
    await relay.start();
    await reaches("udp", B, "media-b");
    expect(await docker("inspect", RELAY, "--format", "{{.Id}}")).not.toBe(id);
  }, 120_000);

  it("leaves nothing behind when the last mark goes", async () => {
    const addresses = await Promise.all([RELAY, network(A), network(B)].map(async (on) => addressOf(RELAY, on)));
    marks.set(A, []);
    marks.set(B, []);
    relay.request();
    await vi.waitFor(async () => {
      expect(await exists("container", RELAY)).toBe(false);
      expect(await exists("network", RELAY)).toBe(false);
      for (const address of addresses) expect(isUntrustedContainerIp(address)).toBe(false);
    }, { timeout: 30_000 });
  }, 60_000);

  it("says in the service's log when the port is taken, and starts when it is free", async () => {
    const other = net.createServer().listen(PORT, "127.0.0.1");
    await new Promise((resolve) => { other.once("listening", resolve); });
    marks.set(A, ["media-a"]);
    relay.request();
    await vi.waitFor(() => {
      expect(notes.at(-1)).toContain(`media-a: Live video does not work: port ${PORT} on this machine is in use`);
    }, { timeout: 60_000 });
    await new Promise((resolve) => { other.close(resolve); });
    await reaches("udp", A, "media-a");
  }, 120_000);
});
