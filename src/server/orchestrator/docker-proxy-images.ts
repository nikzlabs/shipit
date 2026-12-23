/**
 * The image requests of a session with Docker access (docs/352-session-image-isolation). What the
 * session builds or imports gets a private name, and it sees only its own images and the public
 * ones that came from a registry.
 */
import http from "node:http";
import { Transform, type Writable } from "node:stream";
import { createGunzip, createZstdDecompress } from "node:zlib";
import { extract as tarExtract, pack as tarPack } from "tar-stream";
import { forbidden, forwardToDocker, pipeToDocker, respond, type RequestContext } from "./docker-proxy-helpers.js";
import { sanitizeBuildRequest, sanitizeImageCreate } from "./docker-proxy-sanitize.js";
import { dockerfileImages } from "./dockerfile-images.js";
import { canonicalName, familiarName, parseImageRef, type ImageRef } from "./image-refs.js";

const MAX_NAMED_FILE_BYTES = 4 * 1024 * 1024;

function noSuchImage(res: http.ServerResponse, name: string): void {
  // The Docker CLI and Compose pull an image after a 404 with these words.
  respond(res, 404, { message: `No such image: ${name}` });
}

function splitUrl(raw: string): { version: string; path: string; query: URLSearchParams } {
  const at = raw.indexOf("?");
  const pathname = decodeURIComponent(at === -1 ? raw : raw.slice(0, at));
  const version = /^\/v[\d.]+(?=\/)/.exec(pathname)?.[0] ?? "";
  return { version, path: pathname.slice(version.length), query: new URLSearchParams(at === -1 ? "" : raw.slice(at)) };
}

export async function handleImageRead(ctx: RequestContext): Promise<void> {
  const { version, path, query } = splitUrl(ctx.req.url ?? "");
  if (path === "/images/search") { await pipeToDocker(ctx.socketPath, ctx.req, ctx.res); return; }
  if (path === "/images/json") { await listImages(ctx, version, query); return; }
  if (path === "/images/get") { await exportImages(ctx, version, query.getAll("names"), query); return; }
  const [, name, action] = /^\/images\/(.+)\/(json|history|get)$/.exec(path) ?? [];
  if (action === "get") { await exportImages(ctx, version, [name], query); return; }
  if (action === "json" || action === "history") { await readImage(ctx, version, name, action, query); return; }
  forbidden(ctx.res, `Endpoint not allowed: GET ${path}`);
}

interface ImageNames {
  RepoTags?: string[] | null;
  RepoDigests?: string[] | null;
}

function visibleTags(ctx: RequestContext, id: string, tags: readonly string[] | null | undefined): { own: string[]; public: string[] } {
  const { images, session: { sessionId } } = ctx;
  const names = { own: [] as string[], public: [] as string[] };
  for (const tag of tags ?? []) {
    const own = images.sessionNameOf(sessionId, tag);
    if (own) names.own.push(own);
    else if (own === undefined && images.mayUse(sessionId, { id, tags: [tag] })) names.public.push(tag);
  }
  return names;
}

function repositoryOf(name: string): string {
  const ref = parseImageRef(name);
  return ref ? `${ref.domain}/${ref.path}` : name;
}

function visibleDigests(ctx: RequestContext, id: string, digests: readonly string[] | null | undefined, names: readonly string[]): string[] {
  const { images, session: { sessionId } } = ctx;
  const repositories = new Set(names.map(repositoryOf));
  return (digests ?? []).flatMap((digest) => {
    const own = images.sessionNameOf(sessionId, digest);
    if (own !== undefined) return own ? [own] : [];
    return repositories.has(repositoryOf(digest)) || images.mayUse(sessionId, { id, tags: [], digests: [digest] }) ? [digest] : [];
  });
}

