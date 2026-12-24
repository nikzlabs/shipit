/**
 * Runs ShipIt's own containment code against a real Docker daemon and Compose, and checks that a
 * service has its network from its first instruction (docs/263-compose-service-egress req 2).
 *
 *   SESSION_EGRESS_SIDECAR_IMAGE=shipit-egress-sidecar:ci npx tsx scripts/verify-compose-start-network.ts
 *
 * The image needs the labels that `docker compose build` gives it on an install.
 */
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Docker from "dockerode";
import { stringify } from "yaml";
import { escapeDollars, generateComposeOverride } from "../src/server/orchestrator/compose-generator.js";
import { ComposeCli } from "../src/server/orchestrator/compose-cli.js";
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
  entrypoint: ["curl", "-sS", "-o", "/dev/null", "-w", "%{http_code} ", "--max-time", "15", url],
});

/** How many runs of a `curl` container got an answer. Each run makes one request, at once. */
const answers = async (container: Docker.Container): Promise<number> =>
  (await container.logs({ stdout: true, stderr: true })).toString("utf-8").match(/(?<!\d)[1-5]\d\d /g)?.length ?? 0;

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`FAILED: ${what}`);
  console.log(`ok: ${what}`);
}

async function until(what: string, holds: () => Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 90_000; !(await holds());) {
    if (Date.now() > deadline) throw new Error(`FAILED: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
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
    // A name of this session, because a public one can fail outside ShipIt.
    steady: {
      image: sidecarImage,
      user: "1000:1000",
      depends_on: { db: { condition: "service_started" } },
      entrypoint: ["sh", "-c", `while :; do
        read began _ < /proc/uptime
        getent ahosts db >/dev/null || { read ended _ < /proc/uptime; echo "LOOKUP-FAILED $began $ended"; }
        sleep 0.05
      done`],
    },
    // Two containers cannot share a namespace, so these are contained after they start.
    replicas: { ...curl(ALLOWED_URL), deploy: { replicas: 2 }, restart: "always" },
    returns: { ...curl(ALLOWED_URL), restart: "always" },
    limited: { ...curl(BLOCKED_URL), restart: "on-failure:3" },
  };
  const names = Object.keys(services);
  const composeServices = names.map((name) => ({ name, user: "1000:1000" }));
  let specs = takeServiceNamespaces(new Map(Object.entries(services)));
  const baseFile = path.join(dir, "snapshot.yml");
  const overrideFile = path.join(dir, "override.yml");
  fs.writeFileSync(baseFile, stringify(escapeDollars({ services })));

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
  const containerOf = async (service: string): Promise<Docker.Container> => {
    const [entry] = await docker.listContainers({
      all: true,
      filters: { label: [`com.docker.compose.project=${project}`, `com.docker.compose.service=${service}`] },
    });
    return docker.getContainer(entry.Id);
  };
  const finished = async (service: string): Promise<{ code: number; output: string }> => {
    const container = await containerOf(service);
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

    // As one that ended before a pass could contain it, and Compose can start it again.
    const [ended] = await docker.listContainers({
      all: true,
      filters: { status: ["exited"], label: [`com.docker.compose.project=${project}`, "com.docker.compose.service=replicas"] },
    });
    const replica = docker.getContainer(ended.Id);
    const egressName = `shipit-egress-${sessionId}`;
    const attached = async () => egressName in (await replica.inspect()).NetworkSettings.Networks;
    if (!(await attached())) await docker.getNetwork(egressName).connect({ Container: ended.Id });
    check(await attached(), "Docker keeps the route of a stopped replica");
    await contain();
    check(!(await attached()), "the pass before a start takes it away");
    await replica.start();
    const { StatusCode: code } = await replica.wait() as { StatusCode: number };
    check(!(await attached()), "and the replica starts again off the egress network");
    check(code !== 0, "so its first instruction reaches no allowed host");

    const db = (await listProjectContainers(docker, project)()).find((row) => row.service === "db");
    check(Boolean(db?.networks?.[`shipit-session-${sessionId}`]), "the preview address of a service comes from its holder");
    const hostname = execFileSync("docker", ["exec", db!.ref, "hostname"]).toString().trim();
    check(hostname === "database", "a declared hostname applies");

    // What ShipIt runs after each edit of the Compose file.
    const cli = new ComposeCli({
      sessionId, workspaceDir: dir, composeStateDir: path.join(dir, "state"), confined: { build: () => Promise.resolve(), up: () => Promise.resolve() },
    });
    const removed = await cli.removeOrphanContainers(new Set(names));
    check(removed.length === 0, `an edited Compose file removes no container of a service it still holds: ${removed.join(", ")}`);
    const running = await cli.runningServices();
    check(running.includes("db") && running.every((name) => names.includes(name)), `only services count as running: ${running.join(", ")}`);

    const again = await start();
    check(JSON.stringify([...again]) === JSON.stringify([...holders]), "a second start keeps the holders");
    const after = (await listProjectContainers(docker, project)()).find((row) => row.service === "db");
    check(after?.ref === db!.ref, "and does not recreate a running service");
    check((await finished("first")).code === 0, "a restarted service has its network at once too");

    // No pass of ShipIt's comes before a run that Docker's restart policy starts (nikzlabs/shipit#3510).
    const returns = await containerOf("returns");
    await until("a service with `restart: always` runs again each time its program ends", async () => (await returns.inspect()).RestartCount >= 4);
    check(await answers(returns) >= 3, "and reaches an allowed host from the first instruction of a run");
    const limited = await containerOf("limited");
    await until("one with `restart: on-failure:3` ends", async () => !(await limited.inspect()).State.Running);
    const runs = (await limited.inspect()).RestartCount + 1;
    check(runs === (contained ? 4 : 1), `after ${runs} run(s)`);
    check((await answers(limited) === 0) === contained, `a host outside the allowlist is ${contained ? "refused" : "open"} in each of them`);
    const ofReplica = await replica.inspect();
    check(ofReplica.HostConfig.RestartPolicy?.Name === "no" && ofReplica.RestartCount === 0, "a replica, which has no holder, is not started again");

    await until("Docker waits between two runs", async () => (await returns.inspect()).State.Restarting);
    await cli.stopFrom("returns", null);
    const { RestartCount: whenStopped } = await returns.inspect();
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const stopped = await returns.inspect();
    check(stopped.State.Status === "exited" && stopped.RestartCount === whenStopped, "a service stopped then stays stopped");

    const holder = (await start()).get("returns")!;
    await until("until it is started again", async () => (await returns.inspect()).RestartCount >= 1);
    await docker.getContainer(holder).kill();
    await until("a service whose holder ended does not run again", async () => !(await returns.inspect()).State.Running);
    const cutOff = (await returns.inspect()).State.Error;
    check(cutOff !== "", `because Docker cannot start it without its network: ${cutOff}`);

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

    const steady = docker.getContainer((await listProjectContainers(docker, project)()).find((row) => row.service === "steady")!.ref);
    const uptime = () => Number(fs.readFileSync("/proc/uptime", "utf-8").split(" ")[0]);
    let refreshing = true;
    const frozen: number[] = [];
    const watch = (async () => {
      while (refreshing) {
        if ((await steady.inspect()).State.Paused) frozen.push(uptime());
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    })();
    const renewed = await containerOf("returns");
    await until("a service on a new holder restarts too", async () => (await renewed.inspect()).RestartCount >= 4);
    await until("Docker waits to restart it when its rules are replaced", async () => (await renewed.inspect()).State.Restarting);
    await contain(true);
    refreshing = false;
    await watch;
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    const failures = [...(await steady.logs({ stdout: true, stderr: true })).toString("utf-8").matchAll(/LOOKUP-FAILED (\S+) (\S+)/g)]
      .map((match) => ({ began: Number(match[1]), ended: Number(match[2]) }));
    console.log(`frozen ${frozen[0]} to ${frozen.at(-1)}; failed lookups: ${JSON.stringify(failures)}`);
    check(frozen.length > 0, "a running service is frozen while its rules are replaced");
    // One that was already waiting for its answer when the freeze came can time out.
    check(failures.every(({ began, ended }) => began <= frozen[0] && ended >= frozen[0]), "and loses no lookup that it makes before or after");

    const before = await answers(renewed);
    await until("a service restarted since then reaches an allowed host", async () => await answers(renewed) > before);

    const orphans = await cli.removeOrphanContainers(new Set(names.filter((name) => name !== "steady")));
    check(orphans.length === 1 && orphans[0].includes("steady"), `a service that left the file is removed: ${orphans.join(", ")}`);

    await releaseNetnsHolders(docker, sessionId);
    execFileSync("docker", ["compose", "-p", project, "down", "--remove-orphans"], { stdio: "inherit", cwd: fs.mkdtempSync(path.join(dir, "empty-")) });
    const networks = await docker.listNetworks({ filters: { name: [`shipit-session-${sessionId}`] } });
    check(networks.length === 0, "down removes the session network");
  } catch (error) {
    // The cleanup check below can fail too, and would hide this one.
    console.error(error);
    throw error;
  } finally {
    await cleanupSessionDockerResources(docker, sessionId);
    const left = await docker.listContainers({ all: true, filters: { label: [`shipit-parent-session=${sessionId}`] } });
    check(left.length === 0, "nothing is left");
  }
}

const labels = (await docker.getImage(sidecarImage).inspect()).Config.Labels ?? {};
check(Boolean(labels["com.docker.compose.service"]), "the sidecar image has Compose's labels, as on an install");
for (const policy of ["contained", "open"] as const) await verify(policy);
