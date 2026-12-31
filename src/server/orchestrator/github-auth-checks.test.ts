import { describe, it, expect, vi, afterEach } from "vitest";
import { getCheckStatus, readJobLog } from "./github-auth-checks.js";

interface Check { status: string; conclusion: string | null }
const PASSED: Check = { status: "completed", conclusion: "success" };

function mockGitHub(opts: { checks?: Check[]; statuses?: string[]; failPage?: number; failPath?: string; failStatus?: number; failHeaders?: Record<string, string> }) {
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const perPage = Number(url.searchParams.get("per_page") ?? 30);
    const page = Number(url.searchParams.get("page") ?? 1);
    if (opts.failPath && url.pathname.endsWith(opts.failPath)) {
      return new Response("{}", { status: opts.failStatus ?? 502, headers: opts.failHeaders ?? {} });
    }
    if (page === opts.failPage) return new Response("{}", { status: 502 });
    const slice = <T>(all: T[]): T[] => all.slice((page - 1) * perPage, page * perPage);
    const body = url.pathname.endsWith("/check-runs")
      ? { total_count: opts.checks?.length ?? 0, check_runs: slice(opts.checks ?? []) }
      : { statuses: slice((opts.statuses ?? []).map((state) => ({ state }))) };
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const read = () => getCheckStatus("token", "owner", "repo", "sha");

afterEach(() => vi.unstubAllGlobals());

describe("getCheckStatus", () => {
  it("asks for the whole branch name when it has a # in it", async () => {
    const fetchMock = mockGitHub({ checks: [PASSED] });
    await getCheckStatus("token", "owner", "repo", "fix#123");
    const paths = fetchMock.mock.calls.map(([input]) => new URL(input instanceof Request ? input.url : input).pathname);
    expect(paths).toEqual([
      "/repos/owner/repo/commits/fix%23123/status",
      "/repos/owner/repo/commits/fix%23123/check-runs",
    ]);
  });

  it("counts a check run that fails on a later page", async () => {
    mockGitHub({ checks: [...Array<Check>(130).fill(PASSED), { status: "completed", conclusion: "failure" }] });
    expect(await read()).toEqual({ state: "failure", total: 131, passed: 130, failed: 1, pending: 0 });
  });

  it("counts a commit status on a later page", async () => {
    mockGitHub({ statuses: [...Array<string>(100).fill("success"), "pending"] });
    expect(await read()).toMatchObject({ state: "pending", total: 101 });
  });

  it("does not report success when a later page cannot be read", async () => {
    mockGitHub({ checks: Array<Check>(130).fill(PASSED), failPage: 2 });
    expect((await read()).state).toBe("pending");
  });

  it("does not report success when one of the two lists cannot be read", async () => {
    mockGitHub({ statuses: ["success"], failPath: "/check-runs" });
    expect((await read()).state).toBe("pending");
  });

  it("goes by the readable list when the token may not read the other", async () => {
    mockGitHub({ statuses: ["success"], failPath: "/check-runs", failStatus: 403 });
    expect((await read()).state).toBe("success");

    mockGitHub({
      statuses: ["success"], failPath: "/check-runs", failStatus: 403, failHeaders: { "x-ratelimit-remaining": "0" },
    });
    expect((await read()).state).toBe("pending");
  });

  it("makes one request per list when one page holds everything", async () => {
    const fetchMock = mockGitHub({ checks: [PASSED], statuses: ["success"] });
    expect(await read()).toMatchObject({ state: "success", total: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("readJobLog", () => {
  const readLog = () => readJobLog("token", "owner", "repo", 7);

  it("returns the text of a log", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("line 1\nline 2\n", { status: 200 })));
    expect(await readLog()).toEqual({ ok: true, text: "line 1\nline 2\n" });
  });

  it("says that GitHub has no log when it answers 404", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 })));
    expect(await readLog()).toEqual({ ok: false, reason: "GitHub has no log available for this job (HTTP 404: Not Found)" });
  });

  it("names the status of any other refusal", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<Error/>", { status: 500, statusText: "Server Error" })));
    const result = await readLog();
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain("HTTP 500");
  });

  it("does not blame GitHub for an error from the storage it redirects to", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      const res = new Response("<Error><Code>ServerBusy</Code></Error>", { status: 503 });
      Object.defineProperty(res, "redirected", { value: true });
      return res;
    }));
    expect(await readLog()).toEqual({ ok: false, reason: "the log download failed (HTTP 503)" });
  });

  it("says when the log stops part-way through", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([108, 105, 110, 101]));
        controller.error(new Error("terminated"));
      },
    }), { status: 200 })));
    expect(await readLog()).toEqual({ ok: false, reason: "the log could not be read to the end: terminated" });
  });

  it("tells an empty log from a missing one", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("\n", { status: 200 })));
    expect(await readLog()).toEqual({ ok: false, reason: "GitHub returned an empty log for this job" });
  });

  it("names a network failure and its cause", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: new Error("Body Timeout Error") });
    }));
    expect(await readLog()).toEqual({
      ok: false,
      reason: "the request to GitHub failed: fetch failed (Body Timeout Error)",
    });
  });
});
