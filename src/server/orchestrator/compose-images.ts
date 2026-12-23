import path from "node:path";
import { ComposeValidationError, isMapping } from "./compose-generator.js";
import { dockerfileImages } from "./dockerfile-images.js";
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
    svc.image = rename(svc.image ?? `${ctx.project}-${name}`.toLowerCase());
    if (Array.isArray(build.tags)) build.tags = build.tags.map(rename);
    const platforms = Array.isArray(build.platforms) && build.platforms.length > 0 ? build.platforms.map(String)
      : [typeof svc.platform === "string" ? svc.platform : undefined];
    builds.push({ name, build, own, platforms });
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
    const named = new Set(Object.keys(contexts).map((key) => {
      const ref = parseImageRef(key);
      return ref ? buildContextName(ref) : key;
    }));

    let usesStored = false;
    /** What the build takes `ref` from instead of the store's public name. */
    const source = async (ref: ImageRef, on?: string): Promise<string | undefined> => {
      if (ctx.images.isPrivateRef(ref)) throw privateRefError(name, ref);
      // A service that builds under the name of its own base image starts from the public one.
      if (!own.has(canonicalName(ref))) {
        const builder = builtBy.get(canonicalName(ref));
        if (builder !== undefined) return `service:${builder}`;
        if (await ctx.images.hasPrivate(ctx.sessionId, ref)) {
          usesStored = true;
          return `docker-image://${ctx.images.privateName(ctx.sessionId, ref)}`;
        }
      }
      uses.push({ ref, ...(on ? { platform: on } : {}), whenAbsent: false });
      return undefined;
    };

    for (const [key, value] of Object.entries(contexts)) {
      if (!value.startsWith("docker-image://")) continue;
      const ref = parseImageRef(value.slice("docker-image://".length));
      if (ref) contexts[key] = await source(ref) ?? value;
    }
    const dockerfile = await dockerfileText(build, ctx.readFile);
    if (dockerfile === undefined) {
      // ShipIt cannot see the base images, so the builder asks their registries.
      build.pull = true;
    } else {
      const read = platforms.map((platform) => dockerfileImages(dockerfile, buildArgs(build.args), platform));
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
  return uses;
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
