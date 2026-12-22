/**
 * Runs ShipIt's own containment code against a real Docker daemon and Compose, and checks that a
 * service has its network from its first instruction (docs/263-compose-service-egress req 2).
 *
 *   SESSION_EGRESS_SIDECAR_IMAGE=shipit-egress-sidecar:ci npx tsx scripts/verify-compose-start-network.ts
 */
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Docker from "dockerode";
import { stringify } from "yaml";
import { generateComposeOverride } from "../src/server/orchestrator/compose-generator.js";
import { listProjectContainers } from "../src/server/orchestrator/compose-container-listing.js";
import {
  ensureNetnsHolders,
  pruneNetnsHolders,
  releaseNetnsHolders,
  retireNetnsHolders,
  takeServiceNamespaces,
} from "../src/server/orchestrator/compose-netns-holder.js";
import { containComposeServices } from "../src/server/orchestrator/compose-service-egress.js";
import { composeProjectName } from "../src/server/orchestrator/compose-stack-reaper.js";
import type { EgressPolicy } from "../src/server/orchestrator/egress-firewall-install.js";
import { cleanupSessionDockerResources } from "../src/server/orchestrator/container-lifecycle.js";

const sidecarImage = process.env.SESSION_EGRESS_SIDECAR_IMAGE;
if (!sidecarImage) throw new Error("SESSION_EGRESS_SIDECAR_IMAGE is not set");

const docker = new Docker();
const ALLOWED_URL = "https://api.github.com/zen";
const BLOCKED_URL = "https://example.com/";

// The program is the container's first process: no shell and no wait come before its first lookup.
const curl = (url: string) => ({
  image: sidecarImage,
  user: "1000:1000",
  entrypoint: ["curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "15", url],
});

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`FAILED: ${what}`);
  console.log(`ok: ${what}`);
}

