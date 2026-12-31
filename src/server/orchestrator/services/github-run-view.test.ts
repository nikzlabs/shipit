import { describe, it, expect } from "vitest";
import { viewWorkflowRun } from "./github.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { GitManager } from "../../shared/git.js";
import type { JobLogResult } from "../github-auth-checks.js";

function manager(logs: Record<number, JobLogResult>, calls: unknown[][] = [], jobCount = 2): GitHubAuthManager {
  return {
    authenticated: true,
    getWorkflowRun: async (...args: unknown[]) => {
      calls.push(["run", ...args]);
      return { databaseId: 1, status: "completed", conclusion: "failure" };
    },
    listWorkflowRunJobs: async (...args: unknown[]) => {
      calls.push(["jobs", ...args]);
      return [
        { databaseId: 10, name: "build", status: "completed", conclusion: "failure" },
        { databaseId: 11, name: "test", status: "completed", conclusion: "failure" },
        { databaseId: 12, name: "lint", status: "completed", conclusion: "failure" },
      ].slice(0, jobCount);
    },
    readJobLog: async (_o: string, _r: string, id: number) => {
      calls.push(["log", id]);
      return logs[id];
    },
  } as unknown as GitHubAuthManager;
}

const view = (
  logs: Record<number, JobLogResult>,
  extra: Partial<Parameters<typeof viewWorkflowRun>[2]> = {},
  calls: unknown[][] = [],
  jobCount = 2,
) =>
  viewWorkflowRun({ getRemotes: async () => [] } as unknown as GitManager, manager(logs, calls, jobCount), {
    runId: 1,
    logFailed: true,
    remoteUrl: "https://github.com/owner/repo.git",
    ...extra,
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

  it("reads the attempt it is asked for", async () => {
    const calls: unknown[][] = [];
    await view({ 10: { ok: true, text: "a" }, 11: { ok: true, text: "b" } }, { attempt: 2 }, calls);
    expect(calls.slice(0, 2)).toEqual([["run", "owner", "repo", 1, 2], ["jobs", "owner", "repo", 1, 2]]);
  });

  it("names where each whole log was saved", async () => {
    const saved: string[] = [];
    const result = await view(
      { 10: { ok: true, text: "one\ntwo\n" }, 11: { ok: false, reason: "GitHub returned an empty log for this job" } },
      { saveLog: (job, text) => { saved.push(text); return `/session-state/run-logs/${job.name}-${job.databaseId}.log`; } },
    );
    expect(saved).toEqual(["one\ntwo\n"]);
    expect(result?.logs.split("\n").slice(0, 2)).toEqual([
      "===== build (failure) =====",
      "(whole log, 2 lines: /session-state/run-logs/build-10.log)",
    ]);
  });

  it("still shows the log when it cannot be saved", async () => {
    const result = await view(
      { 10: { ok: true, text: "boom" }, 11: { ok: true, text: "ok" } },
      { saveLog: () => { throw new Error("disk full"); } },
    );
    expect(result?.logs).toContain("(the whole log could not be saved: disk full)\nboom");
  });

  it("does not download a job that the size cap leaves out", async () => {
    const calls: unknown[][] = [];
    const big = { ok: true as const, text: "x".repeat(60_000) };
    const result = await view({ 10: big, 11: big, 12: big }, {}, calls, 3);
    expect(calls.filter(([kind]) => kind === "log")).toEqual([["log", 10]]);
    expect(result?.logs.endsWith("2 more job(s) not shown)")).toBe(true);
  });

  it("stays under the size cap with the longest saved-log line", async () => {
    const result = await view(
      { 10: { ok: true, text: "x".repeat(60_000) }, 11: { ok: true, text: "y".repeat(60_000) } },
      { saveLog: () => { throw new Error("e".repeat(1_000)); } },
    );
    expect(result?.logs.length).toBeLessThanOrEqual(50_000);
  });

  it("never prints a cut path", async () => {
    const result = await view(
      { 10: { ok: true, text: "boom" }, 11: { ok: true, text: "ok" } },
      { saveLog: () => `/${"d".repeat(2_000)}.log` },
    );
    expect(result?.logs).toContain("(the whole log was saved, but its path is too long to print)\nboom");
  });
});
