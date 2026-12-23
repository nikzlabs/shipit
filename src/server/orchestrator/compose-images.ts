import path from "node:path";
import { ComposeValidationError, isMapping } from "./compose-generator.js";
import { dockerfileImages, type DockerfileImages } from "./dockerfile-images.js";
import { buildContextName, canonicalName, familiarName, parseImageRef, type ImageRef } from "./image-refs.js";
import type { SessionImages } from "./session-images.js";

type Mapping = Record<string, unknown>;

/** A public image to have from its registry before the start. */
export interface PublicImageUse {
  ref: ImageRef;
  platform?: string;
  /** False where the builder, or Compose, downloads an absent one itself. */
  whenAbsent: boolean;
  /** Even when ShipIt has it, for `pull_policy: always`. */
  always?: boolean;
}

export interface SessionImageContext {
  sessionId: string;
  /** Compose names a build without `image:` `<project>-<service>`. */
  project: string;
  images: Pick<SessionImages, "token" | "privateName" | "hasPrivate" | "isPrivateRef">;
  /** Rejects for a file it cannot read. */
  readFile: (file: string) => Promise<Buffer>;
}

export interface MissingBuilders {
  /** Services of the model that only build what the start takes from them, in no order. */
  buildOnly: Set<string>;
  /** Images by canonical name, and services, that the start takes and the model does not build. */
  images: Set<string>;
  services: Set<string>;
}

/**
 * Which services besides `started` the start needs for the image they build: one that a started
 * service runs or builds on, and that this session does not have yet
 * (docs/352-session-image-isolation, "Compose").
 */
export async function findBuilders(
  services: Readonly<Record<string, Mapping>>,
  started: ReadonlySet<string>,
  ctx: SessionImageContext,
): Promise<MissingBuilders> {
  const found: MissingBuilders = { buildOnly: new Set(), images: new Set(), services: new Set() };
  const built = new Set<string>();
  const queue: string[] = [];
  const add = (name: string): void => {
    queue.push(name);
    if (!started.has(name)) found.buildOnly.add(name);
    for (const image of builtNames(name, services[name], ctx.project)) built.add(image);
  };
  const missing = (name: string): boolean => !started.has(name) && !found.buildOnly.has(name);
  for (const name of Object.keys(services)) if (started.has(name)) add(name);
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    const { refs, contexts } = await takenFrom(services[name], ctx.readFile);
    for (const service of contexts.filter(missing)) {
      if (services[service]) add(service);
      else found.services.add(service);
    }
    for (const ref of refs) {
      const image = canonicalName(ref);
      if (built.has(image) || ref.digest !== undefined || ctx.images.isPrivateRef(ref)
        || await ctx.images.hasPrivate(ctx.sessionId, ref)) continue;
      const builder = Object.keys(services).find((other) =>
        missing(other) && builtNames(other, services[other], ctx.project).includes(image));
      if (builder !== undefined) add(builder);
      else found.images.add(image);
    }
  }
  return found;
}

/**
 * Whether a service of the project file builds one of `images` (canonical names); undefined when it
 * can, and only its resolved definition tells.
 */
export function buildsOneOf(name: string, svc: unknown, images: ReadonlySet<string>, project: string): boolean | undefined {
  if (images.size === 0 || !isMapping(svc)) return false;
  const inherits = svc.extends !== undefined;
  if (svc.build === undefined && !inherits) return false;
  if (svc.image === undefined && inherits) return undefined;
  const tags = isMapping(svc.build) ? svc.build.tags : undefined;
  const names = [svc.image ?? defaultImage(project, name), ...(Array.isArray(tags) ? tags as unknown[] : [])].map(String);
  if (names.some((image) => isOneOf(image, images))) return svc.build === undefined ? undefined : true;
  return names.some((image) => image.includes("$") && canBeOneOf(image, images)) ? undefined : false;
}

function isOneOf(name: string, images: ReadonlySet<string>): boolean {
  const ref = parseImageRef(name);
  return ref !== undefined && images.has(canonicalName(ref));
}

/** Whether a value of the variables in `name` can make it one of `images`. */
function canBeOneOf(name: string, images: ReadonlySet<string>): boolean {
  let rest = name;
  // Innermost first: a default can hold a variable of its own.
  for (let last = ""; last !== rest;) [last, rest] = [rest, rest.replace(/\$\{[^{}]*\}|\$\w+/g, "\0")];
  const pattern = new RegExp(`^${rest.split("\0").map((part) => part.replace(/[^\w/]/g, "\\$&")).join(".*")}$`);
  return [...images].some((image) => [image, image.replace(/:latest$/, "")].some((ref) =>
    ["", "docker.io/", "docker.io/library/"].some((implied) =>
      ref.startsWith(implied) && (pattern.test(ref.slice(implied.length)) || pattern.test(`docker.io/${ref.slice(implied.length)}`)))));
}