async function listImages(ctx: RequestContext, version: string, query: URLSearchParams): Promise<void> {
  const { images, session: { sessionId } } = ctx;
  let filters: Record<string, unknown>;
  try {
    filters = JSON.parse(query.get("filters") || "{}") as Record<string, unknown>;
  } catch {
    respond(ctx.res, 400, { message: "Bad request: invalid filters" }); return;
  }
  // They name an image, and the answer would tell whether another session has it.
  const naming = ["before", "since"].find((key) => filters[key] !== undefined);
  if (naming) { forbidden(ctx.res, `The image filter "${naming}" is not supported`); return; }
  const { reference, ...rest } = filters;
  const patterns = [...filterValues(reference), ...query.getAll("filter")].map(referencePattern);
  const forward = new URLSearchParams();
  if (query.has("all")) forward.set("all", query.get("all") ?? "");
  if (Object.keys(rest).length > 0) forward.set("filters", JSON.stringify(rest));

  const result = await forwardToDocker(ctx.socketPath, "GET", `${version}/images/json?${forward.toString()}`, {});
  if (result.statusCode !== 200) { ctx.res.writeHead(result.statusCode, result.headers); ctx.res.end(result.body); return; }
  const usable = (JSON.parse(result.body.toString()) as (ImageNames & { Id: string })[])
    .filter((image) => images.mayUse(sessionId, { id: image.Id, tags: image.RepoTags ?? [], digests: image.RepoDigests ?? [] }))
    .map((image) => ({ image, tags: visibleTags(ctx, image.Id, image.RepoTags) }));
  // The session's own image stands in front of the public one of the same name.
  const own = new Set(usable.flatMap(({ tags }) => tags.own));
  const listed = usable.flatMap(({ image, tags }) => {
    const names = [...tags.own, ...tags.public.filter((name) => !own.has(name))];
    if (names.length === 0 && tags.public.length > 0) return [];
    const isAsked = (name: string): boolean => patterns.length === 0 || patterns.some((matches) => matches(name));
    const matching = names.filter(isAsked);
    const digests = visibleDigests(ctx, image.Id, image.RepoDigests, names)
      .filter((digest) => isAsked(digest) || isAsked(digest.slice(0, digest.indexOf("@"))) || matching.some((name) => repositoryOf(name) === repositoryOf(digest)));
    if (patterns.length > 0 && matching.length === 0 && digests.length === 0) return [];
    return [{ ...image, RepoTags: matching, RepoDigests: digests }];
  });
  respond(ctx.res, 200, listed);
}

/** Docker takes a filter as `["a"]`, and in older versions as `{"a": true}`. */
function filterValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  return value && typeof value === "object" ? Object.keys(value) : [];
}

function referencePattern(pattern: string): (name: string) => boolean {
  const escaped = pattern.replace(/[.+^$(){}|\\[\]]/g, "\\$&").replaceAll("*", "[^/]*").replaceAll("?", "[^/]");
  const glob = new RegExp(`^${escaped}$`);
  return (name) => glob.test(name) || glob.test(name.slice(0, name.lastIndexOf(":")));
}

async function readImage(
  ctx: RequestContext, version: string, name: string, action: "json" | "history", query: URLSearchParams,
): Promise<void> {
  const { images, session: { sessionId } } = ctx;
  const ref = await images.resolve(sessionId, name);
  if (ref === undefined) { noSuchImage(ctx.res, name); return; }
  // Not `manifests`, whose answer names the containers of every session.
  const platform = query.get("platform");
  const suffix = platform ? `?${new URLSearchParams({ platform }).toString()}` : "";
  const result = await forwardToDocker(ctx.socketPath, "GET", `${version}/images/${ref}/${action}${suffix}`, {});
  if (result.statusCode !== 200) {
    ctx.res.writeHead(result.statusCode, { "content-type": "application/json" });
    ctx.res.end(images.withSessionNames(sessionId, result.body.toString()));
    return;
  }
  if (action === "history") {
    const layers = JSON.parse(result.body.toString()) as { Id: string; Tags?: string[] | null }[];
    respond(ctx.res, 200, layers.map((layer) => {
      const tags = visibleTags(ctx, layer.Id, layer.Tags);
      const names = [...tags.own, ...tags.public];
      return { ...layer, Tags: names.length > 0 ? names : null };
    }));
    return;
  }
  const image = JSON.parse(result.body.toString()) as ImageNames & { Id: string };
  const tags = visibleTags(ctx, image.Id, image.RepoTags);
  const names = [...tags.own, ...tags.public];
  respond(ctx.res, 200, { ...image, RepoTags: names, RepoDigests: visibleDigests(ctx, image.Id, image.RepoDigests, names) });
}

