import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dispatchAutoFix, fetchCIFailureLogs } from "./github-ci-fix.js";
import { sessionSharedStateDir, sessionStateDirForWorkspace } from "../session-state-dir.js";
import { TURN_COMPLETED } from "../turn-settlement.js";

describe("dispatchAutoFix (docs/329-user-steers-every-turn)", () => {
  it("dispatches an ordinary automatic turn of its own", () => {
    const handle = { admitted: "started" as const, settled: Promise.resolve(TURN_COMPLETED) };
    const dispatch = vi.fn(() => handle);

    expect(dispatchAutoFix({ dispatch }, "CI failed: lint")).toBe(handle);

    expect(dispatch).toHaveBeenCalledTimes(1);
    const [opts, admission] = dispatch.mock.calls[0] as unknown as [Record<string, unknown>, unknown];
    expect(opts).toMatchObject({ text: "CI failed: lint", automatic: true, ciAutoFix: true });
    // It waits for a running turn and is not steered into it.
    expect(admission).toEqual({ whenBusy: "queue" });
  });
});

describe("fetchCIFailureLogs", () => {
  it("writes the logs inside the session's shared state, whatever is at their place", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ci-logs-"));
    try {
      const workspace = path.join(base, "session", "workspace");
      const shared = sessionSharedStateDir(sessionStateDirForWorkspace(workspace));
      const outside = path.join(base, "outside");
      fs.mkdirSync(outside);
      fs.mkdirSync(shared, { recursive: true });
      fs.symlinkSync(outside, path.join(shared, "ci-logs"));
      const github = { getCheckRunAnnotations: async () => [], getJobLogs: async () => "Error: boom" };

      const logs = await fetchCIFailureLogs(
        github as unknown as Parameters<typeof fetchCIFailureLogs>[0], "o", "r",
        [{ databaseId: 7, name: "lint", conclusion: "failure", title: "Lint" }], workspace,
      );

      expect(logs[0].logFilePath).toContain("lint-7.log");
      expect(fs.readdirSync(outside)).toEqual([]);
      expect(fs.readFileSync(path.join(shared, "ci-logs", "lint-7.log"), "utf8")).toContain("boom");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
