import { describe, it, expect } from "vitest";
import { viewWorkflowRun } from "./github.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { GitManager } from "../../shared/git.js";
import type { JobLogResult } from "../github-auth-checks.js";

function manager(logs: Record<number, JobLogResult>): GitHubAuthManager {
  return {
    authenticated: true,
    getWorkflowRun: async () => ({ databaseId: 1, status: "completed", conclusion: "failure" }),
    listWorkflowRunJobs: async () => [
      { databaseId: 10, name: "build", status: "completed", conclusion: "failure" },
      { databaseId: 11, name: "test", status: "completed", conclusion: "failure" },
    ],
    readJobLog: async (_o: string, _r: string, id: number) => logs[id],
  } as unknown as GitHubAuthManager;
}

const view = (logs: Record<number, JobLogResult>) =>
  viewWorkflowRun({ getRemotes: async () => [] } as unknown as GitManager, manager(logs), {
    runId: 1,
    logFailed: true,
    remoteUrl: "https://github.com/owner/repo.git",
  });

describe("viewWorkflowRun logs", () => {
  it("says why a job has no log instead of printing an empty section", async () => {
    const result = await view({
      10: { ok: false, reason: "GitHub has no log available for this job (HTTP 404: Not Found)" },
      11: { ok: true, text: "ok\n" },
    });
    expect(result?.logs).toBe([
      "===== build (failure) =====",
      "(no log: GitHub has no log available for this job (HTTP 404: Not Found))",
      "",
      "===== test (failure) =====",
      "ok",
    ].join("\n"));
  });

  it("says when only the end of a long log is shown", async () => {
    const text = `${Array.from({ length: 250 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;
    const result = await view({ 10: { ok: true, text }, 11: { ok: true, text: "short" } });
    const build = result?.logs.split("\n\n")[0] ?? "";
    expect(build.split("\n").slice(0, 3)).toEqual([
      "===== build (failure) =====",
      "… (the last 200 of 250 lines)",
      "line 51",
    ]);
    expect(build.endsWith("line 250")).toBe(true);
  });

  it("keeps the end of a log and every header's body under the size cap", async () => {
    const wide = (tag: string) =>
      `${Array.from({ length: 200 }, (_, i) => `${tag} ${i} ${"x".repeat(240)}`).join("\n")}\nError: ${tag} failed`;
    const result = await view({ 10: { ok: true, text: wide("build") }, 11: { ok: true, text: wide("test") } });
    const logs = result?.logs ?? "";
    expect(logs.length).toBeLessThanOrEqual(50_000);
    expect(logs).toContain("Error: build failed");
    expect(logs).not.toMatch(/=====\n?$/);
    expect(logs).toMatch(/Error: test failed$|more job\(s\) not shown\)$/);
  });

  it("stays under the size cap when a first log alone fills it", async () => {
    const result = await view({ 10: { ok: true, text: `${"x".repeat(60_000)}\nError: build failed` }, 11: { ok: true, text: "short" } });
    const logs = result?.logs ?? "";
    expect(logs.length).toBeLessThanOrEqual(50_000);
    expect(logs).toContain("Error: build failed");
    expect(logs.endsWith("… (log output truncated: 1 more job(s) not shown)")).toBe(true);
  });
});
