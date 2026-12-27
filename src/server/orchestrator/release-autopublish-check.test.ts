import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { GitManager } from "../shared/git.js";
import { initGlobalGitConfig, setGitIdentity } from "./git-config.js";
import { workflowAutoPublishesOnMerge, assessMergeAutoPublish } from "./release-autopublish-check.js";

const MERGE_TRIGGERED = `name: Release
on:
  push:
    branches:
      - stable
    tags:
      - 'v*'
jobs:
  publish: {}
`;

const TAG_ONLY = `name: Release
on:
  push:
    tags:
      - 'v*'
jobs:
  publish: {}
`;

describe("workflowAutoPublishesOnMerge (pure)", () => {
  it("true for the merge-triggered workflow on its branch", () => {
    expect(workflowAutoPublishesOnMerge(MERGE_TRIGGERED, "stable")).toBe(true);
  });

  it("false for the legacy tag-only workflow (the real bug)", () => {
    expect(workflowAutoPublishesOnMerge(TAG_ONLY, "stable")).toBe(false);
  });

  it("false for a missing file (cold/new repo)", () => {
    expect(workflowAutoPublishesOnMerge(null, "stable")).toBe(false);
  });

  it("false for unparseable YAML", () => {
    expect(workflowAutoPublishesOnMerge(": : not yaml : :\n  - [", "stable")).toBe(false);
  });

  it("false when the branch isn't in the push branches list", () => {
    expect(workflowAutoPublishesOnMerge(MERGE_TRIGGERED, "main")).toBe(false);
  });

  it("matches a wildcard branch pattern (release/*)", () => {
    const wf = "on:\n  push:\n    branches: ['release/*']\njobs: {}\n";
    expect(workflowAutoPublishesOnMerge(wf, "release/1.0.0")).toBe(true);
    expect(workflowAutoPublishesOnMerge(wf, "release/1.0.0/extra")).toBe(false);
  });

  it("matches a `**` pattern across slashes", () => {
    const wf = "on:\n  push:\n    branches: ['release/**']\njobs: {}\n";
    expect(workflowAutoPublishesOnMerge(wf, "release/1.0.0/extra")).toBe(true);
  });

  it("honors a ! pattern that excludes the branch", () => {
    const wf = "on:\n  push:\n    branches: ['**', '!stable', '!release/[0-9]+']\njobs: {}\n";
    expect(workflowAutoPublishesOnMerge(wf, "stable")).toBe(false);
    expect(workflowAutoPublishesOnMerge(wf, "release/12")).toBe(false);
    expect(workflowAutoPublishesOnMerge(wf, "main")).toBe(true);
  });

  it("honors branches-ignore", () => {
    const wf = "on:\n  push:\n    branches-ignore: ['dev']\njobs: {}\n";
    expect(workflowAutoPublishesOnMerge(wf, "stable")).toBe(true);
    expect(workflowAutoPublishesOnMerge(wf, "dev")).toBe(false);
  });

  it("treats bare `on: push` (no filters) as firing on every branch", () => {
    expect(workflowAutoPublishesOnMerge("on: push\njobs: {}\n", "stable")).toBe(true);
    expect(workflowAutoPublishesOnMerge("on: [push, pull_request]\njobs: {}\n", "stable")).toBe(true);
  });

  it("treats `push:` with an empty body as firing on every branch", () => {
    expect(workflowAutoPublishesOnMerge("on:\n  push:\njobs: {}\n", "stable")).toBe(true);
  });

  it("false when there's no push trigger at all", () => {
    expect(workflowAutoPublishesOnMerge("on:\n  pull_request:\njobs: {}\n", "stable")).toBe(false);
  });
});