/** `docker save`. The files that name the images get the names the session uses. */
async function exportImages(ctx: RequestContext, version: string, names: readonly string[], query: URLSearchParams): Promise<void> {
  const { images, session: { sessionId } } = ctx;
  const forward = new URLSearchParams();
  for (const name of names) {
    const ref = await images.resolve(sessionId, name);
    if (ref === undefined) { noSuchImage(ctx.res, name); return; }
    forward.append("names", ref);
  }
  for (const platform of query.getAll("platform")) forward.append("platform", platform);
  // The client can have left during the lookups.
  if (ctx.res.destroyed) return;

  const pack = tarPack();
  const unpack = tarExtract();
  unpack.on("entry", (header, stream, next) => {
    if (!["manifest.json", "repositories", "index.json"].includes(header.name) || (header.size ?? 0) > MAX_NAMED_FILE_BYTES) {
      stream.pipe(pack.entry(header, next));
      return;
    }
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => {
      const text = Buffer.from(images.withSessionNames(sessionId, Buffer.concat(chunks).toString("utf-8")));
      pack.entry({ ...header, size: text.length }, text, next);
    });
  });
  unpack.on("finish", () => pack.finalize());

  await new Promise<void>((resolve) => {
    const dockerReq = http.request(
      { socketPath: ctx.socketPath, method: "GET", path: `${version}/images/get?${forward.toString()}` },
      (dockerRes) => {
        dockerRes.on("error", () => ctx.res.destroy());
        if (dockerRes.statusCode !== 200) {
          ctx.res.writeHead(dockerRes.statusCode ?? 500, dockerRes.headers);
          dockerRes.pipe(ctx.res);
          return;
        }
        ctx.res.writeHead(200, { "content-type": "application/x-tar" });
        for (const stream of [unpack, pack]) stream.on("error", () => ctx.res.destroy());
        pack.pipe(ctx.res);
        dockerRes.pipe(unpack);
      },
    );
    dockerReq.on("error", (err) => {
      if (ctx.res.headersSent) ctx.res.destroy();
      else respond(ctx.res, 502, { message: `Docker daemon error: ${err.message}` });
    });
    ctx.res.on("close", () => { dockerReq.destroy(); resolve(); });
    dockerReq.end();
  });
}

/** `docker run` and `docker create`: the image to give Docker, or undefined after the answer was sent. */
export async function containerImage(ctx: RequestContext, image: unknown): Promise<string | undefined> {
  const name = typeof image === "string" ? image : "";
  const ref = await ctx.images.resolve(ctx.session.sessionId, name);
  if (ref === undefined) noSuchImage(ctx.res, name);
  return ref;
}

