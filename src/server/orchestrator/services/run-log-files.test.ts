import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runLogSaver } from "./run-log-files.js";
import { sessionSharedStateDir, sessionStateDirForWorkspace } from "../session-state-dir.js";
import type { WorkflowJobSummary } from "../github-auth-actions.js";

const job = (databaseId: number, name: string): WorkflowJobSummary =>
  ({ databaseId, name, status: "completed", conclusion: "failure", url: "", startedAt: null, completedAt: null });

let root: string;
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("runLogSaver", () => {
  it("writes the whole log on the state mount and keeps other jobs' logs", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "run-logs-"));
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    const save = runLogSaver(workspace, { containerPaths: true });

    expect(save(job(10, "build / linux"), "first")).toBe("/session-state/run-logs/build___linux-10.log");
    save(job(11, "test"), "second");
    save(job(10, "build / linux"), "again");

    const dir = path.join(sessionSharedStateDir(sessionStateDirForWorkspace(workspace)), "run-logs");
    expect(fs.readdirSync(dir).sort()).toEqual(["build___linux-10.log", "test-11.log"]);
    expect(fs.readFileSync(path.join(dir, "build___linux-10.log"), "utf8")).toBe("again");
  });

  it("keeps a long job name within a file name", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "run-logs-"));
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    const saved = runLogSaver(workspace, { containerPaths: true })(job(12, "matrix ".repeat(80)), "x");
    expect(path.basename(saved)).toBe(`${"matrix_".repeat(15).slice(0, 100)}-12.log`);
  });

  it("names the host path in local mode, where there is no container", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "run-logs-"));
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    const saved = runLogSaver(workspace, { containerPaths: false })(job(13, "build"), "local");
    expect(fs.readFileSync(saved, "utf8")).toBe("local");
  });

  it("does not write through a link the session put in place of the directory", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "run-logs-"));
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    const shared = sessionSharedStateDir(sessionStateDirForWorkspace(workspace));
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(shared, { recursive: true });
    fs.symlinkSync(elsewhere, path.join(shared, "run-logs"));
    expect(() => runLogSaver(workspace, { containerPaths: true })(job(14, "build"), "x")).toThrow();
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });
});
