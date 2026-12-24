/* eslint-disable */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Docker from "dockerode";
import { beforeAll, describe, it } from "vitest";
import { setComposeHelperImage } from "./compose-helper.js";
import { composeProjectName } from "./compose-stack-reaper.js";
import { cleanupSessionDockerResources } from "./container-lifecycle.js";
import { initLocalBlock } from "./local-block.js";
import { ServiceManager } from "./service-manager.js";
import { ServiceEventRouter } from "./service-event-router.js";
import { SessionContainerManager } from "./session-container.js";

const docker = new Docker();
const sh = (cmd: string): string => { try { return execFileSync("sh", ["-c", cmd]).toString().trim(); } catch (e) { return "ERR " + String(e); } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (...a: unknown[]) => process.stdout.write("LAB " + a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n");

describe.each(["open", "contained"])("%s", (policy) => {
  beforeAll(async () => {
    const helper = process.env.SESSION_IMAGES_HELPER_IMAGE!;
    setComposeHelperImage({ status: "ready", name: helper, id: sh(`docker image inspect ${helper} --format '{{.Id}}'`) }, docker);
    say("block", await initLocalBlock(docker), sh("docker version --format '{{.Server.Version}}'; docker compose version"));
  }, 120_000);

  it("the issue's file, through ServiceManager", async () => {
    const contained = policy === "contained";
    const id = randomUUID();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lab-"));
    fs.chmodSync(root, 0o755);
    const dir = path.join(root, "workspace");
    fs.mkdirSync(dir);
    const user = contained ? '    user: "1000:1000"\n' : "";
    fs.writeFileSync(path.join(dir, "docker-compose.yml"), `services:
  crash:
    image: node:24-slim
${user}    command: ["node", "-e", "console.log('START', new Date().toISOString()); setTimeout(() => process.exit(3), 4000)"]
    restart: always
    x-shipit-preview: manual
  quick:
    image: busybox:1.37
${user}    command: ["sh", "-c", "echo QUICK; exit 1"]
    restart: always
${contained ? "" : "    pre_stop: [{ command: [\"true\"] }]\n"}    x-shipit-preview: manual
  limited:
    image: busybox:1.37
${user}    command: ["sh", "-c", "echo LIMITED; exit 5"]
    restart: on-failure:3
    x-shipit-preview: manual
  copies:
    image: busybox:1.37
${user}    command: ["sh", "-c", "sleep 3; exit 6"]
    restart: always
    deploy: { replicas: 2 }
    x-shipit-preview: manual
`);
    const cm = new SessionContainerManager({ docker, imageName: "none", networkName: "bridge", resolveEgressConfig: () => ({ contained, extraHosts: [] }) } as never);
    const managers = new Map<string, ServiceManager>();
    const mgr = new ServiceManager({
      sessionId: id, workspaceDir: dir, serviceEnvDir: path.join(root, "service-env"),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false }, docker,
      containServicesFn: (names) => cm.containComposeServices(id, names),
      containmentSettledFn: () => cm.composeEgressSettled(id),
      firewallPolicy: contained ? "contained" : "open",
      containServiceDns: cm.isEgressDnsContained(id), containServiceProxy: cm.isEgressProxyContained(id),
      ensureSessionNetworkModeFn: (internal) => cm.ensureSessionNetworkMode(id, internal),
      prepareContainedStartFn: (names) => cm.prepareComposeServiceStart(id, names),
      ensureNamespacesFn: (specs, names) => cm.ensureServiceNamespaces(id, specs, names),
      releaseNamespacesFn: () => cm.releaseServiceNamespaces(id),
    });
    managers.set(id, mgr);
    await cm.startHealthMonitor();
    const router = new ServiceEventRouter({ docker, serviceManagers: managers, containerManager: cm });
    router.start();
    const t0 = Date.now();
    const lastSaid = new Map<string, string>();
    mgr.on("service_status", (s) => lastSaid.get(s.name) === `${s.status}${s.error}` ? undefined : lastSaid.set(s.name, `${s.status}${s.error}`) && say(((Date.now() - t0) / 1000).toFixed(1), policy, s.name, s.status, "|", s.error ?? ""));
    const ps = (name: string) => sh(`docker ps -a --filter label=com.docker.compose.project=${composeProjectName(id)} --filter label=com.docker.compose.service=${name} --format '{{.State}} {{.Status}} {{.ID}}'`);
    const state = (name: string) => sh(`docker inspect $(docker ps -aq --filter label=com.docker.compose.project=${composeProjectName(id)} --filter label=shipit-service-name=${name} | head -1) --format '{{.State.Status}} restarts={{.RestartCount}} policy={{.HostConfig.RestartPolicy.Name}} err={{.State.Error}}'`);
    const restarting = async (name: string) => { for (let i = 0; i < 1500 && !state(name).startsWith("restarting"); i++) await sleep(20); };
    try {
      await mgr.start();
      say("=== crash 30s"); await mgr.startService("crash"); await sleep(30_000);
      say("list", mgr.getServices().find((s) => s.name === "crash"), "docker", state("crash"));
      say("follower log", mgr.getLogBuffer("crash").replaceAll("\n", " / "));
      say("=== stop running"); await mgr.stopService("crash"); await sleep(6_000);
      say("after stop", mgr.getService("crash"), state("crash"));
      say("=== limited"); await mgr.startService("limited"); await sleep(6_000);
      say("limited", mgr.getService("limited"), state("limited"), mgr.getLogBuffer("limited").replaceAll("\n", " / "));
      say("=== copies"); await mgr.startService("copies"); await sleep(9_000);
      say("copies", mgr.getService("copies"), ps("copies"), state("copies"));
      say("=== quick, stopped between two runs"); await mgr.startService("quick"); await sleep(5_000); await restarting("quick");
      say("before stop", mgr.getService("quick"), state("quick"));
      await mgr.stopService("quick"); say("right after stop", mgr.getService("quick"), state("quick")); await sleep(15_000);
      say("after stop", mgr.getService("quick"), state("quick"));
      say("=== holder dies between two runs"); await mgr.startService("quick"); await sleep(4_000); await restarting("quick");
      sh(`docker kill $(docker ps -q --filter label=shipit-egress-netns-holder=quick --filter label=shipit-parent-session=${id})`);
      await sleep(500); say("0.5s later", mgr.getService("quick"), state("quick"));
      await sleep(15_000); say("15s later", mgr.getService("quick"), state("quick"));
      await mgr.refreshServices(); say("next listing", mgr.getService("quick"));
      await mgr.startService("quick"); await sleep(1_500); say("started again", mgr.getService("quick"), state("quick"));
      say("=== refresh of the rules while it crash-loops");
      for (let i = 0; i < 5; i++) { await cm.containComposeServices(id, ["quick"], true); say("refresh ok", state("quick")); }
      say("=== whole stack stop"); await mgr.startService("crash"); await mgr.stop();
      say("left", sh(`docker ps -a --filter label=shipit-parent-session=${id} --format '{{.Names}} {{.State}}'`) || "nothing");
    } catch (err) {
      say("THREW", String(err), (err as { errors?: unknown[] }).errors?.map(String) ?? "");
      throw err;
    } finally {
      router.stop();
      await mgr.stop();
      cm.stopHealthMonitor?.();
      await cleanupSessionDockerResources(docker, id);
    }
  }, 400_000);
});
