/**
 * The user's case, whole (docs/352-preview-webrtc): a stock LiveKit server that ShipIt's own code
 * starts as an isolated session's Compose service, a page through the real preview proxy, and
 * Chrome, which has no other way to the server than the relay. Runs in the CI job that builds the sidecar image; see preview-relay.docker.test.ts.
 * PREVIEW_RELAY_BROWSER_MODULES holds livekit-client and playwright-core.
 */
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Docker from "dockerode";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { listProjectContainers } from "./compose-container-listing.js";
import { escapeDollars, generateComposeOverride } from "./compose-generator.js";
import { ensureNetnsHolders, takeServiceNamespaces } from "./compose-netns-holder.js";
import { containComposeServices } from "./compose-service-egress.js";
import { composeProjectName } from "./compose-stack-reaper.js";
import { cleanupSessionDockerResources } from "./container-lifecycle.js";
import { registerPreviewProxy } from "./preview-proxy.js";
import { PreviewRelay, removePreviewRelay } from "./preview-relay.js";

const run = promisify(execFile);
const IMAGE = process.env.PREVIEW_RELAY_IMAGE;
const PEER = process.env.PREVIEW_RELAY_PEER;
const MODULES = process.env.PREVIEW_RELAY_BROWSER_MODULES;
const LIVEKIT = process.env.PREVIEW_RELAY_LIVEKIT_IMAGE;
const STACK = "livekittest";
const PORT = 4926;
const SESSION = "cccccccc-0000-4000-8000-000000000003";
const NETWORK = `shipit-session-${SESSION}`;
const KEY = "devkey";
const SECRET = "a-secret-of-at-least-32-characters";

interface Page {
  goto(url: string): Promise<unknown>;
  evaluate<T>(script: string): Promise<T>;
  on(event: "console", listener: (message: { text(): string }) => void): void;
  close(): Promise<void>;
}
interface Browser { newPage(): Promise<Page>; version(): string; close(): Promise<void> }

async function docker(...args: string[]): Promise<string> {
  return (await run("docker", args)).stdout.trim();
}

function token(identity: string): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${part({ alg: "HS256", typ: "JWT" })}.${part({
    iss: KEY, sub: identity, nbf: now - 10, exp: now + 3600, video: { roomJoin: true, room: "test" },
  })}`;
  return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
}

// The app of the test: it knows nothing of a relay. Two participants on one page, one sends.
const APP = (tokens: string[]): string => `<!doctype html><html><head><script src="/livekit.js"></script></head><body><script>
  const connections = [];
  const Current = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Current { constructor(...a) { super(...a); connections.push(this); } };
  const result = window.result = { data: "", frames: 0, relay: [] };
  (async () => {
    const url = "ws://" + location.host.replace("--3000.", "--7880.");
    const [sender, receiver] = [new LivekitClient.Room(), new LivekitClient.Room()];
    receiver.on("dataReceived", (bytes) => { result.data = new TextDecoder().decode(bytes); });
    receiver.on("trackSubscribed", (track) => {
      const video = track.attach();
      video.muted = true;
      document.body.append(video);
    });
    await receiver.connect(url, ${JSON.stringify(tokens[0])});
    await sender.connect(url, ${JSON.stringify(tokens[1])});
    const canvas = document.createElement("canvas");
    canvas.width = 320; canvas.height = 240;
    const pen = canvas.getContext("2d");
    setInterval(() => { pen.fillStyle = "hsl(" + (Date.now() / 10 % 360) + " 90% 50%)"; pen.fillRect(0, 0, 320, 240); }, 40);
    await sender.localParticipant.publishTrack(canvas.captureStream(25).getVideoTracks()[0]);
    await sender.localParticipant.publishData(new TextEncoder().encode("hello"), { reliable: true });
    setInterval(async () => {
      const used = new Set();
      for (const pc of connections) {
        const stats = await pc.getStats();
        for (const pair of stats.values()) {
          if (pair.type === "inbound-rtp" && pair.kind === "video") result.frames = pair.framesDecoded;
          if (pair.type !== "candidate-pair" || !pair.nominated || pair.state !== "succeeded") continue;
          const local = stats.get(pair.localCandidateId);
          used.add(local.candidateType + "/" + local.relayProtocol);
        }
      }
      result.relay = [...used];
    }, 500);
  })().catch((err) => { result.error = String(err); });