/** By canonical name; empty for a service without `build:`. */
function builtNames(name: string, svc: Mapping, project: string): string[] {
  if (!isMapping(svc.build)) return [];
  const tags = Array.isArray(svc.build.tags) ? svc.build.tags as unknown[] : [];
  return [svc.image ?? defaultImage(project, name), ...tags].flatMap((raw) => {
    const ref = parseImageRef(String(raw));
    return ref ? [canonicalName(ref)] : [];
  });
}

/** The images a service runs or builds on, and the services whose build it names as a context. */
async function takenFrom(svc: Mapping, readFile: SessionImageContext["readFile"]): Promise<{ refs: ImageRef[]; contexts: string[] }> {
  if (!isMapping(svc.build)) {
    const ref = typeof svc.image === "string" && svc.pull_policy !== "always" ? parseImageRef(svc.image) : undefined;
    return { refs: ref ? [ref] : [], contexts: [] };
  }
  const given = buildContexts(svc.build.additional_contexts);
  const values = Object.values(given);
  const named = contextNames(given);
  const read = await readDockerfile(svc.build, buildPlatforms(svc), readFile) ?? [];
  return {
    refs: [
      ...values.filter((value) => value.startsWith(IMAGE_CONTEXT)).flatMap((value) => parseImageRef(value.slice(IMAGE_CONTEXT.length)) ?? []),
      ...read.flatMap(({ bases }) => bases.map(({ ref }) => ref)).filter((ref) => !named.has(buildContextName(ref))),
    ],
    contexts: values.filter((value) => value.startsWith(SERVICE_CONTEXT)).map((value) => value.slice(SERVICE_CONTEXT.length)),
  };
}

const IMAGE_CONTEXT = "docker-image://";
const SERVICE_CONTEXT = "service:";

/** Compose's own name for the image of a build without `image:`. */
function defaultImage(project: string, service: string): string {
  return `${project}-${service}`.toLowerCase();
}

/** The names that a Dockerfile cannot take from an image, because the build gives them itself. */
function contextNames(contexts: Readonly<Record<string, string>>): Set<string> {
  return new Set(Object.keys(contexts).map((key) => {
    const ref = parseImageRef(key);
    return ref ? buildContextName(ref) : key;
  }));
}

function buildPlatforms(svc: Mapping): (string | undefined)[] {
  const platforms = isMapping(svc.build) ? svc.build.platforms : undefined;
  return Array.isArray(platforms) && platforms.length > 0 ? platforms.map(String)
    : [typeof svc.platform === "string" ? svc.platform : undefined];
}

/** What the Dockerfile names, for each platform; undefined when ShipIt cannot read it. */
async function readDockerfile(
  build: Mapping,
  platforms: readonly (string | undefined)[],
  readFile: SessionImageContext["readFile"],
): Promise<DockerfileImages[] | undefined> {
  const dockerfile = await dockerfileText(build, readFile);
  return dockerfile === undefined ? undefined
    : platforms.map((platform) => dockerfileImages(
      dockerfile, buildArgs(build.args), platform, typeof build.target === "string" ? { target: build.target } : {},
    ));
}

/**
 * Gives each image that this session builds its private name (docs/352-session-image-isolation), in
 * place, everywhere the start uses it, and returns the public images the start needs.
 * `plugins` are the services that the override adds, all of them; only a started one needs its image.
 */
