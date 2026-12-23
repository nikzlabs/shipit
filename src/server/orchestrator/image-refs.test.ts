import { describe, expect, it } from "vitest";
import { buildContextName, canonicalName, familiarName, parseImageRef } from "./image-refs.js";

const DIGEST = `sha256:${"a".repeat(64)}`;

describe("parseImageRef", () => {
  it.each([
    ["node", "docker.io/library/node:latest", "node:latest"],
    ["node:24-slim", "docker.io/library/node:24-slim", "node:24-slim"],
    ["docker.io/node:24", "docker.io/library/node:24", "node:24"],
    ["index.docker.io/library/node", "docker.io/library/node:latest", "node:latest"],
    ["acme/web", "docker.io/acme/web:latest", "acme/web:latest"],
    ["ghcr.io/acme/web:v1", "ghcr.io/acme/web:v1", "ghcr.io/acme/web:v1"],
    ["localhost/web", "localhost/web:latest", "localhost/web:latest"],
    ["localhost:5000/web:v1", "localhost:5000/web:v1", "localhost:5000/web:v1"],
    [`node:24@${DIGEST}`, `docker.io/library/node@${DIGEST}`, `node@${DIGEST}`],
    // Hexadecimal, but a name to every reader that asks for one.
    ["abc123", "docker.io/library/abc123:latest", "abc123:latest"],
  ])("reads %s", (raw, canonical, familiar) => {
    const ref = parseImageRef(raw)!;
    expect(canonicalName(ref)).toBe(canonical);
    expect(familiarName(ref)).toBe(familiar);
  });

  it.each(["", "Node", "a".repeat(64), `${"a".repeat(64)}:tag`, DIGEST, "node:", "node:a b", "node@sha256:abc", "a//b", "-a", "[::1]:5000/web"])(
    "does not take %j for a name", (raw) => { expect(parseImageRef(raw)).toBeUndefined(); },
  );

  it("names a build context as BuildKit looks it up", () => {
    expect(buildContextName(parseImageRef("docker.io/library/base")!)).toBe("base");
    expect(buildContextName(parseImageRef("base:dev")!)).toBe("base:dev");
  });
});
