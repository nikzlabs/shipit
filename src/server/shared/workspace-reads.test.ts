import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeDepsHash, hasInstallLifecycleScript } from "./deps-hash.js";
import { FIFO_WAIT_MS, msWithFifoAt } from "./fifo-test-helpers.js";
import { ensureGitExcluded, ensureGitExcludedBlock } from "./git.js";
import { readNodePin } from "./node-pin.js";
import { isPnpmRepo } from "./pnpm-repo.js";
import { resolveShipitConfig } from "./shipit-config.js";
import { scanSkillsDir } from "./skill-scan.js";

/** The orchestrator reads these from a checkout that a session can write to. */
describe("reads of a session's checkout", () => {
  let base: string;
  let checkout: string;

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    base = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-reads-"));
    checkout = path.join(base, "checkout");
    fs.mkdirSync(path.join(checkout, ".git", "info"), { recursive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it.each<[string, () => unknown]>([
    ["shipit.yaml", () => resolveShipitConfig(checkout)],
    [".nvmrc", () => readNodePin(checkout)],
    ["package.json", () => [readNodePin(checkout), isPnpmRepo(checkout), hasInstallLifecycleScript(checkout)]],
    ["package-lock.json", () => computeDepsHash(checkout, ["package-lock.json"])],
    [".git/info/exclude", () => [ensureGitExcluded(checkout, ["x"]), ensureGitExcludedBlock(checkout, "b", ["x"])]],
  ])("do not wait on %s when it is not a regular file", async (name, read) => {
    expect(await msWithFifoAt(path.join(checkout, name), read)).toBeLessThan(FIFO_WAIT_MS);
  });

  it("do not wait on a skill file that is not a regular file", async () => {
    fs.mkdirSync(path.join(checkout, "skills", "s"), { recursive: true });
    execFileSync("mkfifo", [path.join(checkout, "skills", "s", "SKILL.md")]);
    await expect(scanSkillsDir(path.join(checkout, "skills"), "project")).resolves.toBeDefined();
  });

  it("stay inside the checkout, and follow a link that does", () => {
    fs.writeFileSync(path.join(base, "outside"), "24\n");
    fs.symlinkSync("../outside", path.join(checkout, ".nvmrc"));
    expect(readNodePin(checkout)).toBeNull();
    fs.rmSync(path.join(checkout, ".nvmrc"));
    fs.writeFileSync(path.join(checkout, "node-version"), "24\n");
    fs.symlinkSync("node-version", path.join(checkout, ".nvmrc"));
    expect(readNodePin(checkout)?.raw).toBe("24");
  });

  it("leave a file outside the checkout unchanged", () => {
    const outside = path.join(base, "outside");
    fs.writeFileSync(outside, "mine");
    fs.symlinkSync("../../../outside", path.join(checkout, ".git", "info", "exclude"));
    expect(ensureGitExcluded(checkout, ["x"])).toBe(false);
    expect(ensureGitExcludedBlock(checkout, "b", ["x"])).toBe(false);
    expect(fs.readFileSync(outside, "utf8")).toBe("mine");
  });
});