</script></body></html>`;

/** As ServiceManager does it: the service's network first, then Compose. Returns its address. */
async function startLivekit(): Promise<string> {
  const engine = new Docker();
  const services: Record<string, Record<string, unknown>> = {
    livekit: {
      image: LIVEKIT,
      environment: {
        LIVEKIT_KEYS: `${KEY}: ${SECRET}`,
        LIVEKIT_CONFIG: "port: 7880\nrtc:\n  use_external_ip: true\n  port_range_start: 50000\n  port_range_end: 50100\n",
        LIVEKIT_RTC_USE_EXTERNAL_IP: "false",
      },
    },
  };
  const { holders } = await ensureNetnsHolders({
    docker: engine, sessionId: SESSION, sidecarImage: IMAGE!, specs: takeServiceNamespaces(new Map(Object.entries(services))),
    dnsEnabled: false, proxyEnabled: false, labels: {},
  });
  await containComposeServices({
    docker: engine, sessionId: SESSION, sidecarImage: IMAGE!, config: { contained: false, extraHosts: [] },
    policy: "open", serviceNames: ["livekit"], dnsEnabled: false, proxyEnabled: false,
  });
  const dir = mkdtempSync(path.join(os.tmpdir(), "livekittest-"));
  const [base, override] = [path.join(dir, "snapshot.yml"), path.join(dir, "override.yml")];
  writeFileSync(base, stringify(escapeDollars({ services })));
  writeFileSync(override, generateComposeOverride([{ name: "livekit" }], {
    sessionId: SESSION, isolateNetwork: true, netnsHolders: holders,
  }));
  const project = composeProjectName(SESSION);
  await docker("compose", "-p", project, "-f", base, "-f", override, "up", "-d");
  const row = (await listProjectContainers(engine, project)()).find((c) => c.service === "livekit");
  const address = row?.networks?.[NETWORK];
  if (!address) throw new Error("the LiveKit service has no address");
  return address;
}

/**
 * The service's outgoing network can also give a direct connection: from this machine, or through
 * the internet and back. Without this the relay would not be what the tests show.
 */
async function blockDirectWay(add: boolean): Promise<void> {
  const subnet = await docker("network", "inspect", `shipit-egress-${SESSION}`, "--format", "{{(index .IPAM.Config 0).Subnet}}");
  for (const rule of [["OUTPUT", "-d", subnet], ["INPUT", "-s", subnet], ["FORWARD", "-s", subnet]]) {
    await run("sudo", ["-n", "iptables", add ? "-I" : "-D", ...rule, "-j", "DROP"]);
  }
}

describe.skipIf(!IMAGE || !PEER || !MODULES || !LIVEKIT)("LiveKit in a preview", () => {
  const hostAddress = Object.values(os.networkInterfaces()).flat()
    .find((a) => a?.family === "IPv4" && !a.internal && !a.address.startsWith("172."))?.address ?? "";
  let marked = true;
  let ready = false;
  let relay: PreviewRelay;
  let launch: (...flags: string[]) => Promise<Browser>;
  let browser: Browser;
  let app: http.Server;
  let shipit: FastifyInstance;
  let shipitPort: number;

  const cleanUp = async (): Promise<void> => {
    await removePreviewRelay(new Docker(), STACK).catch(() => undefined);
    await docker("rm", "-f", "livekittest-shipit").catch(() => "");
    await cleanupSessionDockerResources(new Docker(), SESSION);
    for (const name of [NETWORK, "livekittest-own"]) await docker("network", "rm", name).catch(() => "");
  };

  beforeAll(async () => {
    await cleanUp();
    await docker("network", "create", "livekittest-own");
    const server = await startLivekit();
    await blockDirectWay(true);
    // Stands in for ShipIt, which is on every session network; the test's proxy goes through it.
    await docker("create", "--name", "livekittest-shipit", "--network", "livekittest-own",
      "-p", `${hostAddress}:4924:4123`, "-p", "127.0.0.1:4924:4123",
      "-v", `${PEER}:/peer:ro`, "--entrypoint", "/peer", IMAGE!, "forward", "7880", `${server}:7880`);
    await docker("network", "connect", NETWORK, "livekittest-shipit");
    await docker("start", "livekittest-shipit");
    const forwarder = await docker("inspect", "livekittest-shipit", "--format", '{{(index .NetworkSettings.Networks "livekittest-own").IPAddress}}');

    const client = readFileSync(path.join(MODULES!, "livekit-client/dist/livekit-client.umd.js"));
    app = http.createServer((req, res) => {
      if (req.url === "/livekit.js") {
        res.writeHead(200, { "content-type": "text/javascript" }).end(client);
      } else {
        res.writeHead(200, { "content-type": "text/html" }).end(APP([token("receiver"), token("sender")]));
      }
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => { app.once("listening", resolve); });

    const services = {
      webrtcServices: () => (marked ? ["livekit"] : []),
      noteForService: (_name: string, text: string) => { ready = text.includes("is ready"); },
      getServices: () => [],
      resolvePreviewTarget: (port: number) => (port === 7880
        ? { containerIp: forwarder, port }
        : { containerIp: "127.0.0.1", port: (app.address() as AddressInfo).port }),
    };
    const serviceManagers = new Map([[SESSION, services]]);
    relay = new PreviewRelay({
      docker: new Docker(), serviceManagers, password: () => "a-password", tailnetHost: async () => undefined,
      image: IMAGE, port: PORT, stackName: STACK,
      ownPort: 4123, firewallAvailable: () => true, selfId: () => "livekittest-shipit", coalesceMs: 10,
    });
    await relay.start();
    shipit = Fastify();
    registerPreviewProxy(shipit, {
      containerManager: { get: () => undefined },
      serviceManagers,
      webrtcRelay: relay,
      upgradeRefusal: async () => undefined,
    } as unknown as Parameters<typeof registerPreviewProxy>[1]);
    await shipit.listen({ port: 0, host: "0.0.0.0" });
    shipitPort = (shipit.server.address() as AddressInfo).port;
    await vi.waitFor(() => { expect(ready).toBe(true); }, { timeout: 60_000 });

    const { chromium } = createRequire(path.join(MODULES!, "x.js"))("playwright-core") as {
      chromium: { launch(options: object): Promise<Browser> };
    };
    launch = async (...flags) => chromium.launch({
      channel: "chrome", args: ["--autoplay-policy=no-user-gesture-required", ...flags],
    });
    browser = await launch();
    console.log(`Chrome ${browser.version()}`);
  }, 180_000);

  afterAll(async () => {
    await browser?.close();
    await relay?.stop();
    await shipit?.close();
    app?.close();
    await blockDirectWay(false).catch(() => undefined);
    await cleanUp();
  }, 120_000);

  interface Result { data: string; frames: number; relay: string[]; error?: string }
  interface Opened { page: Page; load: () => Promise<unknown>; read: () => Promise<Result | undefined> }
  const open = async (host: string, from = browser): Promise<Opened> => {
    const page = await from.newPage();
    page.on("console", (message) => console.log(`[page] ${message.text()}`));
    // Chrome ends a load when the machine gets a network interface, as it does for a new container.
    const load = () => vi.waitFor(async () => page.goto(`http://${SESSION}--3000.${host}:${shipitPort}/`), { timeout: 20_000, interval: 1_000 });
    await load();
    return { page, load, read: () => page.evaluate<Result | undefined>("window.result") };
  };

  const expectMedia = async ({ load, read }: Opened, used: RegExp): Promise<void> => {
    await vi.waitFor(async () => {
      let result = await read();
      // The page loads its script and connects once, and the network change above can end either.
      if (!result || /could not establish signal connection|LivekitClient is not defined/.test(result.error ?? "")) {
        console.log(`loading the page again: ${result?.error ?? "it has no app"}`);
        await load();
        result = await read();
      }
      if (!result) throw new Error("the page has no app");
      expect(result.error).toBeUndefined();
      expect(result.data).toBe("hello");
      expect(result.frames).toBeGreaterThan(20);
      expect(result.relay.join()).toMatch(used);
    }, { timeout: 60_000, interval: 500 });
  };

  it.each([
    ["at an address of this machine, over UDP", () => `${hostAddress.replaceAll(".", "-")}.sslip.io`, /^relay\/udp$/],
    ["on localhost, over what the browser takes", () => "localhost", /^relay\/(udp|tcp)$/],
  ])("sends video and data %s", async (_name, host, used) => {
    const opened = await open(host());
    try {
      await expectMedia(opened, used);
    } finally {
      await opened.page.close();
    }
  }, 90_000);

  it("sends video and data over TCP where the browser may not use UDP", async () => {
    const policy = "disable_non_proxied_udp";
    const strict = await launch(`--webrtc-ip-handling-policy=${policy}`, `--force-webrtc-ip-handling-policy=${policy}`);
    try {
      await expectMedia(await open("localhost", strict), /^relay\/tcp$/);
    } finally {
      await strict.close();
    }
  }, 90_000);

  it("has no connection without the mark, so the relay is what carried it", async () => {
    marked = false;
    const { page, read } = await open("localhost");
    try {
      await vi.waitFor(async () => { expect((await read())?.error).toContain("could not establish pc connection"); }, { timeout: 60_000, interval: 500 });
      expect((await read())?.frames).toBe(0);
    } finally {
      await page.close();
    }
  }, 90_000);
});
