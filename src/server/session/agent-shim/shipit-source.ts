
import {
  asString,
  fail,
  success,
} from "./shim-common.js";
import { parseKnownFlags, requestOrPrint, type RunDeps } from "./shipit.js";

export async function handleSourceStatus(args: string[], deps: RunDeps): Promise<void> {
  const parsed = parseKnownFlags("shipit source status", args, deps, { booleans: { "--json": "json" } });
  const body = await requestOrPrint(deps, parsed, "GET", "/agent-ops/source/status", undefined, "Failed to read source status");
  if (!body) return;
  if (body.available !== true) {
    fail(deps.io, asString(body.reason) || "ShipIt source is unavailable.", 1);
  }
  const lines = [
    `available:  true`,
    `ref:        ${asString(body.ref)}`,
    `exact:      ${body.exact === true}`,
    `ref-source: ${asString(body.refSource) || "unknown"}`,
  ];
  if (body.remoteUrl) lines.push(`remote:     ${asString(body.remoteUrl)}`);
  const fixSession = body.fixSession as { canSpawn?: boolean; reason?: string } | undefined;
  if (fixSession) {
    lines.push(`fix-session: ${fixSession.canSpawn === true ? "yes" : `no — ${asString(fixSession.reason) || "no write access"}`}`);
    if (fixSession.canSpawn !== true) {
      lines.push("", "NOTE: do not offer a ShipIt fix session. File the diagnosis with the `report_shipit_bug` tool instead.");
    }
  }
  if (body.exact !== true) {
    lines.push(
      "",
      "NOTE: this ref is approximate (the source checkout's HEAD, not the exact",
      "deployed build). `shipit session create --shipit-source` needs --approximate.",
    );
  }
  success(deps.io, lines.join("\n"));
}

export async function handleSourceTree(args: string[], deps: RunDeps): Promise<void> {
  const parsed = parseKnownFlags("shipit source tree", args, deps, { booleans: { "--json": "json" } });
  const path = parsed.positional[0] ?? "";
  const qs = path ? `?path=${encodeURIComponent(path)}` : "";
  const body = await requestOrPrint(deps, parsed, "GET", `/agent-ops/source/tree${qs}`, undefined, "Failed to list source tree");
  if (!body) return;
  const entries = (body.entries as Record<string, unknown>[] | undefined) ?? [];
  if (entries.length === 0) {
    success(deps.io, `(empty: ${asString(body.path) || "."} @ ${asString(body.ref).slice(0, 12)})`);
    return;
  }
  const lines = entries.map((e) =>
    `${e.type === "dir" ? "dir " : "file"}  ${asString(e.name)}${e.type === "dir" ? "/" : ""}`,
  );
  if (body.truncated === true) lines.push("… (truncated)");
  success(deps.io, lines.join("\n"));
}

export async function handleSourceSearch(args: string[], deps: RunDeps): Promise<void> {
  const parsed = parseKnownFlags("shipit source search", args, deps, {
    values: { "--path": "path" },
    booleans: { "--json": "json" },
  });
  const query = parsed.positional[0];
  if (!query) {
    fail(deps.io, 'shipit source search: a query is required, e.g. shipit source search "ContainerSessionRunner".');
  }
  const params = new URLSearchParams({ q: query });
  if (parsed.values.path) params.set("path", parsed.values.path);
  const body = await requestOrPrint(deps, parsed, "GET", `/agent-ops/source/search?${params.toString()}`, undefined, "Failed to search source");
  if (!body) return;
  const matches = (body.matches as Record<string, unknown>[] | undefined) ?? [];
  if (matches.length === 0) {
    success(deps.io, `No matches for "${query}".`);
    return;
  }
  const lines = matches.map((m) => `${asString(m.path)}:${asString(m.line)}:${asString(m.text)}`);
  if (body.truncated === true) lines.push("… (truncated; narrow with --path)");
  success(deps.io, lines.join("\n"));
}

