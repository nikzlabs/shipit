/**
 * Image isolation on a real Docker daemon (docs/352-session-image-isolation): two sessions with
 * ShipIt's own Compose start path, and the real Docker CLI behind the Docker proxy. Runs in CI;
 * elsewhere it needs SESSION_IMAGES_HELPER_IMAGE (docker/Dockerfile.compose-helper),
 * SESSION_EGRESS_SIDECAR_IMAGE (docker/Dockerfile.egress-sidecar), SESSION_DOCKER_CLI (the CLI of
 * docker/Dockerfile.session-worker.docker) and a network.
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
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setComposeHelperImage } from "./compose-helper.js";
import { composeProjectName } from "./compose-stack-reaper.js";
import { createDockerProxy, PARENT_SESSION_LABEL } from "./docker-proxy.js";
import { NO_HOST_ADDRESS_OPTION } from "./egress-firewall.js";
import { parseImageRef } from "./image-refs.js";
import { _setLocalBlockForTest, initLocalBlock } from "./local-block.js";
import { ServiceManager } from "./service-manager.js";
import { SessionImages } from "./session-images.js";

const run = promisify(execFile);
const HELPER = process.env.SESSION_IMAGES_HELPER_IMAGE;
const SESSION_CLI = process.env.SESSION_DOCKER_CLI ?? "docker";
const PUBLIC = "busybox:1.37";
const OLD_PUBLIC = "busybox:1.36";
const root = HELPER ? fs.mkdtempSync(path.join(os.tmpdir(), "session-images-docker-")) : "";
const docker = new Docker();

async function cli(args: string[], env: NodeJS.ProcessEnv = {}, cwd = root, bin = "docker", input = ""): Promise<string> {
  try {
    const command = run(bin, args, { cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024, timeout: 120_000, killSignal: "SIGKILL" });
    command.child.stdin?.on("error", () => { /* the command ended before it read its input */ });
    command.child.stdin?.end(input);
    const { stdout } = await command;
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
  }, 300_000);

  afterAll(async () => {
    for (const session of sessions) await session.stop();
    await images.sweep(() => [], () => false);
    fs.rmSync(root, { recursive: true, force: true });
  }, 300_000);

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

    it("builds the images of services that are not in the start, and does not start those", async () => {
      const a = open();
      const on = (dockerfile_inline: string): object => ({ build: { context: ".", dockerfile_inline } });
      const services = {
        app: on("FROM chain/mid:dev\nRUN cat /who > /from\n"),
        mid: { ...on("FROM chain/base:dev\nRUN echo and mid >> /who\n"), image: "chain/mid:dev" },
        base: { ...on(`FROM ${PUBLIC}\nRUN echo base > /who\n`), image: "chain/base:dev", profiles: ["build-only"], env_file: "absent.env" },
        user: { image: "chain/base:dev" },
      };
      await a.start(services, ["app"]);
      expect(await a.read("app", "/from")).toBe("base\nand mid");
      const running = await cli(["ps", "-a", "--filter", `label=com.docker.compose.project=${composeProjectName(a.id)}`, "--format", "{{.Label \"com.docker.compose.service\"}}"]);
      expect(running).toBe("app");

      const b = open();
      await b.start(services, ["user"]);
      expect(await b.read("user", "/who")).toBe("base");
      await expect(b.start({ x: { ...on("FROM loop/y:1"), image: "loop/x:1" }, y: { ...on("FROM loop/x:1"), image: "loop/y:1" } }, ["x"]))
        .rejects.toThrow(/none can be built first/);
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

  afterEach(() => { vi.unstubAllEnvs(); });

  // docs/355-agent-vms req 6. In CI a missing /dev/kvm fails: a skip there would hide that nothing tests this.
  it.skipIf(!process.env.CI && !fs.existsSync("/dev/kvm"))("lets a service that is not root open /dev/kvm", async () => {
    // With a worker identity, ShipIt's override adds a group too, and Compose must keep all three.
    vi.stubEnv("SHIPIT_SESSION_WORKER_UID", "5678");
    fs.chmodSync(root, 0o755);
    const session = open();
    const gid = String(fs.statSync("/dev/kvm").gid);
    await session.start({
      vm: {
        image: PUBLIC,
        user: "1234:1234",
        group_add: ["4321"],
        devices: ["/dev/kvm:/dev/kvm"],
        command: ["sh", "-c", "id -G > /tmp/groups; (exec 3<>/dev/kvm) && echo opened > /tmp/kvm; sleep 300"],
      },
    }, ["vm"]);
    await expect.poll(() => session.read("vm", "/tmp/kvm").catch(() => ""), { timeout: 10_000 }).toBe("opened");
    expect((await session.read("vm", "/tmp/groups")).split(" ")).toEqual(expect.arrayContaining([gid, "4321", "5678"]));
  });

  describe("Docker access", () => {
    const proxies: http.Server[] = [];
    const requests: { request: string; answer: string }[] = [];

    // A hung command says nothing about where it hangs.
    afterEach(({ task }) => {
      if (task.result?.state === "fail") console.error(requests.map(({ request, answer }) => `${request} -> ${answer}`).join("\n"));
      requests.length = 0;
    });

    /** The environment of a session whose `DOCKER_HOST` is a proxy of its own. */
    async function proxyFor(session: Session, sessionNetworkName?: string): Promise<NodeJS.ProcessEnv> {
      const proxy = createDockerProxy({
        getSessionByContainerIp: () => ({ sessionId: session.id, hostWorkspaceDir: session.dir, dockerAccess: true, sessionNetworkName }), images,
      });
      proxies.push(proxy);
      proxy.on("upgrade", (req) => requests.push({ request: `${req.method} ${req.url}`.slice(0, 200), answer: "an upgrade" }));
      proxy.on("request", (req, res) => {
        const entry = { request: `${req.method} ${req.url}`.slice(0, 200), answer: "none" };
        requests.push(entry);
        res.on("close", () => { entry.answer = `${res.statusCode}${res.writableFinished ? "" : " cut off"}`; });
      });
      await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      // The session image's CLI has no buildx, so it uses the classic builder.
      return { DOCKER_HOST: `tcp://127.0.0.1:${(proxy.address() as AddressInfo).port}`, DOCKER_BUILDKIT: "0" };
    }

    async function dockerFor(session: Session): Promise<(...args: string[]) => Promise<string>> {
      const env = await proxyFor(session);
      return (...args) => cli(args, env, session.dir, SESSION_CLI);
    }

    const output = (inSession: (...args: string[]) => Promise<string>, image: string, ...command: string[]): Promise<string> =>
      inSession("run", "--rm", "--network", "none", image, ...command);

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

      const id = await inA("build", "-q", "--build-arg", "x=1", ".");
      expect(await output(inA, id, "cat", "/who")).toBe("a");
      const foreign = await inA("image", "inspect", "web:dev", "--format", "{{.Id}}");
      for (const ref of [foreign, foreign.slice(7, 19), images.privateName(a.id, parseImageRef("web:dev")!)]) {
        await expect(inB("image", "inspect", ref)).rejects.toThrow(/No such image/i);
        await expect(inB("save", "-o", "stolen.tar", ref)).rejects.toThrow(/No such image/i);
        await expect(inB("create", "--network", "none", "--pull=never", ref)).rejects.toThrow(/No such image/i);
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

    describe("docker run and docker exec, with the firewall that sessions have", () => {
      let session: Session;
      let network: string;
      let env: NodeJS.ProcessEnv;

      beforeAll(async () => {
        session = open();
        network = `shipit-session-${session.id.slice(0, 12)}`;
        expect(await initLocalBlock(docker)).toBe(true);
        // As `ensureDockerAccessNetwork` makes it.
        await docker.createNetwork({
          Name: network, Driver: "bridge", Internal: true, EnableIPv6: false, Options: { ...NO_HOST_ADDRESS_OPTION }, Labels: { [PARENT_SESSION_LABEL]: session.id },
        });
        env = await proxyFor(session, network);
      });

      afterAll(async () => {
        _setLocalBlockForTest(false);
        const left = await cli(["ps", "-aq", "--filter", `label=${PARENT_SESSION_LABEL}=${session.id}`]);
        if (left) await cli(["rm", "-f", ...left.split("\n")]);
        for (const name of [network, `shipit-egress-${session.id}`]) await cli(["network", "rm", "-f", name]);
      });

      it.each([["the session's CLI", SESSION_CLI], ["the CLI of this machine", "docker"]])("work with %s", async (_which, bin) => {
        const inSession = (args: string[], input?: string): Promise<string> => cli(args, env, session.dir, bin, input);
        console.log(await inSession(["version", "--format", "CLI {{.Client.Version}}"]));
        // Several: the command can end at any point of the firewall's installation.
        for (let round = 0; round < 5; round++) expect(await inSession(["run", "--rm", PUBLIC, "echo", "printed"])).toBe("printed");
        await expect(inSession(["run", "--rm", PUBLIC, "sh", "-c", "echo broken >&2; exit 3"]))
          .rejects.toMatchObject({ cause: { code: 3, stderr: "broken\n" } });
        expect(await inSession(["run", "-i", "--rm", PUBLIC, "sh", "-c", "cat; sleep 1; echo after"], "typed\n")).toBe("typed\nafter");

        const id = await inSession(["run", "-d", PUBLIC, "sleep", "300"]);
        const networks = JSON.parse(await cli(["inspect", id, "--format", "{{json .NetworkSettings.Networks}}"])) as object;
        expect(Object.keys(networks).sort()).toEqual([`shipit-egress-${session.id}`, network]);
        expect(await inSession(["exec", id, "echo", "printed"])).toBe("printed");
        expect(await inSession(["exec", "-i", id, "sh", "-c", "cat; sleep 1; echo after"], "typed\n")).toBe("typed\nafter");
        await expect(inSession(["exec", id, "sh", "-c", "exit 4"])).rejects.toMatchObject({ cause: { code: 4 } });
        await inSession(["exec", "-d", id, "touch", "/detached"]);
        await inSession(["exec", id, "sh", "-c", "until [ -e /detached ]; do sleep 0.1; done"]);
        await inSession(["rm", "-f", id]);
      });

      it("follow the size of the client's terminal", async () => {
        const waitForSize = `sh -c 'for i in $(seq 100); do [ "$(stty size)" = "41 101" ] && echo followed && exit; sleep 0.1; done'`;
        const inTerminal = (command: string): Promise<string> => cli(
          ["-qec", `stty rows 24 cols 80; (sleep 3; stty -F /dev/tty rows 41 cols 101) & ${SESSION_CLI} ${command} ${waitForSize}`, "/dev/null"],
          env, session.dir, "script",
        );
        expect(await inTerminal(`run --rm -it ${PUBLIC}`)).toContain("followed");
        const id = await cli(["run", "-d", PUBLIC, "sleep", "300"], env, session.dir, SESSION_CLI);
        expect(await inTerminal(`exec -it ${id}`)).toContain("followed");
      });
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