/** `docker pull` and `docker import`. */
export async function handleImageCreate(ctx: RequestContext): Promise<void> {
  const { images, session: { sessionId } } = ctx;
  const checked = sanitizeImageCreate(ctx.req.url ?? "", ctx.req.headers["content-type"]);
  if (checked.error) { forbidden(ctx.res, checked.error); return; }
  const { version, query } = splitUrl(checked.url);
  const tag = query.get("tag") ?? "";
  const fromImage = (query.get("fromImage") ?? "").replace(/:$/, "");

  if (fromImage) {
    const ref = withTag(fromImage, tag);
    if (!ref || images.isPrivateRef(ref)) { forbidden(ctx.res, unusableName(fromImage)); return; }
    // Docker downloads every tag then, and which ones, only it knows.
    if (tag === "" && !/[:@]/.test(fromImage.slice(fromImage.lastIndexOf("/") + 1))) {
      forbidden(ctx.res, "Downloading every tag of an image is not supported. Name one tag"); return;
    }
    query.set("fromImage", `${ref.domain}/${ref.path}`);
    query.set("tag", ref.digest ?? ref.tag ?? "latest");
    await pipeToDocker(ctx.socketPath, ctx.req, ctx.res, `${version}/images/create?${query.toString()}`, progressStream(ctx, async () => {
      await images.recordPulled(ref);
      // As in Docker, the name now stands for the image that was pulled.
      await images.removePrivate(sessionId, ref);
    }));
    return;
  }

  const repo = query.get("repo") ?? "";
  const ref = repo ? withTag(repo, tag) : undefined;
  if (repo && (!ref || ref.digest !== undefined || images.isPrivateRef(ref))) { forbidden(ctx.res, unusableName(repo)); return; }
  const stored = ref ? images.privateName(sessionId, ref) : images.untaggedName(sessionId);
  const colon = stored.lastIndexOf(":");
  query.set("repo", stored.slice(0, colon));
  query.set("tag", stored.slice(colon + 1));
  await pipeToDocker(ctx.socketPath, ctx.req, ctx.res, `${version}/images/create?${query.toString()}`, progressStream(ctx));
}

/** The `tag` parameter decides over a tag or a digest in the name, and can be a digest itself. */
function withTag(name: string, tag: string): ImageRef | undefined {
  const ref = parseImageRef(name);
  if (!ref || !tag) return ref;
  return parseImageRef(`${ref.domain}/${ref.path}${tag.includes(":") ? "@" : ":"}${tag}`);
}

function unusableName(name: string): string {
  return `"${name}" is not an image name this session can use`;
}

/** Docker's progress lines, with the session's names; `onSuccess` settles before the client sees the end. */
function progressStream(ctx: RequestContext, onSuccess?: () => Promise<void>): Transform {
  const { images, session: { sessionId } } = ctx;
  let pending = "";
  let failed = false;
  // latin1 keeps every byte of a character that two chunks share; the names are ASCII.
  const rewrite = (line: string): string => {
    if (/"error(?:Detail)?"\s*:/.test(line)) failed = true;
    return images.withSessionNames(sessionId, line);
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const lines = (pending + chunk.toString("latin1")).split("\n");
      pending = lines.pop() ?? "";
      done(null, Buffer.from(lines.map((line) => `${rewrite(line)}\n`).join(""), "latin1"));
    },
    flush(done) {
      const rest = pending ? rewrite(pending) : "";
      void (async () => {
        let problem = "";
        try {
          if (!failed && ctx.res.statusCode === 200) await onSuccess?.();
        } catch (err) {
          const message = `ShipIt could not take the downloaded image into use: ${(err as Error).message}`;
          problem = `${JSON.stringify({ errorDetail: { message }, error: message })}\r\n`;
        }
        done(null, Buffer.from(rest + problem, "latin1"));
      })();
    },
  });
}

