import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import type { FastifyInstance } from "fastify";
import type { UploadedFile } from "../../shared/types.js";
import {
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";

interface MultipartFile {
  name: string;
  filename: string;
  content: Buffer;
}

function buildMultipartBody(
  files: MultipartFile[],
): { payload: Buffer; boundary: string } {
  const boundary = `----FormBoundary${crypto.randomUUID().replace(/-/g, "")}`;
  const parts: Buffer[] = [];

  for (const file of files) {
    parts.push(Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
    ));
    parts.push(file.content);
    parts.push(Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));

  return { payload: Buffer.concat(parts), boundary };
}

describe("Integration: File upload", () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let sessionId: string;
  let sessionDir: string;
  let dbManager: DatabaseManager;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-upload-"));

    sessionId = crypto.randomUUID();
    sessionDir = path.join(tmpDir, "sessions", sessionId);
    const workspaceDir = path.join(sessionDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });

    const sessionManager = new SessionManager(dbManager);
    sessionManager.track(sessionId, "Test session", workspaceDir);

    const credentialStore = createTestCredentialStore(tmpDir);
    const git = new GitManager(workspaceDir);
    await git.init();

    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => new GitManager(dir),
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
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Ignore cleanup errors
    }
  });

  const upload = (files: MultipartFile[], id = sessionId) => {
    const { payload, boundary } = buildMultipartBody(files);
    return app.inject({
      method: "POST",
      url: `/api/sessions/${id}/files/uploads`,
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload,
    });
  };

  it("uploads a single file and returns metadata", async () => {
    const res = await upload([
      { name: "file", filename: "data.csv", content: Buffer.from("a,b,c\n1,2,3") },
    ]);

    expect(res.statusCode).toBe(200);
    const body = res.json() as { files: UploadedFile[] };
    expect(body.files).toHaveLength(1);
    expect(body.files[0].name).toBe("data.csv");
    expect(body.files[0].path).toBe("/uploads/data.csv");
    expect(body.files[0].size).toBe(11);
    expect(body.files[0].type).toBe("upload");

    const filePath = path.join(sessionDir, "uploads", "data.csv");
    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.readFileSync(filePath, "utf-8")).toBe("a,b,c\n1,2,3");
  });

  it("does not give a new file the name of a deleted one, unless that was never sent", async () => {
    const send = async () =>
      ((await upload([{ name: "file", filename: "notes.txt", content: Buffer.from("x") }])).json() as { files: UploadedFile[] }).files[0].path;
    const remove = (name: string) =>
      app.inject({ method: "DELETE", url: `/api/sessions/${sessionId}/files/uploads/${name}` });

    expect(await send()).toBe("/uploads/notes.txt");
    await remove("notes.txt?unsent=true");
    expect(await send()).toBe("/uploads/notes.txt");
    await remove("notes.txt");
    expect(await send()).toBe("/uploads/notes-1.txt");
    await remove("notes-1.txt");
    expect(await send()).toBe("/uploads/notes-2.txt");

    expect((await remove("never-there.txt")).statusCode).toBe(404);
    const other = await upload([{ name: "file", filename: "never-there.txt", content: Buffer.from("x") }]);
    expect((other.json() as { files: UploadedFile[] }).files[0].path).toBe("/uploads/never-there.txt");
  });

  it("uploads multiple files", async () => {
    const res = await upload([
      { name: "file", filename: "a.txt", content: Buffer.from("hello") },
      { name: "file", filename: "b.txt", content: Buffer.from("world") },
    ]);

    expect(res.statusCode).toBe(200);
    const body = res.json() as { files: UploadedFile[] };
    expect(body.files.map((f) => f.name)).toEqual(["a.txt", "b.txt"]);
    const saved = (name: string) => fs.readFileSync(path.join(sessionDir, "uploads", name), "utf-8");
    expect([saved("a.txt"), saved("b.txt")]).toEqual(["hello", "world"]);
  });

  it("rolls the whole batch back when one file is rejected (docs/293)", async () => {
    const res = await upload([
      { name: "file", filename: "kept.txt", content: Buffer.from("saved before the failure") },
      // Exceed the 50 MB limit after a valid part.
      { name: "file", filename: "huge.bin", content: Buffer.alloc(51 * 1024 * 1024) },
    ]);

    expect(res.statusCode).toBeGreaterThanOrEqual(400);

    const list = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/files/uploads`,
    });
    const listed = (list.json() as { files: UploadedFile[] }).files.map((f) => f.name);
    expect(listed).not.toContain("kept.txt");
    expect(listed).not.toContain("huge.bin");
  });

  it("handles filename collision with numeric suffix", async () => {
    await upload([
      { name: "file", filename: "file.txt", content: Buffer.from("first") },
    ]);

    const res = await upload([
      { name: "file", filename: "file.txt", content: Buffer.from("second") },
    ]);

    expect(res.statusCode).toBe(200);
    const body = res.json() as { files: UploadedFile[] };
    expect(body.files[0].name).toBe("file-1.txt");
  });

  it("sanitizes path traversal in filenames", async () => {
    const res = await upload([
      { name: "file", filename: "../../etc/passwd", content: Buffer.from("nope") },
    ]);

    expect(res.statusCode).toBe(200);
    const body = res.json() as { files: UploadedFile[] };
    expect(body.files[0].name).toBe("passwd");
    expect(fs.existsSync(path.join(sessionDir, "uploads", "passwd"))).toBe(true);
  });

  it("returns 404 for nonexistent session", async () => {
    const res = await upload([
      { name: "file", filename: "test.txt", content: Buffer.from("hi") },
    ], "nonexistent");

    expect(res.statusCode).toBe(404);
  });

  describe("DELETE /files/uploads/:filename — delete upload", () => {
    it("deletes an uploaded file", async () => {
      const uploadsDir = path.join(sessionDir, "uploads");
      fs.mkdirSync(uploadsDir, { recursive: true });
      fs.writeFileSync(path.join(uploadsDir, "data.csv"), "a,b,c");

      const res = await app.inject({
        method: "DELETE",
        url: `/api/sessions/${sessionId}/files/uploads/data.csv`,
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ deleted: true });
      expect(fs.existsSync(path.join(uploadsDir, "data.csv"))).toBe(false);
    });

    it("returns 404 for nonexistent file", async () => {
      const res = await app.inject({
        method: "DELETE",
        url: `/api/sessions/${sessionId}/files/uploads/nope.txt`,
      });

      expect(res.statusCode).toBe(404);
    });

    it("returns 404 for nonexistent session", async () => {
      const res = await app.inject({
        method: "DELETE",
        url: `/api/sessions/nonexistent/files/uploads/file.txt`,
      });

      expect(res.statusCode).toBe(404);
    });

    it("deletes the file also when its name cannot be kept taken", async () => {
      await upload([{ name: "file", filename: "full.txt", content: Buffer.from("x") }]);
      const uploadsDir = path.join(sessionDir, "uploads");
      fs.writeFileSync(path.join(sessionDir, "retired-upload-names"), "not a folder");

      const res = await app.inject({ method: "DELETE", url: `/api/sessions/${sessionId}/files/uploads/full.txt` });
      expect(res.statusCode).toBe(200);
      expect(fs.existsSync(path.join(uploadsDir, "full.txt"))).toBe(false);
    });

    it("rejects path traversal in filename", async () => {
      const res = await app.inject({
        method: "DELETE",
        url: `/api/sessions/${sessionId}/files/uploads/..%2F..%2Fetc%2Fpasswd`,
      });

      expect(res.statusCode).toBe(400);
    });
  });

  describe("GET /files/uploads — list uploads", () => {
    it("lists uploaded files", async () => {
      const uploadsDir = path.join(sessionDir, "uploads");
      fs.mkdirSync(uploadsDir, { recursive: true });
      fs.writeFileSync(path.join(uploadsDir, "data.csv"), "a,b,c");
      fs.writeFileSync(path.join(uploadsDir, "image.png"), Buffer.alloc(100));

      const res = await app.inject({
        method: "GET",
        url: `/api/sessions/${sessionId}/files/uploads`,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json() as { files: UploadedFile[] };
      expect(body.files).toHaveLength(2);
      expect(body.files.map((f) => f.name).sort()).toEqual(["data.csv", "image.png"]);
      expect(body.files.every((f) => f.type === "upload")).toBe(true);
    });

    it("returns empty list when no uploads exist", async () => {
      const res = await app.inject({
        method: "GET",
        url: `/api/sessions/${sessionId}/files/uploads`,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json() as { files: UploadedFile[] };
      expect(body.files).toEqual([]);
    });

    it("returns 404 for nonexistent session", async () => {
      const res = await app.inject({
        method: "GET",
        url: `/api/sessions/nonexistent/files/uploads`,
      });

      expect(res.statusCode).toBe(404);
    });
  });
});
