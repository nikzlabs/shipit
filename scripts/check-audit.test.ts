import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..");

it("matches an allowlisted advisory whatever the case of its id", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-audit-"));
  try {
    fs.mkdirSync(path.join(dir, "scripts"));
    fs.copyFileSync(path.join(repoRoot, "scripts/check-audit.ts"), path.join(dir, "scripts/check-audit.ts"));
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
    fs.writeFileSync(
      path.join(dir, ".audit-allowlist.json"),
      JSON.stringify([{ advisory: "ghsa-ABCD-efgh-ijkl", reason: "no fix yet", expires: "2999-01-01" }]),
    );
    const advisory = {
      source: 1, name: "pkg", title: "T", severity: "high", url: "https://github.com/advisories/GHSA-abcd-EFGH-ijkl",
    };
    const report = { vulnerabilities: { pkg: { name: "pkg", severity: "high", isDirect: false, via: [advisory], fixAvailable: false } } };
    fs.writeFileSync(path.join(dir, "npm"), `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(report)}\nEOF\n`, { mode: 0o755 });

    const r = spawnSync(path.join(repoRoot, "node_modules/.bin/tsx"), ["scripts/check-audit.ts"], {
      cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
    });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("[allowed] GHSA-abcd-efgh-ijkl");
    expect(r.stdout).not.toContain("[stale]");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
