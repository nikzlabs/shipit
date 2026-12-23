import { beforeEach, describe, expect, it } from "vitest";
import { buildsOneOf, findBuilders, isolateSessionImages, type PublicImageUse } from "./compose-images.js";
import { canonicalName, parseImageRef } from "./image-refs.js";
import { FakeImageStore, testSessionImages } from "./image-test-helpers.js";
import type { SessionImages } from "./session-images.js";

type Services = Record<string, Record<string, any>>;

describe("isolateSessionImages", () => {
  let store: FakeImageStore;
  let images: SessionImages;
  let files: Record<string, string>;
  const own = (name: string): string => images.privateName("s1", parseImageRef(name)!);

  beforeEach(() => {
    store = new FakeImageStore();
    images = testSessionImages(store);
    files = {};
  });

  const context = () => ({
    sessionId: "s1",
    project: "shipit-s1",
    images,
    readFile: (file: string) => (file in files ? Promise.resolve(Buffer.from(files[file])) : Promise.reject(new Error("ENOENT"))),
  });
  function isolate(services: Services, plugins: Parameters<typeof isolateSessionImages>[1] = []): Promise<PublicImageUse[]> {
    return isolateSessionImages(services, plugins, context());
  }
  const from = (...lines: string[]) => ({ context: "/w", dockerfile_inline: lines.join("\n") });
  const names = (uses: PublicImageUse[]): string[] => uses.map((use) => canonicalName(use.ref).replace("docker.io/library/", ""));

  it("stores what the project builds under the session's own names, wherever the start uses it", async () => {
    files["/w/Dockerfile"] = "FROM node:24-slim";
    const services: Services = {
      app: { image: "myapp:dev", build: { context: "/w", tags: ["node:24-slim", "ghcr.io/me/app:1"] } },
      worker: { image: "docker.io/library/myapp:dev", pull_policy: "always" },
      unnamed: { build: { context: "/w" } },
      db: { image: "postgres:17", platform: "linux/amd64" },
      cached: { image: "redis", pull_policy: "never" },
    };
    const uses = await isolate(services);
    expect(services.app.image).toBe(own("myapp:dev"));
    expect(services.app.build.tags).toEqual([own("node:24-slim"), own("ghcr.io/me/app:1")]);
    expect(services.worker).toEqual({ image: own("myapp:dev"), pull_policy: "never" });
    expect(services.unnamed.image).toBe(own("shipit-s1-unnamed"));
    expect(services.db.image).toBe("docker.io/library/postgres:17");
    expect(uses.find((use) => use.ref.path === "library/postgres")).toMatchObject({ platform: "linux/amd64", whenAbsent: true });
    expect(uses.find((use) => use.ref.path === "library/redis")).toMatchObject({ whenAbsent: false });
  });

  it("lets pull_policy: always ask for the registry's image over an earlier build", async () => {
    store.set(own("tool:1"), "x");
    const services: Services = { tool: { image: "tool:1", pull_policy: "always" } };
    expect(await isolate(services)).toMatchObject([{ ref: { path: "library/tool" }, always: true }]);
    expect(services.tool).toEqual({ image: "docker.io/library/tool:1", pull_policy: "never" });
  });

  it("reads the lower-case Dockerfile that the builder falls back to", async () => {
    store.set(own("base:dev"), "x");
    files["/w/dockerfile"] = "FROM base:dev";
    const services: Services = { app: { build: { context: "/w", dockerfile: "Dockerfile" } } };
    await isolate(services);
    expect(services.app.build.additional_contexts).toEqual({ "base:dev": `docker-image://${own("base:dev")}` });
  });

  it("looks at the base images of every platform of a build", async () => {
    store.set(own("base-arm64:1"), "x");
    const services: Services = {
      app: { build: { context: "/w", dockerfile_inline: "FROM base-$TARGETARCH:1", platforms: ["linux/amd64", "linux/arm64"] } },
    };
    expect(await isolate(services)).toMatchObject([{ ref: { path: "library/base-amd64" }, platform: "linux/amd64" }]);
    expect(Object.keys(services.app.build.additional_contexts)).toEqual(["base-arm64:1"]);
  });

  it("finds an image an earlier start or the agent built", async () => {
    store.set(own("tool:1"), "x");
    const services: Services = { tool: { image: "tool:1" } };
    expect(await isolate(services)).toEqual([]);
    expect(services.tool.image).toBe(own("tool:1"));
  });

  it("starts a build from the session's own image, and asks for the public ones", async () => {
    store.set(own("hand-made:1"), "x");
    files["/w/base.Dockerfile"] = "FROM alpine";
    files["/w/Dockerfile"] = "# syntax=docker/dockerfile:1\nFROM base:dev\nCOPY --from=hand-made:1 / /\nCOPY --from=nginx / /\nCOPY --from=given / /";
    const services: Services = {
      base: { image: "base:dev", build: { context: "/w", dockerfile: "base.Dockerfile" } },
      app: { build: { context: "/w", args: { A: "1" }, additional_contexts: { given: "/w/given", extra: "docker-image://hand-made:1", pub: "docker-image://busybox" } } },
    };
    const uses = await isolate(services);
    expect(services.app.build.additional_contexts).toEqual({
      given: "/w/given",
      extra: `docker-image://${own("hand-made:1")}`,
      pub: "docker-image://busybox",
      "base:dev": "service:base",
      "hand-made:1": `docker-image://${own("hand-made:1")}`,
    });
    expect(services.app.build.args).toEqual({ A: "1", BUILDKIT_CACHE_MOUNT_NS: images.token("s1") });
    expect(services.base.build.args).toEqual({ BUILDKIT_CACHE_MOUNT_NS: images.token("s1") });
    expect(names(uses).sort()).toEqual(["alpine:latest", "busybox:latest", "docker.io/docker/dockerfile:1", "nginx:latest"]);
    expect(uses.every((use) => !use.whenAbsent)).toBe(true);
  });

  it("starts a service that builds under its base image's name from the public image", async () => {
    store.set(own("node:24-slim"), "the last build");
    files["/w/Dockerfile"] = "FROM node:24-slim";
    const services: Services = { app: { image: "node:24-slim", build: { context: "/w" } } };
    expect(names(await isolate(services))).toEqual(["node:24-slim"]);
    expect(services.app.build.additional_contexts).toBeUndefined();
  });

  it("lets the builder ask the registry when it cannot read the Dockerfile", async () => {
    store.set(own("hand:1"), "x");
    const services: Services = {
      app: { build: { context: "https://github.com/a/b.git" } },
      inline: { build: { context: "/w", dockerfile_inline: "FROM scratch" } },
      unknown: { build: { context: "/w", dockerfile_inline: `FROM \${A#x}` } },
      arm: { platform: "linux/arm64", build: { context: "/w", dockerfile_inline: "FROM app-$TARGETARCH\nCOPY --from=hand:1 / /" } },
    };
    expect(names(await isolate(services))).toEqual(["app-arm64:latest"]);
    await expect(isolate({ app: { build: { context: "/w", dockerfile_inline: `FROM \${A#x}\nCOPY --from=hand:1 / /` } } }))
      .rejects.toThrow(/a base image whose name ShipIt cannot work out/);
    expect(Object.fromEntries(Object.entries(services).map(([name, svc]) => [name, svc.build.pull]))).toEqual({
      app: true, inline: undefined, unknown: true, arm: undefined,
    });
  });

  it("refuses a stage with the name of an image the session built, which the builder would skip", async () => {
    store.set(own("base"), "x");
    const build = (dockerfile_inline: string) => isolate({ app: { build: { context: "/w", dockerfile_inline } } });
    await expect(build("FROM base AS Base\nRUN x")).rejects.toThrow(/gives a stage the name `base`/);
    await expect(build("FROM base AS other\nRUN x")).resolves.toEqual([]);
  });

  it("takes nothing for a stage that the build does not run", async () => {
    const services: Services = {
      dev: { image: "dev:1", build: { ...from("FROM alpine AS dev", "FROM rel:1 AS release"), target: "dev" } },
      rel: { image: "rel:1", build: from("FROM dev:1") },
    };
    expect([...(await findBuilders(services, new Set(["dev"]), context())).buildOnly]).toEqual([]);
    expect(names(await isolate(services))).toEqual(["alpine:latest"]);
  });

  it("refuses services that build on each other's images", async () => {
    await expect(isolate({
      c: { build: from("FROM a:1") },
      a: { image: "a:1", build: from("FROM b:1") },
      b: { image: "b:1", build: from("FROM a:1") },
    })).rejects.toThrow("none can be built first: `a` → `b` → `a`");
    // Twice the same base is no cycle.
    await expect(isolate({
      a: { image: "a:1", build: from("FROM base:1") },
      b: { build: from("FROM a:1", "COPY --from=base:1 / /") },
      base: { image: "base:1", build: from("FROM scratch") },
    })).resolves.toEqual([]);
  });

  describe("findBuilders", () => {
    const find = async (services: Services, ...started: string[]) => {
      const { buildOnly, images: missing, services: absent } = await findBuilders(services, new Set(started), context());
      return { buildOnly: [...buildOnly], images: [...missing].map((name) => name.replace("docker.io/library/", "")), services: [...absent] };
    };

    it("follows a chain, however a build names the image, and takes one builder of each", async () => {
      expect(await find({
        app: { build: { ...from("FROM alpine", "COPY --from=mid:1 / /"), additional_contexts: { x: "docker-image://tagged:1", y: "service:named" } } },
        mid: { image: "mid:1", build: from("FROM base:1") },
        base: { image: "base:1", build: from("FROM scratch") },
        again: { image: "base:1", build: from("FROM scratch") },
        tags: { build: { ...from("FROM scratch"), tags: ["tagged:1"] } },
        named: { build: from("FROM scratch") },
        other: { image: "other:1", build: from("FROM nginx") },
      }, "app")).toEqual({ buildOnly: ["named", "tags", "mid", "base"], images: ["alpine:latest"], services: [] });
    });

    it("reports what the model does not build, for a service that only runs an image too", async () => {
      expect(await find({
        app: { build: { ...from("FROM gone:1"), additional_contexts: { y: "service:absent" } } },
        worker: { image: "app:1" },
        registry: { image: "fresh:1", pull_policy: "always" },
      }, "app", "worker", "registry")).toEqual({ buildOnly: [], images: ["gone:1", "app:1"], services: ["absent"] });
    });

    it("needs no builder for an image the session has, or for the base a service builds over", async () => {
      store.set(own("base:1"), "built earlier");
      expect(await find({
        app: { image: "node:24", build: from("FROM node:24", "COPY --from=base:1 / /") },
        base: { image: "base:1", build: from("FROM scratch") },
        other: { image: "node:24", build: from("FROM scratch") },
      }, "app")).toEqual({ buildOnly: [], images: [], services: [] });
    });
  });

  it.each([
    [true, { image: "base:1", build: "." }],
    [true, { build: { tags: ["x", "docker.io/library/base:1"] } }],
    [true, { build: "." }, "docker.io/library/shipit-s1-svc:latest"],
    [false, { image: "base:1" }],
    [false, { image: "other:1", build: "." }],
    [false, null],
    [undefined, { image: "$NAME:1", build: "." }],
    [undefined, { image: "library/ba$X", build: { tags: ["other:1"] } }, "docker.io/library/base:latest"],
    [false, { image: "other/$NAME:1", build: "." }],
    [false, { image: "base:1.$X", build: "." }],
    [undefined, { image: "base:1", extends: "template" }],
    [undefined, { image: `\${A:-ba$B}se:$C`, build: "." }],
    [undefined, { image: "docker.io/base:$TAG", build: "." }],
    [false, { image: "$REGISTRY/backend:$TAG", build: "." }],
    [false, { image: "other:1", extends: "template" }],
    [undefined, { extends: "template" }],
  ])("tells from the project file whether a service builds an image: %s, %j", (expected, svc, image = "docker.io/library/base:1") => {
    expect(buildsOneOf("svc", svc, new Set([image]), "shipit-s1")).toBe(expected);
  });

  it("maps a cache source like any other image", async () => {
    store.set(own("cache:1"), "x");
    const services: Services = { app: { image: "app:1", build: { context: "/w", dockerfile_inline: "FROM scratch", cache_from: ["app:1", "type=registry,ref=cache:1", "type=local,src=x", "ghcr.io/a/b:c"] } } };
    expect(names(await isolate(services))).toEqual(["ghcr.io/a/b:c"]);
    expect(services.app.build.cache_from).toEqual([own("app:1"), `type=registry,ref=${own("cache:1")}`, "type=local,src=x", "ghcr.io/a/b:c"]);
  });

  it("covers plugin services, and downloads only for one that starts", async () => {
    const plugins = [
      { name: "a", definition: { image: "app:1" } as Record<string, unknown>, started: false },
      { name: "b", definition: { image: "b:1" } as Record<string, unknown>, started: true },
      { name: "c", definition: { image: "c:1" } as Record<string, unknown>, started: false },
    ];
    const uses = await isolate({ app: { image: "app:1", build: { context: "/w", dockerfile_inline: "FROM scratch" } } }, plugins);
    expect(plugins[0].definition).toEqual({ image: own("app:1"), pull_policy: "never" });
    expect(names(uses)).toEqual(["b:1"]);
  });

  it("writes a hexadecimal name in full, which Docker would also read as an id", async () => {
    const services: Services = { app: { image: "ab12" } };
    await isolate(services);
    expect(services.app.image).toBe("docker.io/library/ab12:latest");
  });

  it.each([
    ["an image id", { image: "a".repeat(64) }, /is not an image name/],
    ["an image id with its algorithm", { image: `sha256:${"a".repeat(64)}` }, /is not an image name/],
    ["another session's name", { image: "shipit-images.invalid/x/y/web:1" }, /uses internally/],
    ["a build that starts from one", { build: { context: "/w", dockerfile_inline: "FROM shipit-images.invalid/x/y/web:1" } }, /uses internally/],
    ["a build named by digest", { image: `web@sha256:${"a".repeat(64)}`, build: { context: "/w" } }, /names a digest/],
  ])("refuses %s", async (_what, svc, message) => {
    await expect(isolate({ app: svc })).rejects.toThrow(message);
  });
});