export async function isolateSessionImages(
  services: Readonly<Record<string, Mapping>>,
  plugins: readonly { name: string; definition: Mapping; started: boolean }[],
  ctx: SessionImageContext,
): Promise<PublicImageUse[]> {
  const uses: PublicImageUse[] = [];
  const builtBy = new Map<string, string>();
  const builds: { name: string; build: Mapping; own: Set<string>; platforms: (string | undefined)[] }[] = [];

  for (const [name, svc] of Object.entries(services)) {
    if (!isMapping(svc.build)) continue;
    const { build } = svc;
    const own = new Set<string>();
    const rename = (raw: unknown): string => {
      const ref = imageRef(name, raw, ctx);
      if (ref.digest !== undefined) {
        throw new ComposeValidationError(`Service \`${name}\`: \`${String(raw)}\` names a digest, but the service builds its image. Name a tag.`);
      }
      own.add(canonicalName(ref));
      if (!builtBy.has(canonicalName(ref))) builtBy.set(canonicalName(ref), name);
      return ctx.images.privateName(ctx.sessionId, ref);
    };
    svc.image = rename(svc.image ?? defaultImage(ctx.project, name));
    if (Array.isArray(build.tags)) build.tags = build.tags.map(rename);
    builds.push({ name, build, own, platforms: buildPlatforms(svc) });
  }

  const isOwnImage = async (ref: ImageRef): Promise<boolean> =>
    builtBy.has(canonicalName(ref)) || await ctx.images.hasPrivate(ctx.sessionId, ref);

  const unbuilt = [
    ...Object.entries(services).map(([name, svc]) => ({ name, svc, started: true })),
    ...plugins.map(({ name, definition, started }) => ({ name, svc: definition, started })),
  ];
  for (const { name, svc, started } of unbuilt) {
    if (svc.build !== undefined || svc.image === undefined) continue;
    const ref = imageRef(name, svc.image, ctx);
    // `always` asks for the registry's image, unless this start builds the name.
    const always = svc.pull_policy === "always";
    if (always ? builtBy.has(canonicalName(ref)) : await isOwnImage(ref)) {
      svc.image = ctx.images.privateName(ctx.sessionId, ref);
      svc.pull_policy = "never";
      continue;
    }
    // In full, because Docker reads a short name of hexadecimal digits as the id of any image too.
    svc.image = canonicalName(ref);
    if (!started) continue;
    uses.push({
      ref,
      ...(typeof svc.platform === "string" ? { platform: svc.platform } : {}),
      whenAbsent: svc.pull_policy !== "never",
      ...(always ? { always } : {}),
    });
    // ShipIt downloads it, and so knows the image that Compose starts.
    if (always) svc.pull_policy = "never";
  }

  for (const { name, build, own, platforms } of builds) {
    // The builder joins it to the id of every cache folder a Dockerfile mounts.
    build.args = { ...buildArgs(build.args), BUILDKIT_CACHE_MOUNT_NS: ctx.images.token(ctx.sessionId) };
    const contexts = buildContexts(build.additional_contexts);
    const named = contextNames(contexts);

    let usesStored = false;
    /** What the build takes `ref` from instead of the store's public name. */
    const source = async (ref: ImageRef, on?: string): Promise<string | undefined> => {
      if (ctx.images.isPrivateRef(ref)) throw privateRefError(name, ref);
      // A service that builds under the name of its own base image starts from the public one.
      if (!own.has(canonicalName(ref))) {
        const builder = builtBy.get(canonicalName(ref));
        if (builder !== undefined) return `${SERVICE_CONTEXT}${builder}`;
        if (await ctx.images.hasPrivate(ctx.sessionId, ref)) {
          usesStored = true;
          return `${IMAGE_CONTEXT}${ctx.images.privateName(ctx.sessionId, ref)}`;
        }
      }
      uses.push({ ref, ...(on ? { platform: on } : {}), whenAbsent: false });
      return undefined;
    };

    for (const [key, value] of Object.entries(contexts)) {
      if (!value.startsWith(IMAGE_CONTEXT)) continue;
      const ref = parseImageRef(value.slice(IMAGE_CONTEXT.length));
      if (ref) contexts[key] = await source(ref) ?? value;
    }
    const read = await readDockerfile(build, platforms, ctx.readFile);
    if (read === undefined) {
      // ShipIt cannot see the base images, so the builder asks their registries.
      build.pull = true;
    } else {
      const [{ stages, syntax }] = read;
      const incomplete = read.some((images) => images.incomplete);
      for (const { ref, platform: on } of read.flatMap((images) => images.bases)) {
        const key = buildContextName(ref);
        if (named.has(key)) continue;
        const from = await source(ref, on);
        if (from === undefined) continue;
        // The builder would take the context for the stage of that name, and skip its instructions.
        if (stages.has(key)) {
          throw new ComposeValidationError(
            `Service \`${name}\`: its Dockerfile gives a stage the name \`${key}\`, which is also an image that this session builds. `
            + "Rename the stage (`FROM … AS <name>`).",
          );
        }
        contexts[key] = from;
      }
      if (incomplete) {
        // The builder then asks the registries, which cannot answer for a private name.
        if (usesStored) {
          throw new ComposeValidationError(
            `Service \`${name}\`: its Dockerfile uses an image that this session built, and a base image whose name ShipIt cannot work out. `
            + "Write that name out, or build from arguments with a default.",
          );
        }
        build.pull = true;
      }
      if (syntax) uses.push({ ref: syntax, whenAbsent: false });
    }
    if (Object.keys(contexts).length > 0) build.additional_contexts = contexts;
    if (Array.isArray(build.cache_from)) {
      build.cache_from = await Promise.all(build.cache_from.map((entry) => cacheSource(entry, isOwnImage, uses, ctx)));
    }
  }
  refuseBuildCycle(new Map(builds.map(({ name, build }) => [name, buildContexts(build.additional_contexts)])));
  return uses;
}

