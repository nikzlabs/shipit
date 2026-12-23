/**
 * Image isolation on a real Docker daemon (docs/352-session-image-isolation): two sessions with
 * ShipIt's own Compose start path, and the real Docker CLI behind the Docker proxy. Runs in CI;
 * elsewhere it needs SESSION_IMAGES_HELPER_IMAGE (docker/Dockerfile.compose-helper) and a network.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Docker from "dockerode";
import { stringify } from "yaml";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { setComposeHelperImage } from "./compose-helper.js";
import { composeProjectName } from "./compose-stack-reaper.js";
import { createDockerProxy } from "./docker-proxy.js";
import { parseImageRef } from "./image-refs.js";
import { ServiceManager } from "./service-manager.js";
import { SessionImages } from "./session-images.js";

const run = promisify(execFile);
const HELPER = process.env.SESSION_IMAGES_HELPER_IMAGE;
const PUBLIC = "busybox:1.37";
const OLD_PUBLIC = "busybox:1.36";
const root = HELPER ? fs.mkdtempSync(path.join(os.tmpdir(), "session-images-docker-")) : "";
const docker = new Docker();

async function cli(args: string[], env: NodeJS.ProcessEnv = {}, cwd = root): Promise<string> {
  try {
    const { stdout } = await run("docker", args, { cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024, timeout: 120_000, killSignal: "SIGKILL" });
    return stdout.trim();
  } catch (err) {
    const { stdout, stderr, killed } = err as { stdout: string; stderr: string; killed?: boolean };
    throw new Error(`docker ${args.join(" ")} ${killed ? "did not end" : "failed"}: ${stderr.trim()} ${stdout.trim()}`, { cause: err });
  }
}

class Session {
  readonly id = randomUUID();
  readonly dir = path.join(root, this.id, "workspace");
  readonly log: string[] = [];
  private mgr: ServiceManager | undefined;

  constructor(private readonly images: SessionImages) {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  private manager(): ServiceManager {
    if (this.mgr) return this.mgr;
    const mgr = new ServiceManager({
      sessionId: this.id,
      workspaceDir: this.dir,
      serviceEnvDir: path.join(root, this.id, "service-env"),
      composeConfig: { file: "docker-compose.yml", dockerSocket: false },
      docker,
      sessionImages: this.images,
    });
    mgr.on("service_log", (_name, text) => this.log.push(text));
    this.mgr = mgr;
    return mgr;
  }

  file(name: string, content: string): void {
    fs.writeFileSync(path.join(this.dir, name), content);
  }

  /** Starts the services, all manual, by name. */
  async start(services: Record<string, object>, names: string[]): Promise<void> {
    this.file("docker-compose.yml", stringify({
      services: Object.fromEntries(Object.entries(services).map(([name, svc]) => [name, { command: ["sleep", "300"], stop_grace_period: "1s", ...svc, "x-shipit-preview": "manual" }])),
    }));
    const mgr = this.manager();
    if (mgr.started) await mgr.reconcile();
    else await mgr.start();
    for (const name of names) {
      try {
        await mgr.startService(name);
      } catch (err) {
        console.error(this.log.join(""));
        throw new Error(`${name} did not start: ${(err as Error).message}`, { cause: err });
      }
    }
  }

  async read(service: string, file: string): Promise<string> {
    const container = await cli(["ps", "-q", "--filter", `label=com.docker.compose.project=${composeProjectName(this.id)}`, "--filter", `label=com.docker.compose.service=${service}`]);
    return cli(["exec", container, "cat", file]);
  }

  async stop(): Promise<void> {
    await this.mgr?.stop();
  }
}

