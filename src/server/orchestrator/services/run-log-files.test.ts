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
    const save = runLogSaver(workspace);

    expect(save(job(10, "build / linux"), "first")).toBe("/session-state/run-logs/build___linux-10.log");
    save(job(11, "test"), "second");
    save(job(10, "build / linux"), "again");

    const dir = path.join(sessionSharedStateDir(sessionStateDirForWorkspace(workspace)), "run-logs");
    expect(fs.readdirSync(dir).sort()).toEqual(["build___linux-10.log", "test-11.log"]);
    expect(fs.readFileSync(path.join(dir, "build___linux-10.log"), "utf8")).toBe("again");
  });
});