export async function handleSourceCat(args: string[], deps: RunDeps): Promise<void> {
  const parsed = parseKnownFlags("shipit source cat", args, deps, { booleans: { "--json": "json" } });
  const path = parsed.positional[0];
  if (!path) {
    fail(deps.io, "shipit source cat: a file path is required, e.g. shipit source cat src/server/orchestrator/index.ts.");
  }
  const body = await requestOrPrint(deps, parsed, "GET", `/agent-ops/source/cat?path=${encodeURIComponent(path)}`, undefined, "Failed to read source file");
  if (!body) return;
  const content = asString(body.content);
  deps.io.stdout(content.endsWith("\n") ? content : `${content}\n`);
  if (body.truncated === true) deps.io.stderr("… (truncated; file exceeds the source cat size cap)\n");
  deps.io.exit(0);
}

export async function handleSourceLog(args: string[], deps: RunDeps): Promise<void> {
  const parsed = parseKnownFlags("shipit source log", args, deps, {
    values: { "--limit": "limit" },
    booleans: { "--json": "json" },
  });
  const params = new URLSearchParams();
  const path = parsed.positional[0];
  if (path) params.set("path", path);
  if (parsed.values.limit) params.set("limit", parsed.values.limit);
  const qs = params.toString() ? `?${params.toString()}` : "";
  const body = await requestOrPrint(deps, parsed, "GET", `/agent-ops/source/log${qs}`, undefined, "Failed to read source history");
  if (!body) return;
  const commits = (body.commits as Record<string, unknown>[] | undefined) ?? [];
  if (commits.length === 0) {
    success(deps.io, `(no commits${path ? ` touching ${path}` : ""})`);
    return;
  }
  const lines = commits.map((c) =>
    `${asString(c.shortHash)}  ${asString(c.date).slice(0, 10)}  ${asString(c.author)}  ${asString(c.subject)}`,
  );
  if (body.truncated === true) lines.push("… (truncated; pass --limit to widen)");
  success(deps.io, lines.join("\n"));
}

export async function handleSourceBlame(args: string[], deps: RunDeps): Promise<void> {
  const parsed = parseKnownFlags("shipit source blame", args, deps, { booleans: { "--json": "json" } });
  const path = parsed.positional[0];
  if (!path) {
    fail(deps.io, "shipit source blame: a file path is required, e.g. shipit source blame src/server/orchestrator/index.ts.");
  }
  const body = await requestOrPrint(deps, parsed, "GET", `/agent-ops/source/blame?path=${encodeURIComponent(path)}`, undefined, "Failed to blame source file");
  if (!body) return;
  const lines = (body.lines as Record<string, unknown>[] | undefined) ?? [];
  const out = lines.map((l) =>
    `${asString(l.shortHash)}  ${asString(l.line).padStart(5)}  ${asString(l.text)}`,
  );
  if (body.truncated === true) out.push("… (truncated)");
  success(deps.io, out.join("\n"));
}

export async function handleSourceShow(args: string[], deps: RunDeps): Promise<void> {
  const parsed = parseKnownFlags("shipit source show", args, deps, { booleans: { "--json": "json" } });
  const commit = parsed.positional[0];
  if (!commit) {
    fail(deps.io, "shipit source show: a commit is required, e.g. shipit source show abc123 [PATH].");
  }
  const params = new URLSearchParams({ commit });
  const path = parsed.positional[1];
  if (path) params.set("path", path);
  const body = await requestOrPrint(deps, parsed, "GET", `/agent-ops/source/show?${params.toString()}`, undefined, "Failed to show source commit");
  if (!body) return;
  const content = asString(body.content);
  deps.io.stdout(content.endsWith("\n") ? content : `${content}\n`);
  if (body.truncated === true) deps.io.stderr("… (truncated; diff exceeds the source show size cap)\n");
  deps.io.exit(0);
}