/** `docker build`, by Docker's classic builder; the proxy has no route for BuildKit's own endpoints. */
export async function handleBuild(ctx: RequestContext): Promise<void> {
  const { images, session, session: { sessionId } } = ctx;
  const checked = await sanitizeBuildRequest(ctx.req.url ?? "", ctx.req.headers["content-type"], session, ctx.socketPath);
  if (checked.error) { forbidden(ctx.res, checked.error); return; }
  const { version, query } = splitUrl(checked.url);
  if (query.getAll("version").some((value) => value !== "" && value !== "1")) {
    forbidden(ctx.res, "BuildKit builds are not available here. Build with DOCKER_BUILDKIT=0"); return;
  }

  const own = new Set<string>();
  const stored: string[] = [];
  for (const name of query.getAll("t").filter(Boolean)) {
    const ref = parseImageRef(name);
    if (!ref || ref.digest !== undefined || images.isPrivateRef(ref)) { forbidden(ctx.res, unusableName(name)); return; }
    own.add(canonicalName(ref));
    stored.push(images.privateName(sessionId, ref));
  }
  query.delete("t");
  for (const name of stored.length > 0 ? stored : [images.untaggedName(sessionId)]) query.append("t", name);
  // The builder would otherwise take a base image from the store all sessions share, by name or by id.
  query.set("pull", "1");
  const cacheFrom = query.get("cachefrom");
  query.delete("cachefrom");
  if (cacheFrom) query.set("cachefrom", JSON.stringify(await cacheSources(ctx, cacheFrom)));

  const refuse = async (dockerfile: string): Promise<string | undefined> => {
    let args: Record<string, string> = {};
    try { args = JSON.parse(query.get("buildargs") || "{}") as Record<string, string>; } catch { /* Docker reports it. */ }
    for (const ref of dockerfileImages(dockerfile, args ?? {}).bases.map((base) => base.ref)) {
      if (own.has(canonicalName(ref)) || !await images.hasPrivate(sessionId, ref)) continue;
      return `this session built "${familiarName(ref)}" itself, and a \`docker build\` here can start only from an image in a registry. `
        + "Put both builds in one Dockerfile with two stages: name the first one with `AS`, and start the second one `FROM` it";
    }
    return undefined;
  };
  await forwardBuild(ctx, `${version}/build?${query.toString()}`, query, refuse);
}

async function cacheSources(ctx: RequestContext, raw: string): Promise<string[]> {
  let names: unknown;
  try { names = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(names)) return [];
  const refs = await Promise.all(names.map((name) => ctx.images.resolve(ctx.session.sessionId, String(name))));
  return refs.filter((ref): ref is string => ref !== undefined);
}

/**
 * Sends the upload on while reading the Dockerfile in it. Docker starts a build only when it has the
 * whole upload, and the end waits for `refuse`. A Dockerfile that cannot be read is not refused: this gives
 * a clear message, and `pull` is what keeps the store's images out.
 */
async function forwardBuild(
  ctx: RequestContext,
  url: string,
  query: URLSearchParams,
  refuse: (dockerfile: string) => Promise<string | undefined>,
): Promise<void> {
  const { req, res, socketPath } = ctx;
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  delete headers.host;
  delete headers.connection;
  const upload = { refusal: undefined as string | undefined, ended: false };
  const dockerReq = http.request({ socketPath, path: url, method: "POST", headers });
  const answered = new Promise<void>((resolve) => {
    dockerReq.on("response", (dockerRes) => {
      // Docker can answer before it has the whole upload; that answer stands.
      upload.ended = true;
      const responseHeaders = { ...dockerRes.headers };
      delete responseHeaders["content-length"];
      res.writeHead(dockerRes.statusCode ?? 500, responseHeaders);
      dockerRes.on("error", () => res.destroy());
      dockerRes.pipe(progressStream(ctx)).pipe(res);
    });
    dockerReq.on("error", (err) => {
      upload.ended = true;
      if (upload.refusal === undefined && !res.headersSent) respond(res, 502, { message: `Docker daemon error: ${err.message}` });
      resolve();
    });
    res.on("close", () => { dockerReq.destroy(); resolve(); });
  });

  const scan = query.get("remote") ? undefined : new BuildContextScan(query.get("dockerfile"), async (text) => {
    const refusal = await refuse(text);
    if (refusal === undefined || upload.ended) return;
    upload.refusal = refusal;
    upload.ended = true;
    dockerReq.destroy();
  });
  // With a declared length Docker has the whole upload at its last byte, so the last chunk waits too.
  let held: Buffer | undefined;
  try {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      // After a refusal the rest is still read, so that the client gets to the answer.
      if (held && !upload.ended) await written(dockerReq, held);
      held = chunk;
      await scan?.write(chunk);
    }
    await scan?.end();
  } catch (err) {
    // An answer that Docker began to give stands.
    if (res.headersSent) { await answered; return; }
    dockerReq.destroy();
    if (!res.destroyed) respond(res, 500, { message: `ShipIt could not check the build: ${(err as Error).message}` });
    return;
  }
  if (upload.refusal !== undefined) { forbidden(res, upload.refusal); return; }
  if (!upload.ended) dockerReq.end(held);
  await answered;
}

