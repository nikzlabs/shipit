import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import { DatabaseManager } from "../../shared/database.js";
import {
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";

describe("Integration: /persist in the Files panel", () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let sessionId: string;
  let workspaceDir: string;
  let scratchDir: string;
  let dbManager: DatabaseManager;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "persist-files-"));
    sessionId = crypto.randomUUID();
    const sessionRoot = path.join(tmpDir, "sessions", sessionId);
    workspaceDir = path.join(sessionRoot, "workspace");
    scratchDir = path.join(sessionRoot, "scratch");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(path.join(scratchDir, "notes"), { recursive: true });
    fs.writeFileSync(path.join(scratchDir, "notes", "plan.md"), "# Plan");
    fs.writeFileSync(path.join(scratchDir, "chart.html"), "<h1>chart</h1>");

    const sessionManager = new SessionManager(dbManager);
    sessionManager.track(sessionId, "Test session", workspaceDir);

    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => new FakeClaudeProcess() as any,
      workspaceDir: tmpDir,
      serveStatic: false,
    });
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("lists /persist beside the workspace tree, with absolute paths", async () => {
    fs.writeFileSync(path.join(workspaceDir, "README.md"), "hi");

    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/files` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tree.map((n: { path: string }) => n.path)).toEqual(["README.md"]);
    expect(body.persist).toEqual([
      {
        name: "notes",
        path: "/persist/notes",
        type: "directory",
        children: [{ name: "plan.md", path: "/persist/notes/plan.md", type: "file" }],
      },
      { name: "chart.html", path: "/persist/chart.html", type: "file" },
    ]);
  });

  it("returns a /persist file's content", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/files/%2Fpersist/chart.html`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ path: "/persist/chart.html", content: "<h1>chart</h1>" });
  });

  it("returns a /persist markdown file through the docs route", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/docs/%2Fpersist/notes/plan.md`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ content: "# Plan" });
  });

  it("downloads a /persist file", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/files/download/%2Fpersist/chart.html`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-disposition"]).toContain('filename="chart.html"');
    expect(res.body).toBe("<h1>chart</h1>");
  });

  it("downloads a file whose name a header cannot hold as it is", async () => {
    for (const name of ["日本 報告.pdf", 'say "hi".txt', "100% (final)'s.txt"]) {
      fs.writeFileSync(path.join(workspaceDir, name), "content");
      const res = await app.inject({
        method: "GET",
        url: `/api/sessions/${sessionId}/files/download/${encodeURIComponent(name)}`,
      });
      expect(res.statusCode, name).toBe(200);
      expect(res.body).toBe("content");
      const disposition = String(res.headers["content-disposition"]);
      expect(disposition).toMatch(/^attachment; filename="[^"\\]+"; filename\*=UTF-8''[\w!#$&+.^`|~%-]+$/);
      expect(decodeURIComponent(disposition.split("UTF-8''")[1]!)).toBe(name);
    }
  });

  it("reads an upload and a workspace folder named uploads through every read route", async () => {
    const uploadsDir = path.join(path.dirname(workspaceDir), "uploads");
    for (const [dir, content] of [[uploadsDir, "upload"], [path.join(workspaceDir, "uploads"), "workspace"]] as const) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "notes.md"), content);
    }
    const read = async (route: string, file: string) => {
      const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/${route}/${file}` });
      expect(res.statusCode, `${route} ${file}`).toBe(200);
      return route === "files/download" ? res.body : (res.json() as { content: string }).content;
    };
    for (const route of ["files", "files/download", "docs"]) {
      expect(await read(route, "%2Fuploads/notes.md"), route).toBe("upload");
      expect(await read(route, "uploads/notes.md"), route).toBe("workspace");
    }

    const save = (file: string) => app.inject({
      method: "PUT", url: `/api/sessions/${sessionId}/files/${file}`, payload: { content: "edited" },
    });
    expect((await save("%2Fuploads/notes.md")).statusCode).toBe(400);
    expect((await save("uploads/notes.md")).statusCode).toBe(200);
    expect(await read("files", "%2Fuploads/notes.md")).toBe("upload");
    expect(await read("files", "uploads/notes.md")).toBe("edited");
  });

  it("refuses an uploads path that climbs into the rest of the session directory", async () => {
    fs.mkdirSync(path.join(path.dirname(workspaceDir), "uploads"));
    for (const route of ["files", "files/download", "docs"]) {
      const res = await app.inject({
        method: "GET", url: `/api/sessions/${sessionId}/${route}/%2Fuploads/..%2Fscratch%2Fnotes%2Fplan.md`,
      });
      expect(res.statusCode, route).toBe(400);
      expect(res.body, route).not.toContain("# Plan");
    }
  });

  it("still serves a workspace folder named persist from the workspace", async () => {
    fs.mkdirSync(path.join(workspaceDir, "persist"));
    fs.writeFileSync(path.join(workspaceDir, "persist", "chart.html"), "workspace copy");

    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/files/persist/chart.html`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ content: "workspace copy" });
  });

  it("refuses a /persist symlink that points outside /persist", async () => {
    const secret = path.join(tmpDir, "secret.txt");
    fs.writeFileSync(secret, "do not show");
    fs.symlinkSync(secret, path.join(scratchDir, "link.txt"));

    for (const url of [
      `/api/sessions/${sessionId}/files/%2Fpersist/link.txt`,
      `/api/sessions/${sessionId}/files/download/%2Fpersist/link.txt`,
      `/api/sessions/${sessionId}/docs/%2Fpersist/link.txt`,
    ]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(400);
      expect(res.body, url).not.toContain("do not show");
    }
  });

  it("refuses a file reached through a /persist directory symlink that points outside", async () => {
    const outside = path.join(tmpDir, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "do not show");
    fs.symlinkSync(outside, path.join(scratchDir, "out"));

    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/files/%2Fpersist/out/secret.txt`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain("do not show");
  });

  it("still reads through a symlink that stays inside /persist", async () => {
    fs.symlinkSync(path.join(scratchDir, "chart.html"), path.join(scratchDir, "alias.html"));

    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/files/%2Fpersist/alias.html`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ content: "<h1>chart</h1>" });
  });

  it("refuses a /persist path that climbs out of /persist", async () => {
    fs.writeFileSync(path.join(workspaceDir, "inside.txt"), "workspace file");

    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/files/%2Fpersist%2F..%2Fworkspace%2Finside.txt`,
    });
    expect(res.statusCode).toBe(400);
  });
});
