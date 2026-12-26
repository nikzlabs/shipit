import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useRepoStore } from "./repo-store.js";
import type { RepoInfo } from "../../server/shared/types.js";

const url = "https://github.com/owner/repo.git";
const row = (patch: Partial<RepoInfo>): RepoInfo => ({ url, status: "cloning", addedAt: "", lastUsedAt: "", ...patch });
const failed = row({ status: "failed", cloneError: "No access." });

function stubAdd(beforeAnswer: () => void) {
  vi.stubGlobal("fetch", vi.fn(async () => {
    beforeAnswer();
    return { ok: true, json: async () => ({ repo: row({}) }) } as Response;
  }));
}

beforeEach(() => useRepoStore.setState({ repos: [failed] }));
afterEach(() => {
  useRepoStore.setState({ repos: [] });
  vi.unstubAllGlobals();
});

describe("addRepo on a repository whose clone failed", () => {
  it("shows the retry as cloning", async () => {
    stubAdd(() => {});
    await useRepoStore.getState().addRepo(url);
    expect(useRepoStore.getState().repos).toEqual([row({})]);
  });

  it("keeps a failure that arrived before the answer", async () => {
    stubAdd(() => useRepoStore.getState().setRepos([failed]));
    await useRepoStore.getState().addRepo(url);
    expect(useRepoStore.getState().repos).toEqual([failed]);
  });

  it("does not bring back a repository that another tab removed before the answer", async () => {
    stubAdd(() => useRepoStore.getState().setRepos([]));
    await useRepoStore.getState().addRepo(url);
    expect(useRepoStore.getState().repos).toEqual([]);
  });
});

describe("addRepo when the request fails", () => {
  it("rejects with the server's reason", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Not a valid repository URL" }, { status: 400 })));
    await expect(useRepoStore.getState().addRepo(url)).rejects.toThrow("Not a valid repository URL");
    expect(useRepoStore.getState().repos).toEqual([failed]);
  });

  it("rejects with the status when the answer gives no reason", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { status: 502 })));
    await expect(useRepoStore.getState().addRepo(url)).rejects.toThrow("HTTP 502");
  });
});
