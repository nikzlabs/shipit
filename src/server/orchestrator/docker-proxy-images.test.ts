import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { extract, pack } from "tar-stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDockerProxy } from "./docker-proxy.js";
import { parseImageRef } from "./image-refs.js";
import { addPulled, FakeImageStore, testSessionImages } from "./image-test-helpers.js";
import type { SessionImages } from "./session-images.js";

interface Seen { method: string; url: URL; body: Buffer; complete: boolean }

async function tar(entries: Record<string, string>): Promise<Buffer> {
  const archive = pack();
  for (const [name, content] of Object.entries(entries)) archive.entry({ name }, content);
  archive.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of archive as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function untar(data: Buffer): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  const archive = extract();
  archive.on("entry", (header, stream, next) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => { entries[header.name] = Buffer.concat(chunks).toString(); next(); });
  });
  await new Promise<void>((resolve, reject) => {
    archive.on("finish", resolve).on("error", reject);
    archive.end(data);
  });
  return entries;
}

describe("the image requests of a session with Docker access (docs/352-session-image-isolation)", () => {
  let store: FakeImageStore;
  let images: SessionImages;
  let daemon: http.Server;
  let proxy: http.Server;
  let seen: Seen[];
  let answer: (request: Seen) => { status?: number; body: string | Buffer };
  let sessionId: string;
  const own = (name: string, session = "a"): string => images.privateName(session, parseImageRef(name)!);

  beforeEach(async () => {
    store = new FakeImageStore();
    images = testSessionImages(store);
    seen = [];
    sessionId = "a";
    answer = ({ url }) => {
      if (url.pathname.endsWith("/images/json")) {
        return { body: JSON.stringify(store.list().map((image) => ({
          ...image, RepoDigests: [...image.RepoDigests, ...image.RepoTags.map((tag) => `${tag.slice(0, tag.lastIndexOf(":"))}@${image.Id}`)],
        }))) };
      }
      const inspected = /\/images\/(.+)\/json$/.exec(url.pathname);
      return { body: JSON.stringify(inspected ? store.find(inspected[1]) : { Id: "c1" }) };
    };
    const socketPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "proxy-images-")), "docker.sock");
    daemon = http.createServer((req, res) => {
      const request: Seen = { method: req.method!, url: new URL(req.url!, "http://docker"), body: Buffer.alloc(0), complete: false };
      seen.push(request);
      const chunks: Buffer[] = [];
      req.on("error", () => {});
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        request.body = Buffer.concat(chunks);
        request.complete = true;
        const { status = 200, body } = answer(request);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body);
      });
    });
    await new Promise<void>((resolve) => daemon.listen(socketPath, resolve));
    proxy = createDockerProxy({
      getSessionByContainerIp: () => ({ sessionId, hostWorkspaceDir: "/w", dockerAccess: true }), socketPath, images,
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => daemon.close(resolve));
  });

  async function ask(method: string, url: string, body?: Buffer | object): Promise<{ status: number; raw: Buffer; json: any }> {
    const data = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port: (proxy.address() as AddressInfo).port, method, path: `/v1.47${url}`,
        headers: data ? { "content-type": Buffer.isBuffer(body) ? "application/x-tar" : "application/json" } : {},
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          let json: unknown;
          try { json = JSON.parse(raw.toString()); } catch { json = undefined; }
          resolve({ status: res.statusCode!, raw, json });
        });
      });
      req.on("error", reject);
      req.end(data);
    });
  }

  describe("docker run", () => {
    it("runs the session's own image, or the public one, or says there is none", async () => {
      store.set(own("web:1"), "a's web");
      store.set(own("web:1", "b"), "b's web");
      store.set("old:1", "from before the update");
      await addPulled(store, images, "node:24");
      for (const [Image, sent] of [["web:1", own("web:1")], ["node:24", "docker.io/library/node:24"]]) {
        expect((await ask("POST", "/containers/create", { Image })).status).toBe(200);
        expect(JSON.parse(seen.at(-1)!.body.toString()).Image).toBe(sent);
      }
      seen = [];
      const foreign = FakeImageStore.id("b's web");
      for (const Image of ["old:1", foreign, foreign.slice(7, 19), own("web:1", "b")]) {
        const res = await ask("POST", "/containers/create", { Image });
        expect([res.status, res.json.message]).toEqual([404, `No such image: ${Image}`]);
      }
      expect(seen).toEqual([]);
    });

    it("answers a wait request at once, which docker run needs before it starts the container", async () => {
      daemon.removeAllListeners("request");
      daemon.on("request", (req, res) => {
        req.resume();
        if (req.url!.endsWith("/c1/json")) { res.end(JSON.stringify({ Config: { Labels: { "shipit-parent-session": "a" } } })); return; }
        res.writeHead(200);
        res.flushHeaders();
      });
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: (proxy.address() as AddressInfo).port, method: "POST", path: "/v1.47/containers/c1/wait?condition=next-exit" },
          (res) => { resolve(res.statusCode!); req.destroy(); },
        );
        req.on("error", reject);
        req.end();
      });
      expect(status).toBe(200);
    });

    it("refuses another spelling of the field, which Docker would read instead", async () => {
      const res = await ask("POST", "/containers/create", { Image: "web:1", image: FakeImageStore.id("b's web") });
      expect(res.status).toBe(403);
      expect(res.json.message).toContain("Ambiguous field casing");
      expect(seen).toEqual([]);
    });

    it("shows a container with the image name the session used", async () => {
      answer = () => ({ body: JSON.stringify([{ Id: "c1", Image: own("web:1"), Labels: { "shipit-parent-session": "a" } }]) });
      expect((await ask("GET", "/containers/json")).json[0].Image).toBe("web:1");
      answer = () => ({ body: JSON.stringify({ Id: "c1", Config: { Image: own("web:1"), Labels: { "shipit-parent-session": "a" } } }) });
      expect((await ask("GET", "/containers/c1/json")).json.Config.Image).toBe("web:1");
    });
  });

  describe("docker images", () => {
    beforeEach(async () => {
      store.set(own("web:1"), "a's web");
      store.set(own("node:24"), "a's node");
      store.set(images.untaggedName("a"), "a's unnamed");
      store.set(own("web:1", "b"), "b's web");
      store.set("old:1", "from before the update");
      await addPulled(store, images, "node:24");
      await addPulled(store, images, "ghcr.io/acme/tool:2");
    });

    it("lists the session's own images and the downloaded ones, by the names the session uses", async () => {
      const { json } = await ask("GET", "/images/json?all=1");
      const listed = Object.fromEntries((json as { Id: string; RepoTags: string[] }[]).map((image) => [image.Id, image.RepoTags]));
      expect(listed).toEqual({
        [FakeImageStore.id("a's web")]: ["web:1"],
        [FakeImageStore.id("a's node")]: ["node:24"],
        [FakeImageStore.id("a's unnamed")]: [],
        [FakeImageStore.id("registry ghcr.io/acme/tool:2")]: ["ghcr.io/acme/tool:2"],
      });
      expect(JSON.stringify(json)).not.toContain("shipit-images.invalid");
      expect(json.find((image: { RepoTags: string[] }) => image.RepoTags[0] === "web:1").RepoDigests[0]).toMatch(/^web@sha256:/);
    });

    it.each([
      [["web"], ["web:1"]], [["*:1"], ["web:1"]], [["ghcr.io/*/tool"], ["ghcr.io/acme/tool:2"]], [["none"], []],
    ])("filters by the session's names: %j", async (reference, expected) => {
      for (const value of [reference, Object.fromEntries(reference.map((name) => [name, true]))]) {
        const filters = encodeURIComponent(JSON.stringify({ reference: value, dangling: ["false"] }));
        const { json } = await ask("GET", `/images/json?filters=${filters}`);
        expect(json.flatMap((image: { RepoTags: string[] }) => image.RepoTags)).toEqual(expected);
        expect(JSON.parse(seen.at(-1)!.url.searchParams.get("filters")!)).toEqual({ dangling: ["false"] });
      }
    });

    it("refuses a filter that names an image", async () => {
      expect((await ask("GET", `/images/json?filters=${encodeURIComponent('{"since":["web:1"]}')}`)).status).toBe(403);
    });

    it("inspects and exports only an image the session may use", async () => {
      const { json } = await ask("GET", "/images/web:1/json");
      expect(json.RepoTags).toEqual(["web:1"]);
      seen = [];
      for (const name of [FakeImageStore.id("b's web"), "old:1", own("web:1", "b")]) {
        for (const url of [`/images/${name}/json`, `/images/${name}/history`, `/images/${name}/get`, `/images/get?names=web:1&names=${encodeURIComponent(name)}`]) {
          expect((await ask("GET", url)).status, url).toBe(404);
        }
      }
      expect(seen).toEqual([]);
    });

    it("drops a name of another session from an image both have", async () => {
      store.set(own("same:1"), "same");
      store.set(own("same:1", "b"), "same");
      expect((await ask("GET", "/images/same:1/json")).json.RepoTags).toEqual(["same:1"]);
    });

    it("names the layers of a history as the session does", async () => {
      answer = () => ({ body: JSON.stringify([{ Id: FakeImageStore.id("a's web"), Tags: [own("web:1"), own("web:1", "b")] }, { Id: "<missing>", Tags: null }]) });
      expect((await ask("GET", "/images/web:1/history")).json.map((layer: { Tags: unknown }) => layer.Tags)).toEqual([["web:1"], null]);
    });

    it("ends an export whose error answer Docker cuts off", async () => {
      daemon.removeAllListeners("request");
      daemon.on("request", (req, res) => {
        req.resume();
        res.writeHead(500, { "content-length": "100" });
        res.write("part");
        setTimeout(() => res.destroy(), 10);
      });
      await expect(ask("GET", "/images/get?names=web:1")).rejects.toThrow();
    });

    it("saves an archive that carries the session's names", async () => {
      const blob = "x".repeat(200_000);
      const archive = await tar({
        "blobs/sha256/abc": blob,
        "index.json": JSON.stringify({ manifests: [{ annotations: { "io.containerd.image.name": own("web:1") } }] }),
        "manifest.json": JSON.stringify([{ RepoTags: [own("web:1")] }]),
        repositories: JSON.stringify({ [own("web:1").slice(0, -2)]: { 1: "abc" } }),
      });
      answer = () => ({ body: archive });
      const entries = await untar((await ask("GET", "/images/get?names=web:1")).raw);
      expect(seen.at(-1)!.url.searchParams.getAll("names")).toEqual([own("web:1")]);
      expect(entries["blobs/sha256/abc"]).toBe(blob);
      expect(JSON.parse(entries["manifest.json"])).toEqual([{ RepoTags: ["web:1"] }]);
      expect(JSON.parse(entries.repositories)).toEqual({ web: { 1: "abc" } });
      expect(entries["index.json"]).toContain('"web:1"');
    });
  });

  describe("docker pull and docker import", () => {
    const pulled = (lines: object[]) => {
      answer = () => {
        store.set("node:24", "registry");
        return { body: lines.map((line) => `${JSON.stringify(line)}\r\n`).join("") };
      };
    };

    it("trusts what the registry gave, and lets the name stand for it", async () => {
      store.set("node:24", "from before the update");
      store.set(own("node:24"), "a's node");
      pulled([{ status: "Pulling from library/node" }, { status: "Status: Downloaded newer image for node:24" }]);
      const res = await ask("POST", "/images/create?fromImage=node&tag=24");
      expect(res.raw.toString()).toContain("Status: Downloaded newer image for node:24");
      expect(await images.resolve("a", "node:24")).toBe("docker.io/library/node:24");
      expect(await images.resolve("b", "node:24")).toBe("docker.io/library/node:24");
    });

    it("does not trust the name after a pull that failed", async () => {
      pulled([{ status: "Pulling" }, { errorDetail: { message: "no" }, error: "no" }]);
      await ask("POST", "/images/create?fromImage=node&tag=24");
      expect(await images.resolve("a", "node:24")).toBeUndefined();
    });

    it("reports a pull that it could not take into use", async () => {
      store.set(own("node:24"), "a's node");
      store.inUse.add(own("node:24"));
      pulled([{ status: "Status: Downloaded newer image for node:24" }]);
      const lines = (await ask("POST", "/images/create?fromImage=node&tag=24")).raw.toString().trim().split("\r\n");
      expect(JSON.parse(lines.at(-1)!).error).toContain("still in the way");
    });

    it("knows an image pulled by digest by its id afterwards, and lists it", async () => {
      const digest = `sha256:${"d".repeat(64)}`;
      const id = FakeImageStore.id("by digest");
      const plainAnswer = answer;
      answer = () => { store.set(`node@${digest}`, "by digest"); return { body: '{"status":"Status: Downloaded newer image"}\r\n' }; };
      await ask("POST", `/images/create?fromImage=node&tag=${digest}`);
      answer = plainAnswer;
      expect((await ask("GET", `/images/${id}/json`)).json.RepoDigests).toEqual([`node@${digest}`]);
      expect((await ask("GET", "/images/json")).json[0]).toMatchObject({ Id: id, RepoTags: [] });
      for (const [name, count] of [["node", 1], ["other", 0]] as const) {
        const { json } = await ask("GET", `/images/json?filters=${encodeURIComponent(JSON.stringify({ reference: [name] }))}`);
        expect(json).toHaveLength(count);
      }
    });

    it("refuses to download every tag", async () => {
      expect((await ask("POST", "/images/create?fromImage=node")).status).toBe(403);
      expect(seen).toEqual([]);
    });

    it("stores an import under the session's name", async () => {
      await ask("POST", "/images/create?fromSrc=-&repo=node:24", Buffer.from("tar"));
      const sent = seen.at(-1)!;
      expect(`${sent.url.searchParams.get("repo")}:${sent.url.searchParams.get("tag")}`).toBe(own("node:24"));
      expect(sent.body.toString()).toBe("tar");
      await ask("POST", "/images/create?fromSrc=-", Buffer.from("tar"));
      expect(images.sessionNameOf("a", `${seen.at(-1)!.url.searchParams.get("repo")}:latest`)).toBeNull();
    });

    it("refuses the internal names", async () => {
      for (const url of [`fromImage=${own("web:1", "b")}`, `fromSrc=-&repo=${own("web", "b").replace(":latest", "")}`]) {
        expect((await ask("POST", `/images/create?${url}`)).status).toBe(403);
      }
      expect(seen).toEqual([]);
    });
  });

  describe("docker build", () => {
    it("stores the image under the session's name, and takes base images from their registry", async () => {
      const context = await tar({ Dockerfile: "FROM node:24\n", "app.js": "x".repeat(300_000) });
      answer = () => ({ body: `{"stream":"Successfully tagged ${own("web:1")}\\n"}\r\n` });
      const res = await ask("POST", "/build?t=web:1&t=node:24&version=1&pull=0", context);
      expect(res.json).toEqual({ stream: "Successfully tagged web:1\n" });
      const { url, body } = seen.at(-1)!;
      expect(url.searchParams.getAll("t")).toEqual([own("web:1"), own("node:24")]);
      expect(url.searchParams.getAll("pull")).toEqual(["1"]);
      expect(body.equals(context)).toBe(true);
    });

    it("keeps an image without a name usable by its id", async () => {
      await ask("POST", "/build", await tar({ Dockerfile: "FROM scratch" }));
      expect(images.sessionNameOf("a", seen.at(-1)!.url.searchParams.get("t")!)).toBeNull();
    });

    it.each([["plain", (data: Buffer) => data], ["gzip", gzipSync]])(
      "refuses, before Docker has the whole upload, to build on an image the session built (%s)",
      async (_kind, encode) => {
        store.set(own("base:latest"), "a's base");
        const context = encode(await tar({ "big.bin": "y".repeat(500_000), "docker/Dev.Dockerfile": "ARG B=base\nFROM $B\n", "z.bin": "z".repeat(500_000) }));
        const res = await ask("POST", "/build?t=web:1&dockerfile=./docker/Dev.Dockerfile", context);
        expect(res.status).toBe(403);
        expect(res.json.message).toContain('this session built "base:latest" itself');
        expect(res.json.message).toContain("two stages");
        expect(seen.every((request) => !request.complete)).toBe(true);
        // A build argument can name another image, and a rebuild under the base's own name is no such build.
        const args = encodeURIComponent('{"B":"alpine"}');
        expect((await ask("POST", `/build?dockerfile=docker/Dev.Dockerfile&buildargs=${args}`, context)).status).toBe(200);
        expect((await ask("POST", "/build?t=base&dockerfile=docker/Dev.Dockerfile", context)).status).toBe(200);
        sessionId = "b";
        expect((await ask("POST", "/build?dockerfile=docker/Dev.Dockerfile", context)).status).toBe(200);
      },
    );

    it("fails the build when the check itself fails, with all of the upload read", async () => {
      images.hasPrivate = async () => { await new Promise((resolve) => setTimeout(resolve, 20)); throw new Error("no daemon"); };
      const noise = crypto.randomBytes(900_000).toString("base64");
      const context = await tar({ Dockerfile: "FROM base", "big.bin": noise });
      for (const upload of [context, gzipSync(context)]) {
        const res = await ask("POST", "/build?t=web", upload);
        expect([res.status, res.json.message]).toEqual([500, "ShipIt could not check the build: no daemon"]);
      }
      expect(seen.every((request) => !request.complete)).toBe(true);
    });

    it("recognizes a compressed upload whose first bytes come one by one", async () => {
      store.set(own("base:latest"), "a's base");
      const context = gzipSync(await tar({ Dockerfile: "FROM base" }));
      const res = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: (proxy.address() as AddressInfo).port, method: "POST", path: "/build?t=web" },
          (answered) => { answered.resume(); resolve(answered.statusCode!); },
        );
        req.on("error", reject);
        void (async () => {
          for (const part of [context.subarray(0, 1), context.subarray(1, 3), context.subarray(3)]) {
            req.write(part);
            await new Promise((next) => setTimeout(next, 10));
          }
          req.end();
        })();
      });
      expect(res).toBe(403);
    });

    it("lets an answer stand that Docker gave before the check was done", async () => {
      store.set(own("base:latest"), "a's base");
      const check = images.hasPrivate.bind(images);
      images.hasPrivate = async (...args) => { await new Promise((resolve) => setTimeout(resolve, 80)); return check(...args); };
      daemon.removeAllListeners("request");
      daemon.on("request", (req, res) => {
        req.resume();
        res.writeHead(400);
        res.write("first\n");
        setTimeout(() => res.end("second\n"), 150);
      });
      const context = await tar({ "big.bin": "x".repeat(400_000), Dockerfile: "FROM base" });
      const res = await ask("POST", "/build?t=web", context);
      expect([res.status, res.raw.toString()]).toEqual([400, "first\nsecond\n"]);
      images.hasPrivate = async () => { await new Promise((resolve) => setTimeout(resolve, 80)); throw new Error("no daemon"); };
      const failed = await ask("POST", "/build?t=web", context);
      expect([failed.status, failed.raw.toString()]).toEqual([400, "first\nsecond\n"]);
    });

    it("finds a Dockerfile in lower case, and refuses an archive it cannot look into", async () => {
      store.set(own("base:latest"), "a's base");
      expect((await ask("POST", "/build?t=web&dockerfile=Dockerfile", await tar({ dockerfile: "FROM base" }))).status).toBe(403);
      expect((await ask("POST", "/build?t=web", await tar({ dockerfile: "FROM base", Dockerfile: "FROM scratch" }))).status).toBe(200);
      const res = await ask("POST", "/build?t=web", Buffer.concat([Buffer.from("BZh9"), crypto.randomBytes(300_000)]));
      expect([res.status, res.json.message]).toEqual([500, expect.stringContaining("bzip2 or xz")]);
    });

    it("passes on a context it cannot read", async () => {
      for (const context of [Buffer.from("not a tar at all, but long enough to be looked at".repeat(40)), Buffer.from("ab"), Buffer.alloc(0)]) {
        expect((await ask("POST", "/build?t=web", context)).status).toBe(200);
        expect(seen.at(-1)!.body.equals(context)).toBe(true);
      }
    });

    it("gives the cache only images the session may use", async () => {
      store.set(own("web:1"), "a's web");
      store.set(own("web:1", "b"), "b's web");
      const from = encodeURIComponent(JSON.stringify(["web:1", FakeImageStore.id("b's web"), "absent"]));
      await ask("POST", `/build?cachefrom=${from}`, await tar({ Dockerfile: "FROM scratch" }));
      expect(JSON.parse(seen.at(-1)!.url.searchParams.get("cachefrom")!)).toEqual([own("web:1")]);
    });

    it("refuses BuildKit and unusable names", async () => {
      for (const query of ["version=2", "t=Web", `t=${own("web", "b")}`]) {
        expect((await ask("POST", `/build?${query}`)).status, query).toBe(403);
      }
      expect(seen).toEqual([]);
    });
  });
});