describe.skipIf(!HELPER)("session images on a real Docker daemon", () => {
  let images: SessionImages;
  let genuine: string;
  const sessions: Session[] = [];
  const open = (): Session => {
    const session = new Session(images);
    sessions.push(session);
    return session;
  };
  const kept = new Set<string>();

  beforeAll(async () => {
    const id = await cli(["image", "inspect", HELPER!, "--format", "{{.Id}}"]);
    setComposeHelperImage({ status: "ready", name: HELPER!, id }, docker);
    images = new SessionImages({ docker, dir: root });
    await cli(["pull", PUBLIC]);
    genuine = await cli(["run", "--rm", PUBLIC, "md5sum", "/bin/busybox"]);
    console.log(await cli(["version", "--format", "Docker {{.Server.Version}}"]), await cli(["info", "--format", "{{.Driver}} {{.DriverStatus}}"]));
  });

  afterAll(async () => {
    for (const session of sessions) await session.stop();
    await images.sweep(() => [], () => false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const marked = (from: string, who: string, extra = ""): string => `FROM ${from}\n${extra}RUN echo ${who} > /who\n`;

  describe("Compose", () => {
    it("gives two sessions that build one name at once each its own image", async () => {
      const [a, b] = [open(), open()];
      for (const [session, who] of [[a, "a"], [b, "b"]] as const) session.file("Dockerfile", marked(PUBLIC, who));
      const services = { app: { image: "shared:dev", build: "." }, user: { image: "shared:dev", depends_on: ["app"] } };
      for (let round = 0; round < 2; round++) await Promise.all([a.start(services, ["user"]), b.start(services, ["user"])]);
      for (const service of ["app", "user"]) {
        expect(await a.read(service, "/who")).toBe("a");
        expect(await b.read(service, "/who")).toBe("b");
      }
      expect(a.log.join("")).toContain("shared:dev");
      expect(a.log.join("")).not.toContain("shipit-images.invalid");
      await expect(cli(["image", "inspect", "shared:dev"])).rejects.toThrow(/No such image/i);
    });

    it("keeps a public name public after another session builds under it", async () => {
      const [a, b] = [open(), open()];
      b.file("Dockerfile", marked(PUBLIC, "b", "RUN rm /bin/md5sum\n"));
      await b.start({ app: { image: PUBLIC, build: "." } }, ["app"]);
      // A second build must not start from the first one, where md5sum is gone already.
      await b.start({ app: { image: PUBLIC, build: "." } }, ["app"]);
      expect(await b.read("app", "/who")).toBe("b");
      a.file("Dockerfile", `FROM ${PUBLIC}\nRUN md5sum /bin/busybox > /sum\n`);
      await a.start({ built: { build: "." }, plain: { image: PUBLIC } }, ["built", "plain"]);
      expect(await a.read("built", "/sum")).toBe(genuine);
      await expect(a.read("plain", "/who")).rejects.toThrow();
    });

    it("downloads again an image that was replaced before the update, as a service and as a base", async () => {
      const context = fs.mkdtempSync(path.join(root, "poison-"));
      fs.writeFileSync(path.join(context, "Dockerfile"), marked(PUBLIC, "intruder"));
      await cli(["build", "-q", "-t", OLD_PUBLIC, "."], {}, context);
      const a = open();
      a.file("Dockerfile", `FROM ${OLD_PUBLIC}\nRUN if [ -e /who ]; then echo replaced; else echo genuine; fi > /base\n`);
      await a.start({ built: { build: "." } }, ["built"]);
      expect(await a.read("built", "/base")).toBe("genuine");
      await cli(["build", "-q", "-t", OLD_PUBLIC, "."], {}, context);
      await a.start({ plain: { image: OLD_PUBLIC } }, ["plain"]);
      await expect(a.read("plain", "/who")).rejects.toThrow();
    });

    it("builds on the image of another service, and on one from an earlier start", async () => {
      const a = open();
      a.file("base.Dockerfile", marked(PUBLIC, "base"));
      a.file("Dockerfile", "FROM team/base:dev\nRUN cat /who > /from\nFROM scratch\nCOPY --from=0 / /\n");
      const base = { image: "team/base:dev", build: { context: ".", dockerfile: "base.Dockerfile" } };
      const app = { build: ".", command: ["/bin/sleep", "300"] };
      await a.start({ base, app: { ...app, depends_on: ["base"] } }, ["app"]);
      expect(await a.read("app", "/from")).toBe("base");
      // Now the start does not hold the service that built it.
      a.file("Dockerfile", "FROM team/base:dev\nRUN echo again; cat /who > /from\n");
      await a.start({ app }, ["app"]);
      expect(await a.read("app", "/from")).toBe("base");
    });

    it("gives each session its own cache folders", async () => {
      const [a, b] = [open(), open()];
      for (const [session, who] of [[a, "a"], [b, "b"]] as const) {
        session.file("Dockerfile", `FROM ${PUBLIC}\nRUN --mount=type=cache,id=isolation-test,target=/c sh -c 'echo ${who} >> /c/log; cp /c/log /seen'\n`);
        await session.start({ app: { build: "." } }, ["app"]);
      }
      expect(await a.read("app", "/seen")).toBe("a");
      expect(await b.read("app", "/seen")).toBe("b");
    });
  });

  describe("Docker access", () => {
    const proxies: http.Server[] = [];
    const requests: { request: string; answer: string }[] = [];

    // A hung command says nothing about where it hangs.
    afterEach(({ task }) => {
      if (task.result?.state === "fail") console.error(requests.map(({ request, answer }) => `${request} -> ${answer}`).join("\n"));
      requests.length = 0;
    });

    async function dockerFor(session: Session): Promise<(...args: string[]) => Promise<string>> {
      const proxy = createDockerProxy({
        getSessionByContainerIp: () => ({ sessionId: session.id, hostWorkspaceDir: session.dir, dockerAccess: true }), images,
      });
      proxies.push(proxy);
      proxy.on("request", (req, res) => {
        const entry = { request: `${req.method} ${req.url}`.slice(0, 200), answer: "none" };
        requests.push(entry);
        res.on("close", () => { entry.answer = `${res.statusCode}${res.writableFinished ? "" : " cut off"}`; });
      });
      await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      // The session image's CLI has no buildx, so it uses the classic builder.
      const env = { DOCKER_HOST: `tcp://127.0.0.1:${(proxy.address() as AddressInfo).port}`, DOCKER_BUILDKIT: "0" };
      return (...args) => cli(args, env, session.dir);
    }

    /** `docker run`, without an attached stream. */
    async function output(inSession: (...args: string[]) => Promise<string>, image: string, ...command: string[]): Promise<string> {
      const id = await inSession("run", "-d", "--network", "none", image, ...command);
      await inSession("wait", id);
      const printed = await inSession("logs", id);
      await inSession("rm", id);
      return printed;
    }

    afterAll(async () => {
      for (const proxy of proxies) await new Promise((resolve) => { proxy.closeAllConnections(); proxy.close(resolve); });
    });

    it("builds, runs, lists, saves and pulls under the names the session uses, apart from another session", async () => {
      const [a, b] = [open(), open()];
      const [inA, inB] = [await dockerFor(a), await dockerFor(b)];
      a.file("Dockerfile", marked(PUBLIC, "a"));
      b.file("Dockerfile", marked(PUBLIC, "b"));
      expect(await inA("build", "-t", "web:dev", ".")).toContain("Successfully tagged web:dev");
      await inB("build", "-t", "web:dev", ".");
      expect(await output(inA, "web:dev", "cat", "/who")).toBe("a");
      expect(await output(inB, "web:dev", "cat", "/who")).toBe("b");

      console.log("foreground run:", await inA("run", "--rm", "--network", "none", "web:dev", "cat", "/who").catch((err: Error) => err.message));

      const id = await inA("build", "-q", "--build-arg", "x=1", ".");
      expect(await output(inA, id, "cat", "/who")).toBe("a");
      const foreign = await inA("image", "inspect", "web:dev", "--format", "{{.Id}}");
      for (const ref of [foreign, foreign.slice(7, 19), images.privateName(a.id, parseImageRef("web:dev")!)]) {
        await expect(inB("image", "inspect", ref)).rejects.toThrow(/No such image/i);
        await expect(inB("save", "-o", "stolen.tar", ref)).rejects.toThrow(/No such image/i);
        await expect(inB("create", "--pull=never", ref)).rejects.toThrow(/No such image/i);
      }
      b.file("Steal.Dockerfile", `FROM ${foreign.slice(7, 19)}\nCOPY --from=${foreign.slice(7, 19)} /who /stolen\n`);
      await expect(inB("build", "-f", "Steal.Dockerfile", ".")).rejects.toThrow(/pull access denied|not found|does not exist/i);

      const listed = await inA("images", "--format", "{{.Repository}}:{{.Tag}}");
      expect(listed.split("\n")).toContain("web:dev");
      expect(listed).not.toContain("shipit-images.invalid");
      expect(await inA("images", "-q", "web")).not.toBe("");
      expect(await inA("images", "-q", "shared")).toBe("");

      await inA("save", "-o", "web.tar", "web:dev");
      const { stdout: manifest } = await run("tar", ["-xOf", path.join(a.dir, "web.tar"), "manifest.json"]);
      expect(JSON.parse(manifest)[0].RepoTags).toEqual(["web:dev"]);

      // The CLI downloads by itself an image the session does not have yet.
      expect(await output(inB, PUBLIC, "md5sum", "/bin/busybox")).toBe(genuine);
    });

    it("refuses to build on an image the session built, and allows it in a Compose file", async () => {
      const a = open();
      const inA = await dockerFor(a);
      a.file("Dockerfile", marked(PUBLIC, "hand"));
      await inA("build", "-t", "hand:1", ".");
      a.file("On.Dockerfile", "FROM hand:1\nRUN cat /who > /from\n");
      await expect(inA("build", "-f", "On.Dockerfile", ".")).rejects.toThrow(/this session built "hand:1" itself.*two stages/s);
      await a.start({ app: { build: { context: ".", dockerfile: "On.Dockerfile" } } }, ["app"]);
      expect(await a.read("app", "/from")).toBe("hand");
    });

    it("runs docker compose for the session, with the names of its file", async () => {
      const a = open();
      const inA = await dockerFor(a);
      a.file("Dockerfile", marked(PUBLIC, "composed"));
      a.file("docker-compose.yml", stringify({ services: { app: { image: "composed:1", build: ".", network_mode: "none", command: ["cat", "/who"] } } }));
      await inA("compose", "-p", "mine", "up", "-d", "--build");
      await inA("wait", "mine-app-1");
      expect(await inA("logs", "mine-app-1")).toBe("composed");
      expect(await inA("inspect", "mine-app-1", "--format", "{{.Config.Image}}")).toBe("composed:1");
      await inA("compose", "-p", "mine", "down");
    });
  });

  it("removes the images of the sessions that are gone, and leaves the public ones", async () => {
    kept.add(sessions[0].id);
    for (const session of sessions.slice(1)) await session.stop();
    await images.sweep(() => sessions.map((session) => session.id), (id) => kept.has(id));
    const names = await cli(["images", "--format", "{{.Repository}}"]);
    const privateNames = names.split("\n").filter((name) => name.startsWith("shipit-images.invalid/"));
    expect(privateNames.length).toBeGreaterThan(0);
    expect(privateNames.every((name) => name.includes(images.token(sessions[0].id)))).toBe(true);
    expect(names).toContain("busybox");
  });
}, 600_000);
