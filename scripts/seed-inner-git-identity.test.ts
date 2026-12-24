import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { seedGitIdentity, SEED_IDENTITY } from "./seed-inner-git-identity.js";

function fakeFetch(posts: unknown[], identity: { name: string; email: string } | undefined): typeof globalThis.fetch {
  return (async (_url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "POST") posts.push(JSON.parse(init.body ?? "{}"));
    return new Response(JSON.stringify({ settings: { gitIdentity: identity } }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
}

describe("seedGitIdentity", () => {
  it("sets an identity when none exists, so turns can commit without GitHub", async () => {
    const posts: unknown[] = [];
    expect(await seedGitIdentity({ fetchImpl: fakeFetch(posts, { name: "", email: "" }), env: {} })).toBe("seeded");
    expect(posts).toEqual([SEED_IDENTITY]);
  });

  it("writes nothing when the current identity cannot be read", async () => {
    const posts: unknown[] = [];
    expect(await seedGitIdentity({ fetchImpl: fakeFetch(posts, undefined), env: {} })).toBe("skipped");
    expect(posts).toEqual([]);
  });

  it("leaves a GitHub-supplied identity alone", async () => {
    const posts: unknown[] = [];
    const fetchImpl = fakeFetch(posts, { name: "Octo", email: "o@example.com" });
    expect(await seedGitIdentity({ fetchImpl, env: {} })).toBe("already-set");
    expect(posts).toEqual([]);
  });
});

describe("the dogfood services", () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { services } = parse(readFileSync(path.join(root, "docker-compose.yml"), "utf8")) as {
    services: Record<string, { environment?: Record<string, string> }>;
  };

  it("skip the first-run GitHub step in dev and keep it in onboarding", () => {
    expect(services.dev.environment?.SKIP_GITHUB_ONBOARDING).toBe("1");
    expect(services.onboarding.environment?.SKIP_GITHUB_ONBOARDING).toBeUndefined();
  });
});
