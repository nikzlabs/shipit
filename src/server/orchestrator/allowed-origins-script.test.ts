import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LIB = fileURLToPath(new URL("../../../deployment/lib/allowed-origins.sh", import.meta.url));

describe("deployment/lib/allowed-origins.sh", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "origins-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const origins = (explicit = "") => execFileSync("bash", ["-euo", "pipefail", "-c",
    `. "${LIB}"; shipit_export_allowed_origins; echo "\${SHIPIT_ALLOWED_ORIGINS:-}"`], {
    env: {
      PATH: process.env.PATH, SHIPIT_SETUP_CONF: path.join(dir, "setup.conf"), SHIPIT_HTTPS_STATE_DIR: dir,
      ...(explicit ? { SHIPIT_ALLOWED_ORIGINS: explicit } : {}),
    },
  }).toString().trim();
  const cloudflare = () => { fs.writeFileSync(path.join(dir, "setup.conf"), 'MODE="x"\nDOMAIN="shipit.example.com"\n'); };
  const tailnet = (port = 443) => { fs.writeFileSync(path.join(dir, "config"), `NAME=alice.team.dedyn.io\nZONE=team.dedyn.io\nPART=alice\nPORT=${port}\n`); };

  it("sets nothing on an install with neither", () => {
    expect(origins()).toBe("");
  });

  it("keeps the Cloudflare domain and an explicit setting as they were", () => {
    expect(origins("https://mine.example")).toBe("https://mine.example");
    cloudflare();
    expect(origins()).toBe("https://shipit.example.com");
    expect(origins("https://mine.example")).toBe("https://mine.example");
  });

  it("adds the tailnet name to whichever of them there is", () => {
    tailnet();
    expect(origins()).toBe("https://alice.team.dedyn.io");
    expect(origins("https://mine.example")).toBe("https://mine.example,https://alice.team.dedyn.io");
    cloudflare();
    expect(origins()).toBe("https://shipit.example.com,https://alice.team.dedyn.io");
    tailnet(8443);
    expect(origins()).toBe("https://shipit.example.com,https://alice.team.dedyn.io:8443");
  });
});
