import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { useRepoStore } from "./repo-store.js";
import type { RepoInfo } from "../../server/shared/types.js";

const URL = "https://github.com/acme/app.git";
const repo = (extra: Partial<RepoInfo> = {}): RepoInfo =>
  ({ url: URL, addedAt: "", lastUsedAt: "", status: "ready", ...extra });
const camera = () => useRepoStore.getState().repos[0].allowPreviewCamera;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => useRepoStore.getState().setRepos([repo({ allowPreviewCamera: true })]));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useRepoStore.getState().reset();
});

describe("setRepoPreviewMedia", () => {
  const save = (allow: boolean) => useRepoStore.getState().setRepoPreviewMedia(URL, { allowPreviewCamera: allow });

  it("shows a withdrawal without waiting for the server's event", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({})));
    await expect(save(false)).resolves.toBe(true);
    expect(camera()).toBe(false);
  });

  it("changes nothing when the server refuses or cannot be reached", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => json({}, 500)));
    await expect(save(false)).resolves.toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    await expect(save(false)).resolves.toBe(false);
    expect(camera()).toBe(true);
  });

  it("does not let a late answer to a grant undo a newer list", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      useRepoStore.getState().setRepos([repo({ allowPreviewCamera: false })]);
      return json({});
    }));
    await save(true);
    expect(camera()).toBe(false);
  });
});

describe("an older answer to another request", () => {
  const withdrawnMeanwhile = (body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => {
    useRepoStore.getState().setRepos([repo({ allowPreviewCamera: false })]);
    return json(body);
  }));

  it("does not bring back a permission when the repository is added again", async () => {
    withdrawnMeanwhile({ repo: repo({ allowPreviewCamera: true }) });
    await useRepoStore.getState().addRepo(URL);
    expect(camera()).toBe(false);
  });

  it("does not bring back a permission when the repository is trusted", async () => {
    withdrawnMeanwhile({ repo: repo({ allowPreviewCamera: true }) });
    await useRepoStore.getState().trustRepo(URL);
    expect(useRepoStore.getState().repos[0]).toMatchObject({ allowPreviewCamera: false, trusted: true });
  });
});

describe("another setting's failed write", () => {
  it("shows a failed withdrawal as still granted, also when a preview permission changed meanwhile", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    useRepoStore.getState().setRepos([repo({ allowDockerSocket: true })]);
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== "PATCH") {
        await useRepoStore.getState().setRepoPreviewMedia(URL, { allowPreviewCamera: true });
        return json({ repos: [repo({ allowDockerSocket: true, allowPreviewCamera: true })] });
      }
      if ((init.body as string).includes("allowDockerSocket")) throw new Error("offline");
      return json({});
    }));
    await useRepoStore.getState().setRepoAllowDockerSocket(URL, false);
    expect(useRepoStore.getState().repos[0].allowDockerSocket).toBe(true);
  });

  it("does not bring back a permission that was withdrawn meanwhile", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PATCH") throw new Error("offline");
      useRepoStore.getState().setRepos([repo({ allowPreviewCamera: false })]);
      return json({ repos: [repo({ allowPreviewCamera: true })] });
    }));
    await useRepoStore.getState().setRepoAllowDockerSocket(URL, true);
    expect(camera()).toBe(false);
  });

  it("restores only the order after a failed reorder", async () => {
    const other = { ...repo(), url: "https://github.com/acme/other.git" };
    useRepoStore.getState().setRepos([repo({ allowPreviewCamera: true }), other]);
    vi.stubGlobal("fetch", vi.fn(async () => {
      useRepoStore.getState().setRepos([other, repo({ allowPreviewCamera: false })]);
      return json({}, 500);
    }));
    await useRepoStore.getState().reorderRepos([other.url, URL]);
    expect(useRepoStore.getState().repos.map((r) => r.url)).toEqual([URL, other.url]);
    expect(camera()).toBe(false);
  });
});