async function verify(policy: EgressPolicy): Promise<void> {
  const sessionId = randomUUID();
  const project = composeProjectName(sessionId);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compose-start-"));
  const contained = policy === "contained";
  const services: Record<string, Record<string, unknown>> = {
    db: {
      image: "busybox:1.37",
      user: "1000:1000",
      hostname: "database",
      command: ["httpd", "-f", "-p", "3000", "-h", "/etc"],
      healthcheck: { test: ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:3000/passwd"], interval: "1s", retries: 20 },
    },
    first: { ...curl(ALLOWED_URL), depends_on: { db: { condition: "service_healthy" } } },
    peer: { ...curl("http://db:3000/passwd"), depends_on: { db: { condition: "service_healthy" } } },
    blocked: curl(BLOCKED_URL),
    // Looks a name up without a pause, so any moment without its resolver leaves a line in its log.
    steady: {
      image: sidecarImage,
      user: "1000:1000",
      entrypoint: ["sh", "-c", "while :; do getent ahosts api.github.com >/dev/null || echo LOOKUP-FAILED; sleep 0.05; done"],
    },
    // Two containers cannot share a namespace, so these are contained after they start.
    replicas: { ...curl(ALLOWED_URL), deploy: { replicas: 2 } },
  };
  const names = Object.keys(services);
  const composeServices = names.map((name) => ({ name, user: "1000:1000" }));
  let specs = takeServiceNamespaces(new Map(Object.entries(services)));
  const baseFile = path.join(dir, "snapshot.yml");
  const overrideFile = path.join(dir, "override.yml");
  fs.writeFileSync(baseFile, stringify({ services }));

  const contain = (refresh = false) => containComposeServices({
    docker,
    sessionId,
    sidecarImage: sidecarImage!,
    config: { contained, extraHosts: [] },
    policy,
    serviceNames: names,
    dnsEnabled: contained,
    proxyEnabled: contained,
    refresh,
  });
  const start = async (): Promise<ReadonlyMap<string, string>> => {
    const { holders, replaced } = await ensureNetnsHolders({
      docker, sessionId, sidecarImage: sidecarImage!, specs, dnsEnabled: contained, proxyEnabled: contained, labels: {},
    });
    await contain();
    fs.writeFileSync(overrideFile, generateComposeOverride(composeServices, {
      sessionId,
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      ...(contained ? { containEgress: true, containDns: true, containProxy: true } : {}),
      isolateNetwork: true,
      netnsHolders: holders,
    }));
    const settled = new AbortController();
    const retired = retireNetnsHolders(docker, sessionId, replaced, settled.signal);
    // Not the synchronous form: the retirement runs beside `up`.
    await promisify(execFile)("docker", ["compose", "-p", project, "-f", baseFile, "-f", overrideFile, "up", "-d", ...names]);
    await retired;
    settled.abort();
    await pruneNetnsHolders(docker, sessionId, new Set());
    await contain();
    return holders;
  };
  const finished = async (service: string): Promise<{ code: number; output: string }> => {
    const [entry] = await docker.listContainers({
      all: true,
      filters: { label: [`com.docker.compose.project=${project}`, `com.docker.compose.service=${service}`] },
    });
    const container = docker.getContainer(entry.Id);
    const { StatusCode: code } = await container.wait() as { StatusCode: number };
    return { code, output: (await container.logs({ stdout: true, stderr: true, tail: 5 })).toString("utf-8").trim() };
  };

  try {
    console.log(`=== ${policy} ===`);
    const holders = await start();
    check(!holders.has("replicas") && holders.size === names.length - 1, "each single-container service has a holder");

    const first = await finished("first");
    check(first.code === 0, `the first instruction reaches an allowed host: ${first.output}`);
    const peer = await finished("peer");
    check(peer.code === 0, `a service reaches another by name: ${peer.output}`);
    const blocked = await finished("blocked");
    check((blocked.code !== 0) === contained, `a host outside the allowlist is ${contained ? "refused" : "open"}: ${blocked.output}`);
    const late = await finished("replicas");
    console.log(`control, contained after its start: exit ${late.code}: ${late.output}`);
    check(late.code !== 0, "the control has no network at its first instruction, so this check can fail");

    const db = (await listProjectContainers(docker, project)()).find((row) => row.service === "db");
    check(Boolean(db?.networks?.[`shipit-session-${sessionId}`]), "the preview address of a service comes from its holder");
    const hostname = execFileSync("docker", ["exec", db!.ref, "hostname"]).toString().trim();
    check(hostname === "database", "a declared hostname applies");

    const again = await start();
    check(JSON.stringify([...again]) === JSON.stringify([...holders]), "a second start keeps the holders");
    const after = (await listProjectContainers(docker, project)()).find((row) => row.service === "db");
    check(after?.ref === db!.ref, "and does not recreate a running service");
    check((await finished("first")).code === 0, "a restarted service has its network at once too");

    specs = specs.map((spec) => (spec.service === "db" ? { ...spec, hostname: "renamed" } : spec));
    const changed = await start();
    check(changed.get("db") !== holders.get("db") && changed.get("peer") === holders.get("peer"), "a changed service gets a new holder");
    const moved = (await listProjectContainers(docker, project)()).find((row) => row.service === "db");
    check(moved?.state === "running" && moved.ref !== db!.ref, "and Compose recreates the service on it");
    const again2 = await finished("peer");
    check(again2.code === 0, `which others reach by name at once: ${again2.output}`);
    const holderIds = (await docker.listContainers({ filters: { label: [`shipit-parent-session=${sessionId}`, "shipit-egress-netns-holder"] } }))
      .map((entry) => entry.Id);
    check(!holderIds.includes(holders.get("db")!) && holderIds.length === holders.size, "the old holder is gone");

    await contain(true);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const steady = (await listProjectContainers(docker, project)()).find((row) => row.service === "steady");
    const steadyLog = (await docker.getContainer(steady!.ref).logs({ stdout: true, stderr: true })).toString("utf-8");
    check(steady?.state === "running" && !steadyLog.includes("LOOKUP-FAILED"), "a running service loses no lookup, not even while its rules are replaced");

    await releaseNetnsHolders(docker, sessionId);
    execFileSync("docker", ["compose", "-p", project, "down", "--remove-orphans"], { stdio: "inherit", cwd: fs.mkdtempSync(path.join(dir, "empty-")) });
    const networks = await docker.listNetworks({ filters: { name: [`shipit-session-${sessionId}`] } });
    check(networks.length === 0, "down removes the session network");
  } finally {
    await cleanupSessionDockerResources(docker, sessionId);
    const left = await docker.listContainers({ all: true, filters: { label: [`shipit-parent-session=${sessionId}`] } });
    check(left.length === 0, "nothing is left");
  }
}

for (const policy of ["contained", "open"] as const) await verify(policy);
