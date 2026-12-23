import { parseImageRef, type ImageRef } from "./image-refs.js";

export interface DockerfileImages {
  /** What the stages, `COPY --from` and `RUN --mount=from` take from an image; `platform` when one is asked for. */
  bases: { ref: ImageRef; platform?: string }[];
  /** The `# syntax=` image, which reads the Dockerfile. */
  syntax?: ImageRef;
  /** In lower case, as the builder compares them. */
  stages: ReadonlySet<string>;
  /** Whether `bases` misses one, such as one named with `${NAME#prefix}`, which is not read here. */
  incomplete: boolean;
}

/** ShipIt runs on the machine of the Docker daemon. */
const HOST_PLATFORM = `linux/${process.arch === "x64" ? "amd64" : process.arch}`;

const HEREDOC = /<<(-?)(["']?)([A-Za-z_][A-Za-z0-9_]*)\2/g;

/**
 * The images a Dockerfile names: all of them, which is what the classic builder takes, or with
 * `buildKit` those of the stages that a build of its target needs. It selects what to look up, and
 * is not a boundary.
 */
export function dockerfileImages(
  text: string,
  buildArgs: Readonly<Record<string, string>> = {},
  platform?: string,
  buildKit?: { target?: string },
): DockerfileImages {
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r?\n/);
  const { directives, rest } = readDirectives(lines);
  const args = platformArgs(platform ?? HOST_PLATFORM);
  const stages = new Set<string>();
  const built: Stage[] = [];
  let stage: Stage = newStage();
  let stageCount = 0;

  const add = (raw: string | undefined, on = platform): void => {
    if (!raw || raw.toLowerCase() === "scratch") return;
    if (stages.has(raw.toLowerCase())) {
      stage.uses.push(lastNamed(built, raw));
      return;
    }
    const ref = parseImageRef(raw);
    if (ref) stage.bases.set(`${raw} ${on ?? ""}`, { ref, ...(on ? { platform: on } : {}) });
    else stage.incomplete = true;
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
          const fallback = eq === -1 ? undefined : expand(unquote(word.slice(eq + 1)), args);
          const value = buildArgs[name] ?? fallback;
          if (value !== undefined) args.set(name, value);
        }
        break;
      case "FROM": {
        const words = body.split(/\s+/).filter((word) => word && !word.startsWith("--"));
        stage = newStage(String(stageCount));
        built.push(stage);
        const base = expand(unquote(words[0] ?? ""), args);
        if (base === undefined) stage.incomplete = true;
        const asked = flags.find(([, name]) => name === "platform")?.[2];
        add(base, asked ? expand(unquote(asked), args) : platform);
        if (words[1]?.toUpperCase() === "AS" && words[2]) {
          stages.add(words[2].toLowerCase());
          stage.names.push(words[2].toLowerCase());
        }
        stages.add(String(stageCount));
        stageCount++;
        break;
      }
      case "COPY":
        for (const [, name, value] of flags) if (name === "from") add(unquote(value));
        break;
      case "RUN":
        for (const [, name, value] of flags) {
          if (name === "mount") add(unquote(value).split(",").find((part) => part.startsWith("from="))?.slice("from=".length));
        }
        break;
      default:
    }
  }
  const syntax = parseImageRef(buildArgs.BUILDKIT_SYNTAX ?? directives.syntax ?? "");
  const needed = buildKit ? neededStages(built, buildKit.target) : built;
  const incomplete = needed.some((one) => one.incomplete);
  // What ShipIt could not read can also be the name of a stage.
  const bases = new Map((incomplete ? built : needed).flatMap((one) => [...one.bases]));
  return { bases: [...bases.values()], stages, incomplete, ...(syntax ? { syntax } : {}) };
}

interface Stage {
  names: string[];
  bases: Map<string, DockerfileImages["bases"][number]>;
  /** The indexes of the stages it takes from. */
  uses: number[];
  incomplete: boolean;
}

function newStage(...names: string[]): Stage {
  return { names, bases: new Map(), uses: [], incomplete: false };
}

function lastNamed(stages: readonly Stage[], name: string): number {
  return stages.reduce((found, { names }, index) => (names.includes(name.toLowerCase()) ? index : found), -1);
}

/** The stages the builder runs for `target`, or for the last one; all when there is no such stage. */
function neededStages(stages: readonly Stage[], target: string | undefined): readonly Stage[] {
  const last = target ? lastNamed(stages, target) : stages.length - 1;
  if (last === -1) return stages;
  const needed = new Set<number>([last]);
  for (const index of needed) for (const used of stages[index].uses) needed.add(used);
  return stages.filter((_stage, index) => needed.has(index));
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

function unquote(value: string): string {
  return value.replace(/^(["'])(.*)\1$/, "$2");
}

/** As the builder does, an argument without a value is empty. Undefined for an expansion not read here. */
function expand(value: string, args: ReadonlyMap<string, string>): string | undefined {
  let unread = false;
  const out = value.replace(/\$(?:\{([^}]*)\}|([A-Za-z_]\w*))/g, (_match, braced?: string, bare?: string) => {
    const [, name = bare ?? "", op, word = ""] = /^([A-Za-z_]\w*)(?:(:?[-+])([\s\S]*))?$/.exec(braced ?? "") ?? [];
    if (!name) unread = true;
    const current = args.get(name);
    if (op === ":-") return current ? current : word;
    if (op === "-") return current ?? word;
    if (op === ":+") return current ? word : "";
    if (op === "+") return current === undefined ? "" : word;
    return current ?? "";
  });
  return unread || out.includes("$") ? undefined : out;
}