/** Compose cannot say which service comes first. */
function refuseBuildCycle(contexts: ReadonlyMap<string, Record<string, string>>): void {
  const done = new Set<string>();
  const visit = (name: string, trail: readonly string[]): void => {
    const at = trail.indexOf(name);
    if (at !== -1) {
      throw new ComposeValidationError(
        `These services build on each other's images, so none can be built first: ${[...trail.slice(at), name].map((s) => `\`${s}\``).join(" → ")}. `
        + "Take one of the images from a registry, or from a stage of the same Dockerfile.",
      );
    }
    if (done.has(name)) return;
    for (const value of Object.values(contexts.get(name) ?? {})) {
      if (value.startsWith(SERVICE_CONTEXT)) visit(value.slice(SERVICE_CONTEXT.length), [...trail, name]);
    }
    done.add(name);
  };
  for (const name of contexts.keys()) visit(name, []);
}

async function cacheSource(
  entry: unknown,
  isOwnImage: (ref: ImageRef) => Promise<boolean>,
  uses: PublicImageUse[],
  ctx: SessionImageContext,
): Promise<unknown> {
  if (typeof entry !== "string") return entry;
  const typed = /(^|,)ref=([^,]+)/.exec(entry);
  if (!typed && entry.includes("=")) return entry;
  const raw = typed ? typed[2] : entry;
  const ref = parseImageRef(raw);
  if (!ref) return entry;
  if (await isOwnImage(ref)) {
    return entry.replace(raw, () => ctx.images.privateName(ctx.sessionId, ref));
  }
  uses.push({ ref, whenAbsent: false });
  return entry;
}

function imageRef(service: string, raw: unknown, ctx: SessionImageContext): ImageRef {
  const ref = parseImageRef(String(raw));
  if (!ref) {
    throw new ComposeValidationError(
      `Service \`${service}\`: \`${String(raw)}\` is not an image name. Write a name and a tag, not an image id.`,
    );
  }
  if (ctx.images.isPrivateRef(ref)) throw privateRefError(service, ref);
  return ref;
}

function privateRefError(service: string, ref: ImageRef): ComposeValidationError {
  return new ComposeValidationError(
    `Service \`${service}\`: image \`${familiarName(ref)}\` is a name ShipIt uses internally. Use the name the project gave the image.`,
  );
}

async function dockerfileText(build: Mapping, readFile: (file: string) => Promise<Buffer>): Promise<string | undefined> {
  if (typeof build.dockerfile_inline === "string") return build.dockerfile_inline;
  const context = typeof build.context === "string" ? build.context : "";
  const dockerfile = typeof build.dockerfile === "string" ? build.dockerfile : "Dockerfile";
  // `config` makes a local context absolute; anything else is fetched by the builder.
  if (!path.posix.isAbsolute(context)) return undefined;
  // The builder falls back to the second name.
  for (const name of path.posix.basename(dockerfile) === "Dockerfile" ? [dockerfile, dockerfile.replace(/Dockerfile$/, "dockerfile")] : [dockerfile]) {
    try {
      return (await readFile(path.posix.resolve(context, name))).toString("utf-8");
    } catch {
      // The build reports what is wrong with the file.
    }
  }
  return undefined;
}

function buildArgs(args: unknown): Record<string, string> {
  if (!isMapping(args)) return {};
  return Object.fromEntries(Object.entries(args)
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([key, value]) => [key, String(value)]));
}

function buildContexts(contexts: unknown): Record<string, string> {
  if (!isMapping(contexts)) return {};
  return Object.fromEntries(Object.entries(contexts).map(([key, value]) => [key, String(value)]));
}
