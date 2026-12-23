/** Docker's rules for image names (distribution/reference `ParseNormalizedNamed`). */
export interface ImageRef {
  domain: string;
  path: string;
  /** "latest" when the reference names no tag; absent with a digest, which decides alone. */
  tag?: string;
  digest?: string;
}

const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]+)?$/i;
const PATH = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/;
const TAG = /^\w[\w.-]{0,127}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

/** Undefined for a reference Docker reads as an image id, or refuses. */
export function parseImageRef(ref: string): ImageRef | undefined {
  const text = ref.trim();
  // Docker reads the digest alone as an image id, not as a name and a tag.
  if (DIGEST.test(text)) return undefined;
  const at = text.indexOf("@");
  const digest = at === -1 ? undefined : text.slice(at + 1);
  if (digest !== undefined && !DIGEST.test(digest)) return undefined;
  let name = at === -1 ? text : text.slice(0, at);
  let tag: string | undefined;
  const colon = name.indexOf(":", name.lastIndexOf("/") + 1);
  if (colon !== -1) {
    tag = name.slice(colon + 1);
    name = name.slice(0, colon);
    if (!TAG.test(tag)) return undefined;
  }
  if (/^[a-f0-9]{64}$/.test(name)) return undefined;

  const slash = name.indexOf("/");
  const first = name.slice(0, Math.max(slash, 0));
  const hasDomain = slash !== -1 && (/[.:]/.test(first) || first === "localhost" || first !== first.toLowerCase());
  let domain = hasDomain ? first.toLowerCase() : "docker.io";
  let path = hasDomain ? name.slice(slash + 1) : name;
  if (domain === "index.docker.io") domain = "docker.io";
  if (domain === "docker.io" && !path.includes("/")) path = `library/${path}`;
  if (!DOMAIN.test(domain) || !PATH.test(path)) return undefined;
  return digest !== undefined ? { domain, path, digest } : { domain, path, tag: tag ?? "latest" };
}

function suffix(ref: ImageRef): string {
  return ref.digest !== undefined ? `@${ref.digest}` : `:${ref.tag}`;
}

/** The full name: no two references to one image differ in it. */
export function canonicalName(ref: ImageRef): string {
  return `${ref.domain}/${ref.path}${suffix(ref)}`;
}

/** The name as Docker prints it, without Docker Hub's implied parts. */
export function familiarName(ref: ImageRef): string {
  return `${familiarRepository(ref.domain, ref.path)}${suffix(ref)}`;
}

export function familiarRepository(domain: string, path: string): string {
  if (domain !== "docker.io") return `${domain}/${path}`;
  return path.startsWith("library/") ? path.slice("library/".length) : path;
}

/** The key BuildKit looks a named build context up by (`dockerui.namedContext`). */
export function buildContextName(ref: ImageRef): string {
  return familiarName(ref).replace(/:latest$/, "");
}