/** Waits for a full stream to drain; an error or a close ends the wait too, and its owner handles it. */
async function written(stream: Writable, chunk: Buffer): Promise<void> {
  if (stream.destroyed || stream.write(chunk)) return;
  await new Promise<void>((resolve) => {
    const events = ["drain", "close", "error"];
    const done = (): void => {
      for (const event of events) stream.off(event, done);
      resolve();
    };
    for (const event of events) stream.once(event, done);
  });
}

/** Finds the Dockerfile in an uploaded build context; gives up on an archive it cannot read. */
class BuildContextScan {
  private input: Writable | undefined;
  private start: Buffer | undefined = Buffer.alloc(0);
  private readonly unpack = tarExtract();
  private readonly finished: Promise<void>;
  private stop!: () => void;
  private stopped = false;
  private failure: Error | undefined;
  /** `dockerfile`, which Docker reads when there is no `Dockerfile`; undefined once there is one. */
  private fallback: { text?: string } | undefined;

  constructor(dockerfile: string | null, private readonly onDockerfile: (text: string) => Promise<void>) {
    const wanted = entryPath(dockerfile || "Dockerfile");
    if (wanted === "Dockerfile") this.fallback = {};
    this.finished = new Promise((resolve) => { this.stop = () => { this.stopped = true; resolve(); }; });
    this.unpack.on("entry", (header, stream, next) => {
      const name = entryPath(header.name);
      const found = name === wanted;
      const read = (found || (this.fallback !== undefined && name === "dockerfile")) && (header.size ?? 0) <= MAX_NAMED_FILE_BYTES;
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => { if (read) chunks.push(chunk); });
      stream.on("end", () => {
        void (async () => {
          try {
            const text = Buffer.concat(chunks).toString("utf-8");
            if (found) {
              this.fallback = undefined;
              if (read) await onDockerfile(text);
            } else if (read) {
              this.fallback = { text };
            }
            next();
          } catch (err) {
            this.failure = err instanceof Error ? err : new Error(String(err));
            this.giveUp();
          }
        })();
      });
    });
    this.unpack.on("finish", () => this.stop());
    this.unpack.on("error", () => this.giveUp());
  }

  async write(chunk: Buffer): Promise<void> {
    if (this.stopped) return;
    let data = chunk;
    if (this.start) {
      this.start = Buffer.concat([this.start, chunk]);
      // Enough to tell a compressed archive.
      if (this.start.length < 4) return;
      data = this.start;
      this.start = undefined;
      this.input = this.open(data);
    }
    if (this.input && !this.stopped) await Promise.race([written(this.input, data), this.finished]);
  }

  /** Rejects when the check itself failed. */
  async end(): Promise<void> {
    if (this.input && !this.stopped) {
      this.input.end();
      await this.finished;
    }
    if (this.failure) throw this.failure;
    if (this.fallback?.text !== undefined) await this.onDockerfile(this.fallback.text);
  }

  private open(first: Buffer): Writable | undefined {
    const magic = first.subarray(0, 4).toString("hex");
    if (magic.startsWith("425a68") || magic === "fd377a58") {
      this.failure = new Error("the build context is compressed with bzip2 or xz, which it cannot read. Send it plain or with gzip");
      this.stop();
      return undefined;
    }
    const unzip = magic.startsWith("1f8b") ? createGunzip() : magic === "28b52ffd" ? createZstdDecompress() : undefined;
    if (!unzip) return this.unpack;
    unzip.on("error", () => this.giveUp());
    unzip.pipe(this.unpack);
    return unzip;
  }

  private giveUp(): void {
    if (this.stopped) return;
    this.stop();
    this.input?.destroy();
    this.unpack.destroy();
  }
}

function entryPath(name: string): string {
  return name.split("/").filter((part) => part && part !== ".").join("/");
}
