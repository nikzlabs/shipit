import { CONTAINER_WORKSPACE_DIR } from "../../server/shared/fs-constants.js";

export interface RepoFileLink {

  path: string;

  line?: number;

  /** The `#section` part, still URL-encoded, when it is not a line number. */
  fragment?: string;
}

const WORKSPACE_PREFIX = `${CONTAINER_WORKSPACE_DIR}/`;

/** Collapses `.` and `..` in an absolute container path; one inside the workspace becomes relative to it. */
export function normalizeContainerPath(absolutePath: string): string {
  const segments: string[] = [];
  for (const segment of absolutePath.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  const resolved = `/${segments.join("/")}`;
  return resolved.startsWith(WORKSPACE_PREFIX) ? resolved.slice(WORKSPACE_PREFIX.length) : resolved;
}

/**
 * Resolves a link path written inside a markdown file against that file's
 * folder, as GitHub does: `b.md`, `./b.md` and `../b.md` are relative to the
 * document, while a path starting with `/` stays relative to the repo root.
 * A relative document path is read from the workspace, as `present` does.
 */
export function resolveDocumentRelativePath(linkPath: string, documentPath: string): string {
  if (linkPath.startsWith("/")) return linkPath;
  const base = documentPath.startsWith("/") ? documentPath : `${WORKSPACE_PREFIX}${documentPath}`;
  return normalizeContainerPath([...base.split("/").slice(0, -1), linkPath].join("/"));
}

const SCHEME_AUTHORITY = /^[a-z][a-z0-9+.-]*:\/\//i;

const MAILTO_TEL = /^(?:mailto|tel):/i;

const LINE_SUFFIX = /:(\d+)(?::\d+)?$/;

const HASH_LINE = /^L?(\d+)$/;

// An href is URL-encoded, and react-markdown encodes one that is not; a file path is plain.
function decodeHref(path: string): string {
  return path.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  });
}

/**
 * Reads a markdown href as a repo file (`path:line`, `path#L12`), or `null` for a `scheme://`
 * or `//` URL, a mailto or tel link, or an in-page anchor. A bare colon is not a scheme here:
 * `README.md:12` is a file.
 */
export function parseRepoFileLink(href: string | undefined | null): RepoFileLink | null {
  if (!href) return null;

  if (href.startsWith("#")) return null;
  if (href.startsWith("//")) return null;
  if (SCHEME_AUTHORITY.test(href)) return null;
  if (MAILTO_TEL.test(href)) return null;

  let path = href;
  let line: number | undefined;
  let fragment: string | undefined;

  const hashIdx = path.indexOf("#");
  if (hashIdx !== -1) {
    const frag = path.slice(hashIdx + 1);
    const m = HASH_LINE.exec(frag);
    path = path.slice(0, hashIdx);
    // In markdown `#2026` is a heading; only `#L7` is a line.
    if (m && !(frag === m[1] && /\.md(?:\?|$)/i.test(path))) line = Number.parseInt(m[1], 10);
    else if (frag) fragment = frag;
  }
  path = path.split("?")[0];

  const lineMatch = LINE_SUFFIX.exec(path);
  if (lineMatch) {
    line ??= Number.parseInt(lineMatch[1], 10);
    path = path.slice(0, lineMatch.index);
  }

  path = decodeHref(path.replace(/^\.\//, ""));

  if (!path) return null;

  return {
    path,
    ...(line === undefined ? {} : { line }),
    ...(fragment === undefined ? {} : { fragment }),
  };
}
