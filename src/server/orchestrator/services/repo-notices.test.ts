import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseManager } from "../../shared/database.js";
import type { RepoNotice } from "../../shared/types.js";
import type { ApiDeps } from "../api-routes.js";
import { registerSessionReposRoutes } from "../api-routes-session-repos.js";
import { RepoStore } from "../repo-store.js";
import { RepoNoticeReporter } from "./repo-notices.js";

const REPO = "https://github.com/example/game.git";

const notice = (problem: string, detail = "why"): RepoNotice => ({
  source: "lfs-cache", problem, title: "It fails", detail, fix: "Do this",
});

describe("repository notices", () => {
  let dir: string;
  let db: DatabaseManager;
  let store: RepoStore;
  let broadcast: ReturnType<typeof vi.fn<(event: string, data: unknown) => void>>;
  let reporter: RepoNoticeReporter;
  const shown = (): string[] => (store.get(REPO)?.notices ?? []).map((n) => n.problem);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-notices-"));
    db = new DatabaseManager(path.join(dir, "test.db"));
    store = new RepoStore(db);
    store.add(REPO);
    broadcast = vi.fn();
    reporter = new RepoNoticeReporter(store, broadcast);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("waits for the same problem a second time, then stays one notice", () => {
    reporter.failed(REPO, notice("a"));
    expect(shown()).toEqual([]);
    for (let i = 0; i < 4; i++) reporter.failed(REPO, notice("a"));
    expect(shown()).toEqual(["a"]);
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it("does not add up two different problems, or failures around a success", () => {
    reporter.failed(REPO, notice("a"));
    reporter.failed(REPO, notice("b"));
    reporter.resolved(REPO, "lfs-cache");
    reporter.failed(REPO, notice("b"));
    expect(shown()).toEqual([]);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it("clears on success, and tells the viewers", () => {
    reporter.failed(REPO, notice("a"));
    reporter.failed(REPO, notice("a"));
    reporter.resolved(REPO, "lfs-cache");
    expect(shown()).toEqual([]);
    expect(broadcast).toHaveBeenCalledTimes(2);
  });

  it("is still there after a restart, with its dismissal", () => {
    reporter.failed(REPO, notice("a"));
    reporter.failed(REPO, notice("a"));
    const reopen = (): void => {
      db.close();
      db = new DatabaseManager(path.join(dir, "test.db"));
      store = new RepoStore(db);
      reporter = new RepoNoticeReporter(store, broadcast);
    };
    reopen();
    expect(shown()).toEqual(["a"]);
    store.dismissNotice(REPO, "lfs-cache", "a");
    reopen();
    reporter.failed(REPO, notice("a", "new wording"));
    expect(shown()).toEqual([]);
  });

  it("replaces the notice at once when the cause changes, also after a dismissal", () => {
    reporter.failed(REPO, notice("a"));
    reporter.failed(REPO, notice("a"));
    store.dismissNotice(REPO, "lfs-cache", "a");
    reporter.failed(REPO, notice("b"));
    expect(shown()).toEqual(["b"]);
  });

  it("goes away with its repository", () => {
    store.setNotice(REPO, notice("a"));
    store.remove(REPO);
    store.add(REPO);
    expect(shown()).toEqual([]);
    store.remove(REPO);
    expect(store.setNotice(REPO, notice("a"))).toBe(false);
  });

  it("dismisses through the route only the problem that was on the screen", async () => {
    store.setNotice(REPO, notice("b"));
    const app = Fastify();
    await registerSessionReposRoutes(app, { repoStore: store, sseBroadcast: broadcast } as unknown as ApiDeps);
    const post = (payload: object) => app.inject({ method: "POST", url: "/api/repos/notices/dismiss", payload });

    expect((await post({ url: REPO, source: "lfs-cache", problem: "a" })).statusCode).toBe(200);
    expect(shown()).toEqual(["b"]);
    await post({ url: REPO, source: "lfs-cache", problem: "b" });
    expect(shown()).toEqual([]);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect((await post({ url: REPO })).statusCode).toBe(400);
    await app.close();
  });
});
