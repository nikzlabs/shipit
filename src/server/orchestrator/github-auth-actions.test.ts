import { afterEach, describe, expect, it, vi } from "vitest";
import { getWorkflowRun, listWorkflowRunJobs } from "./github-auth-actions.js";

const RUN = {
  id: 1, name: "CI", run_number: 7, workflow_id: 3, head_branch: "main", head_sha: "abc", event: "push",
  status: "completed", conclusion: "failure", created_at: "", updated_at: "", html_url: "", run_attempt: 2,
};

function stub(body: unknown): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const pathOf = (mock: ReturnType<typeof vi.fn>) => new URL(String(mock.mock.calls[0][0])).pathname;

afterEach(() => vi.unstubAllGlobals());

describe("workflow run attempts", () => {
  it("reads the latest attempt and reports its number", async () => {
    const fetchMock = stub(RUN);
    expect((await getWorkflowRun("t", "o", "r", 1))?.attempt).toBe(2);
    expect(pathOf(fetchMock)).toBe("/repos/o/r/actions/runs/1");
  });

  it("reads an earlier attempt of the run", async () => {
    const fetchMock = stub({ ...RUN, run_attempt: 1 });
    expect((await getWorkflowRun("t", "o", "r", 1, 1))?.attempt).toBe(1);
    expect(pathOf(fetchMock)).toBe("/repos/o/r/actions/runs/1/attempts/1");
  });

  it("lists the jobs of an earlier attempt", async () => {
    const fetchMock = stub({ jobs: [] });
    await listWorkflowRunJobs("t", "o", "r", 1, 1);
    expect(pathOf(fetchMock)).toBe("/repos/o/r/actions/runs/1/attempts/1/jobs");
  });
});