describe("assessMergeAutoPublish (git-backed)", () => {
  let tmpDir: string;
  let bareDir: string;
  let workDir: string;
  let origGitConfigGlobal: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-autopublish-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    initGlobalGitConfig(tmpDir);
    setGitIdentity("Test", "test@test.com");
    bareDir = path.join(tmpDir, "origin.git");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(workDir, { recursive: true });
    execFileSync("git", ["init", "--bare", "--initial-branch=main", bareDir]);
  });

  afterEach(() => {
    if (origGitConfigGlobal !== undefined) process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    else delete process.env.GIT_CONFIG_GLOBAL;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function setup(opts: {
    mainWorkflow?: string;
    stableWorkflow?: string;
    bootstrapStableFromMain?: boolean;
  }): Promise<GitManager> {
    const git = new GitManager(workDir);
    await git.init();
    const wfDir = path.join(workDir, ".github", "workflows");
    fs.mkdirSync(wfDir, { recursive: true });
    if (opts.mainWorkflow) fs.writeFileSync(path.join(wfDir, "release.yml"), opts.mainWorkflow);
    fs.writeFileSync(path.join(workDir, "package.json"), '{"version":"1.0.0"}\n');
    await git.autoCommit("main commit");
    await git.addRemote("origin", bareDir);
    await git.push("origin", "main");

    if (opts.bootstrapStableFromMain) {
      await git.createBranchFrom("stable", "origin/main");
    } else {
      await git.createBranchFrom("stable", "origin/main");
      if (opts.stableWorkflow !== undefined) {
        fs.writeFileSync(path.join(wfDir, "release.yml"), opts.stableWorkflow);
        await git.autoCommit("stable workflow");
      } else if (opts.mainWorkflow) {
        fs.rmSync(path.join(wfDir, "release.yml"));
        await git.autoCommit("drop workflow on stable");
      }
    }
    await git.push("origin", "stable");
    await git.fetch("origin");
    return git;
  }

  it("no warning when the maintenance branch carries the merge-triggered workflow", async () => {
    const git = await setup({ mainWorkflow: MERGE_TRIGGERED, stableWorkflow: MERGE_TRIGGERED });
    const warning = await assessMergeAutoPublish(git, "stable");
    expect(warning).toBeNull();
  });

  it("says to correct a branch filter that leaves the maintenance branch out, where the release takes it from", async () => {
    const filtered = "on:\n  push:\n    branches: ['**', '!stable']\njobs: {}\n";
    const git = await setup({ mainWorkflow: MERGE_TRIGGERED, stableWorkflow: filtered });
    expect(await assessMergeAutoPublish(git, "stable")).toContain("correct the filter in the workflow that the release brings");
  });

  it("warns when the maintenance branch still has the legacy tag-only workflow", async () => {
    const git = await setup({ mainWorkflow: MERGE_TRIGGERED, stableWorkflow: TAG_ONLY });
    const warning = await assessMergeAutoPublish(git, "stable");
    expect(warning).toContain("will NOT auto-publish");
    expect(warning).toContain("legacy tag-triggered workflow");
  });

  it("warns when the maintenance branch has no workflow at all", async () => {
    const git = await setup({ mainWorkflow: undefined, stableWorkflow: undefined });
    const warning = await assessMergeAutoPublish(git, "stable");
    expect(warning).toContain("has no `.github/workflows/release.yml`");
    expect(warning).toContain("--bootstrap");
    expect(warning).not.toMatch(/push a `v/);
  });

  it.each([
    { ships: MERGE_TRIGGERED, stable: TAG_ONLY, warns: false },
    { ships: TAG_ONLY, stable: MERGE_TRIGGERED, warns: true },
  ])("judges the workflow that a prepared release brings, not the branch's current one (warns: $warns)", async ({ ships, stable, warns }) => {
    const git = await setup({ mainWorkflow: ships, stableWorkflow: stable });
    await git.createBranchFrom("release/1.1.0", "origin/main");
    const warning = await assessMergeAutoPublish(git, "stable", "release/1.1.0");
    if (warns) {
      expect(warning).toContain("that this release ships has no `push` trigger for `stable`");
      expect(warning).toContain("a `--pick` release also picks the commit");
    } else expect(warning).toBeNull();
  });

  it("cold-start: a branch bootstrapped off main's merge-triggered workflow auto-publishes", async () => {
    const git = await setup({ mainWorkflow: MERGE_TRIGGERED, bootstrapStableFromMain: true });
    const warning = await assessMergeAutoPublish(git, "stable");
    expect(warning).toBeNull();
  });
});
