// Source guards check construction sites and ordering, not runtime behavior.

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function productionSources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) productionSources(full, out);
    else if (entry.name.endsWith(".ts") && !/(\.test|test-helpers)\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("one ServiceManager construction site (docs/288)", () => {
  it("is constructed exactly once, in one production file", () => {
    const sites: Record<string, number> = {};
    for (const file of productionSources(SERVER_DIR)) {
      const count = fs.readFileSync(file, "utf8").split("new ServiceManager(").length - 1;
      if (count > 0) sites[path.relative(SERVER_DIR, file)] = count;
    }
    expect(sites).toEqual({ "orchestrator/service-manager-setup.ts": 1 });
  });
});

describe("warm pre-start placement (docs/288 req 3)", () => {
  const src = fs.readFileSync(
    path.join(SERVER_DIR, "orchestrator/warm-pool-manager.ts"), "utf8",
  );

  it("rides the fire-and-forget standby continuation", () => {
    expect(src).toContain("void ensureStandbyForWarmSession({");
  });
});

describe("every path that ends a warm session drops its stack", () => {
  it("repo delete stops the warm preview before destroying the container", () => {
    const route = fs.readFileSync(
      path.join(SERVER_DIR, "orchestrator/api-routes-session-repos.ts"), "utf8",
    );
    expect(route).toContain("discardWarmSession(deps, id)");
    const service = fs.readFileSync(path.join(SERVER_DIR, "orchestrator/services/session.ts"), "utf8");
    const src = service.slice(service.indexOf("export async function discardWarmSession("));
    const stop = src.indexOf("deps.stopRetainedStack(sessionId)");
    const destroy = src.indexOf("deps.containerManager?.destroy(sessionId)");
    expect(stop).toBeGreaterThan(-1);
    expect(destroy).toBeGreaterThan(stop);
  });
});
