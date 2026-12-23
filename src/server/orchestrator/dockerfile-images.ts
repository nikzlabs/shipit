import { parseImageRef, type ImageRef } from "./image-refs.js";

export interface DockerfileImages {
  /** What the stages, `COPY --from` and `RUN --mount=from` take from an image. */
  bases: ImageRef[];
  /** The `# syntax=` image, which reads the Dockerfile. */
  syntax?: ImageRef;
  /** In lower case, as the builder compares them. */
  stages: ReadonlySet<string>;
  /** Whether `bases` misses one whose name ShipIt could not work out, such as one with `${NAME#prefix}`. */
  incomplete: boolean;
}

/** ShipIt runs on the machine of the Docker daemon. */
const HOST_PLATFORM = `linux/${process.arch === "x64" ? "amd64" : process.arch}`;

const HEREDOC = /<<(-?)(["']?)([A-Za-z_][A-Za-z0-9_]*)\2/g;

/**
 * The images a Dockerfile names. It selects what to look up, and is not a boundary.
 */
export function dockerfileImages(
  text: string,
  buildArgs: Readonly<Record<string, string>> = {},
  platform = HOST_PLATFORM,
): DockerfileImages {
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r?\n/);
  const { directives, rest } = readDirectives(lines);
  const args = platformArgs(platform);
  const stages = new Set<string>();
  const bases = new Map<string, ImageRef>();
  let stageCount = 0;
  let incomplete = false;

  const add = (raw: string | undefined): void => {
    if (!raw || raw.toLowerCase() === "scratch" || stages.has(raw.toLowerCase())) return;
    const ref = parseImageRef(raw);
    if (ref) bases.set(raw, ref);
  };

  for (const instruction of instructions(rest, directives.escape === "`" ? "`" : "\\")) {
    const [, keyword = "", body = ""] = /^(\S+)\s*([\s\S]*)$/.exec(instruction) ?? [];
    const flags = [...(/^(?:--\S+\s+)*/.exec(body)?.[0] ?? "").matchAll(/--([a-z-]+)=(\S+)/g)];
    switch (keyword.toUpperCase()) {
      case "ARG":
        if (stageCount > 0) break;
        for (const word of body.match(/[A-Za-z_]\w*(?:=(?:"[^"]*"|'[^']*'|\S*))?/g) ?? []) {
          const eq = word.indexOf("=");
          const name = eq === -1 ? word : word.slice(0, eq);
          const fallback = eq === -1 ? undefined : expand(word.slice(eq + 1).replace(/^(["'])(.*)\1$/, "$2"), args);
          const value = buildArgs[name] ?? fallback;
          if (value !== undefined) args.set(name, value);
        }
        break;
      case "FROM": {
        const words = body.split(/\s+/).filter((word) => word && !word.startsWith("--"));
        const base = expand(words[0]?.replace(/^(["'])(.*)\1$/, "$2") ?? "", args);
        if (base === undefined) incomplete = true;
        add(base);
        if (words[1]?.toUpperCase() === "AS" && words[2]) stages.add(words[2].toLowerCase());
        stages.add(String(stageCount));
        stageCount++;
        break;
      }
      case "COPY":
        for (const [, name, value] of flags) if (name === "from") add(value);
        break;
      case "RUN":
        for (const [, name, value] of flags) {
          if (name === "mount") add(value.split(",").find((part) => part.startsWith("from="))?.slice("from=".length));
        }
        break;
      default:
    }
  }
  const syntax = parseImageRef(buildArgs.BUILDKIT_SYNTAX ?? directives.syntax ?? "");
  return { bases: [...bases.values()], stages, incomplete, ...(syntax ? { syntax } : {}) };
}

/** The arguments the builder sets itself, for the `FROM` lines. */
function platformArgs(platform: string): Map<string, string> {
  const [os, arch = "", variant = ""] = platform.split("/");
  return new Map([
    ["TARGETPLATFORM", platform], ["TARGETOS", os], ["TARGETARCH", arch], ["TARGETVARIANT", variant],
    ["BUILDPLATFORM", HOST_PLATFORM], ["BUILDOS", "linux"], ["BUILDARCH", HOST_PLATFORM.slice("linux/".length)], ["BUILDVARIANT", ""],
  ]);
}

function readDirectives(lines: readonly string[]): { directives: Record<string, string>; rest: readonly string[] } {
  const directives: Record<string, string> = {};
  let i = 0;
  for (; i < lines.length; i++) {
    const match = /^\s*#\s*([a-zA-Z][a-zA-Z0-9]*)\s*=\s*(.+?)\s*$/.exec(lines[i]);
    if (!match) break;
    directives[match[1].toLowerCase()] = match[2].split(/\s/, 1)[0];
  }
  return { directives, rest: lines.slice(i) };
}

/** Whole instructions: continued lines joined, comments and here-document bodies left out. */
function* instructions(lines: readonly string[], escape: string): Generator<string> {
  let current = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(#|$)/.test(line)) continue;
    const trimmed = line.trimEnd();
    if (trimmed.endsWith(escape)) {
      current += trimmed.slice(0, -1);
      continue;
    }
    current = (current + line).trim();
    yield current;
    if (/^(RUN|COPY|ADD)\s/i.test(current)) {
      // A quoted "<<EOF" is text; a quoted delimiter is not.
      const unquoted = current.replace(/(<<-?)?("[^"]*"|'[^']*')/g, (match, start?: string) => (start ? match : ""));
      for (const [, dash, , end] of unquoted.matchAll(HEREDOC)) {
        const last = lines.findIndex((text, at) => at > i && (dash ? text.replace(/^\t+/, "") : text) === end);
        if (last !== -1) i = last;
      }
    }
    current = "";
  }
  if (current.trim()) yield current.trim();
}

/** Undefined when the value needs an argument with no known value, or an expansion not read here. */
function expand(value: string, args: ReadonlyMap<string, string>): string | undefined {
  let unknown = false;
  const out = value.replace(/\$(?:\{([^}]*)\}|([A-Za-z_]\w*))/g, (_match, braced?: string, bare?: string) => {
    const [, name = bare ?? "", op, word = ""] = /^([A-Za-z_]\w*)(?:(:?[-+])([\s\S]*))?$/.exec(braced ?? "") ?? [];
    const current = args.get(name);
    if (op === ":-") return current ? current : word;
    if (op === "-") return current ?? word;
    if (op === ":+") return current ? word : "";
    if (op === "+") return current === undefined ? "" : word;
    if (current === undefined) unknown = true;
    return current ?? "";
  });
  return unknown || out.includes("$") ? undefined : out;
}
