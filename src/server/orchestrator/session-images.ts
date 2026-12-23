import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Docker from "dockerode";
import { loadOrCreateKey } from "./preview-relay-credentials.js";
import { canonicalName, familiarRepository, parseImageRef, type ImageRef } from "./image-refs.js";

/** ".invalid" never resolves (RFC 6761), so no registry can answer for one of these names. */
const PRIVATE_DOMAIN = "shipit-images.invalid";
const UNTAGGED = "untagged";
const KEY_FILENAME = ".session-images-key";
const PULLED_FILENAME = ".pulled-images.json";

export interface StoredImage {
  id: string;
  tags: readonly string[];
  /** Names by digest, which a pull by digest leaves as the only ones. */
  digests?: readonly string[];
}

export type PullImage = (ref: string, platform: string | undefined) => Promise<void>;

export interface SessionImagesOptions {
  docker: Pick<Docker, "getImage" | "listImages">;
  /** Root-only directory for the key and the record of downloads. */
  dir: string;
}

/**
 * Keeps one session's images out of another (docs/352-session-image-isolation). A session's build
 * or import is stored under a private name that holds a secret token, so a public name in the store
 * holds only what a registry served, and no session can name another's image.
 */
export class SessionImages {
  private readonly docker: SessionImagesOptions["docker"];
  private readonly dir: string;
  private key: Buffer | undefined;
  private pulled: Record<string, string> | undefined;
  private readonly pulls = new Map<string, Promise<void>>();

  constructor(opts: SessionImagesOptions) {
    this.docker = opts.docker;
    this.dir = opts.dir;
  }

  private derive(purpose: string, bytes: number): string {
    this.key ??= loadOrCreateKey(path.join(this.dir, KEY_FILENAME));
    return crypto.createHmac("sha256", this.key).update(purpose).digest("hex").slice(0, bytes * 2);
  }

  /** Also the session's cache-folder namespace: BuildKit joins it to every cache mount's id. */
  token(sessionId: string): string {
    return this.derive(`session:${sessionId}`, 16);
  }

  /** Two installations can share a Docker daemon; each removes only its own images. */
  private installPrefix(): string {
    return `${PRIVATE_DOMAIN}/${this.derive("installation", 8)}/`;
  }

  private sessionPrefix(sessionId: string): string {
    return `${this.installPrefix()}${this.token(sessionId)}/`;
  }

  /** The stored name of the image that this session calls `ref`. */
  privateName(sessionId: string, ref: ImageRef): string {
    // A domain holds no "_", so "__" can stand for the port's ":", which a path cannot hold.
    return `${this.sessionPrefix(sessionId)}${ref.domain.replace(":", "__")}/${ref.path}:${ref.tag ?? "latest"}`;
  }

  /** For an image built or imported without a name, so that the session can still use its id. */
  untaggedName(sessionId: string): string {
    return `${this.sessionPrefix(sessionId)}${UNTAGGED}/${crypto.randomBytes(8).toString("hex")}:latest`;
  }

  isPrivateRef(ref: ImageRef): boolean {
    return ref.domain === PRIVATE_DOMAIN;
  }

  /** The name the session gave a stored tag or digest; null when it gave none; undefined when it is not this session's. */
  sessionNameOf(sessionId: string, stored: string): string | null | undefined {
    const prefix = this.sessionPrefix(sessionId);
    if (!stored.startsWith(prefix)) return undefined;
    const [domain, ...rest] = stored.slice(prefix.length).split("/");
    if (domain === UNTAGGED) return null;
    return familiarRepository(domain.replace("__", ":"), rest.join("/"));
  }

  /** `text` with this session's stored names replaced by the names it uses. */
  withSessionNames(sessionId: string, text: string): string {
    const prefix = this.sessionPrefix(sessionId);
    if (!text.includes(prefix)) return text;
    const pattern = new RegExp(`${prefix.replaceAll(".", "\\.")}[a-z0-9._/-]+`, "g");
    return text.replace(pattern, (stored) => this.sessionNameOf(sessionId, stored) ?? "<none>");
  }

  /** Undefined when Docker has no such image. */
  async inspect(ref: string): Promise<StoredImage | undefined> {
    try {
      const info = await this.docker.getImage(ref).inspect();
      return { id: info.Id, tags: info.RepoTags ?? [], digests: info.RepoDigests ?? [] };
    } catch (err) {
      // 400: a name that is too long with the private prefix, so nothing is stored under it.
      if ([400, 404].includes((err as { statusCode?: number }).statusCode ?? 0)) return undefined;
      throw err;
    }
  }

  async hasPrivate(sessionId: string, ref: ImageRef): Promise<boolean> {
    return ref.digest === undefined && await this.inspect(this.privateName(sessionId, ref)) !== undefined;
  }

  /** Whether ShipIt saw `ref` come from its registry as the image `id`. A digest names its content. */
  isTrusted(ref: ImageRef, id: string): boolean {
    return ref.digest !== undefined || this.pulledImages()[canonicalName(ref)] === id;
  }

