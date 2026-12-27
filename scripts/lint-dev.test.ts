import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..");

it("lint:dev --list lints nothing in a clone without main", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-dev-"));
  try {
    fs.mkdirSync(path.join(dir, "scripts"));
    for (const file of ["lint-dev.ts", "changed-files.ts"]) {
      fs.copyFileSync(path.join(repoRoot, "scripts", file), path.join(dir, "scripts", file));
    }
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module", scripts: { lint: "echo FULL LINT RAN" } }));
    execFileSync("git", ["init", "-q", "-b", "feature"], { cwd: dir });
    const run = (...args: string[]) =>
      spawnSync(path.join(repoRoot, "node_modules/.bin/tsx"), ["scripts/lint-dev.ts", ...args], { cwd: dir, encoding: "utf8" });

    expect(run().stdout).toContain("FULL LINT RAN");
    const listed = run("--list");
    expect(listed.status).toBe(0);
    expect(listed.stdout).not.toContain("FULL LINT RAN");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