  /** What a session may do with a stored image: use its own, or a public one from a registry. */
  mayUse(sessionId: string, image: StoredImage): boolean {
    return [...image.tags, ...image.digests ?? []].some((name) => {
      if (this.sessionNameOf(sessionId, name) !== undefined) return true;
      const ref = parseImageRef(name);
      // By record for a digest too: Docker can give a local build one.
      return ref !== undefined && !this.isPrivateRef(ref) && this.pulledImages()[canonicalName(ref)] === image.id;
    });
  }

  /**
   * The reference to give Docker for an image that the session names or gives the id of; undefined
   * when the session has no such image.
   */
  async resolve(sessionId: string, raw: string): Promise<string | undefined> {
    const ref = parseImageRef(raw);
    if (ref) {
      if (this.isPrivateRef(ref)) return undefined;
      if (await this.hasPrivate(sessionId, ref)) return this.privateName(sessionId, ref);
      const name = canonicalName(ref);
      const image = await this.inspect(name);
      if (image && this.isTrusted(ref, image.id)) return name;
    }
    const id = /^(?:sha256:)?([a-f0-9]{1,64})$/.exec(raw)?.[1];
    if (id === undefined) return undefined;
    const image = await this.inspect(raw);
    // Docker reads a name before an id, and the name was not usable.
    if (!image?.id.startsWith(`sha256:${id}`)) return undefined;
    return this.mayUse(sessionId, image) ? image.id : undefined;
  }

  /**
   * Makes `ref` hold what its registry serves. An image ShipIt did not see come from there is
   * downloaded again; an absent one only when `whenAbsent` says so.
   */
  async ensurePublic(ref: ImageRef, pull: PullImage, opts: { platform?: string; whenAbsent: boolean }): Promise<void> {
    const name = canonicalName(ref);
    const image = await this.inspect(name);
    if (image ? this.isTrusted(ref, image.id) : !opts.whenAbsent) return;
    const key = `${name} ${opts.platform ?? ""}`;
    let running = this.pulls.get(key);
    if (!running) {
      running = (async () => {
        await pull(name, opts.platform);
        await this.recordPulled(ref);
      })().finally(() => this.pulls.delete(key));
      this.pulls.set(key, running);
    }
    await running;
  }

  /** Call only after a pull of `ref` succeeded. */
  async recordPulled(ref: ImageRef): Promise<void> {
    const name = canonicalName(ref);
    const image = await this.inspect(name);
    if (!image) throw new Error(`Docker has no image ${name} after its download`);
    if (this.pulledImages()[name] === image.id) return;
    const next = { ...this.pulledImages(), [name]: image.id };
    const file = path.join(this.dir, PULLED_FILENAME);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(tmp, file);
    this.pulled = next;
  }

  private pulledImages(): Record<string, string> {
    if (this.pulled) return this.pulled;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, PULLED_FILENAME), "utf-8")) as unknown;
      this.pulled = parsed && typeof parsed === "object" ? parsed as Record<string, string> : {};
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[session-images] the record of downloaded images cannot be read, so each is downloaded once more:", err);
      }
      this.pulled = {};
    }
    return this.pulled;
  }

  /** Takes the session's own image out of the way of the public one it named. */
  async removePrivate(sessionId: string, ref: ImageRef): Promise<void> {
    // Forced: a container that uses the image keeps it, without the name.
    if (ref.digest !== undefined || await this.remove(this.privateName(sessionId, ref), true)) return;
    if (await this.hasPrivate(sessionId, ref)) throw new Error("the image that this session built under the name is still in the way");
  }

  /**
   * Removes the stored images of each session `keep` refuses, and of sessions that no longer exist.
   * One that a container still uses stays until a later pass.
   */
  async sweep(sessionIds: () => Iterable<string>, keep: (sessionId: string) => boolean): Promise<number> {
    const prefix = this.installPrefix();
    const images = await this.docker.listImages();
    // After the listing, so that a session made meanwhile is known.
    const sessionByToken = new Map([...sessionIds()].map((id) => [this.token(id), id]));
    let removed = 0;
    for (const image of images) {
      for (const tag of image.RepoTags ?? []) {
        if (!tag.startsWith(prefix)) continue;
        const sessionId = sessionByToken.get(tag.slice(prefix.length).split("/", 1)[0]);
        if (sessionId !== undefined && keep(sessionId)) continue;
        if (await this.remove(tag)) removed++;
      }
    }
    return removed;
  }

  private async remove(ref: string, force = false): Promise<boolean> {
    try {
      await this.docker.getImage(ref).remove({ force });
      return true;
    } catch (err) {
      const { statusCode } = err as { statusCode?: number };
      if (statusCode !== 404 && statusCode !== 409) console.warn(`[session-images] could not remove ${ref}:`, (err as Error).message);
      return false;
    }
  }
}
