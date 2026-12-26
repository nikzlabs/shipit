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
import {
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
  flushStartupTasks,
} from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";

describe("Integration: File content viewer", () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let sessionId: string;
  let sessionDir: string;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-file-content-"));

    sessionId = crypto.randomUUID();
    sessionDir = path.join(tmpDir, "sessions", sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });

    sessionManager = new SessionManager(dbManager);
    sessionManager.track(sessionId, "Test session", sessionDir);

    const credentialStore = createTestCredentialStore(tmpDir);
    const git = new GitManager(sessionDir);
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
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Ignore cleanup errors.
    }
  });

  it("returns file content", async () => {
    fs.writeFileSync(path.join(sessionDir, "hello.ts"), "const x = 42;");

    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/files/hello.ts` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.path).toBe("hello.ts");
    expect(body.content).toBe("const x = 42;");
  });

  it("returns nested file content", async () => {
    fs.mkdirSync(path.join(sessionDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "src", "app.ts"), "export default {};");

    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/files/src/app.ts` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.path).toBe("src/app.ts");
    expect(body.content).toBe("export default {};");
  });

  it("rejects path traversal", async () => {
    // Use percent-encoded path to bypass URL normalization
    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/files/..%2F..%2Fetc%2Fpasswd`,
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });

  describe("symlinks the agent left in the workspace", () => {
    let outsideDir: string;

    beforeEach(() => {
      outsideDir = path.join(tmpDir, "outside");
      fs.mkdirSync(outsideDir);
      fs.writeFileSync(path.join(outsideDir, "secret.txt"), "do not show");
      fs.writeFileSync(path.join(outsideDir, "secret.png"), "do not show");
      fs.writeFileSync(path.join(outsideDir, "secret.md"), "do not show");
      fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(sessionDir, "leak.txt"));
      fs.symlinkSync(path.join(outsideDir, "secret.png"), path.join(sessionDir, "leak.png"));
      fs.symlinkSync(path.join(outsideDir, "secret.md"), path.join(sessionDir, "leak.md"));
      fs.symlinkSync(outsideDir, path.join(sessionDir, "out"));
    });

    it("refuses to read a file outside the workspace through any read route", async () => {
      for (const url of [
        `/api/sessions/${sessionId}/files/leak.txt`,
        `/api/sessions/${sessionId}/files/out/secret.txt`,
        `/api/sessions/${sessionId}/files/leak.png?raw=true`,
        `/api/sessions/${sessionId}/files/download/leak.txt`,
        `/api/sessions/${sessionId}/files/download/out/secret.txt`,
        `/api/sessions/${sessionId}/docs/leak.md`,
      ]) {
        const res = await app.inject({ method: "GET", url });
        expect(res.statusCode, url).toBe(400);
        expect(res.body, url).not.toContain("do not show");
      }
    });

    it("refuses to write a file outside the workspace", async () => {
      for (const target of ["leak.txt", "out/secret.txt"]) {
        const res = await app.inject({
          method: "PUT",
          url: `/api/sessions/${sessionId}/files/${target}`,
          payload: { content: "overwritten" },
        });
        expect(res.statusCode, target).toBe(400);
      }
      expect(fs.readFileSync(path.join(outsideDir, "secret.txt"), "utf8")).toBe("do not show");
    });

    it("still reads and writes through a symlink that stays inside the workspace", async () => {
      fs.writeFileSync(path.join(sessionDir, "real.ts"), "old");
      fs.symlinkSync(path.join(sessionDir, "real.ts"), path.join(sessionDir, "alias.ts"));

      const read = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/files/alias.ts` });
      expect(read.json()).toMatchObject({ content: "old" });

      const write = await app.inject({
        method: "PUT",
        url: `/api/sessions/${sessionId}/files/alias.ts`,
        payload: { content: "new" },
      });
      expect(write.statusCode).toBe(200);
      expect(fs.readFileSync(path.join(sessionDir, "real.ts"), "utf8")).toBe("new");
    });
  });

  it("refuses an uploads path that climbs into the rest of the session directory", async () => {
    fs.mkdirSync(path.join(tmpDir, "sessions", "uploads"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "sessions", "not-an-upload.txt"), "do not show");

    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/files/%2Fuploads/..%2Fnot-an-upload.txt`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain("do not show");
  });

  it("returns error for non-existent file", async () => {
    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/files/no-such-file.ts` });
    expect(res.statusCode).toBe(404);
  });

  it("returns isImage with base64 data URI for image files", async () => {
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]);
    fs.writeFileSync(path.join(sessionDir, "image.png"), buf);

    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/files/image.png` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.isImage).toBe(true);
    expect(body.content).toContain("data:image/png;base64,");
    expect(body.size).toBe(buf.byteLength);
  });

  it("returns isBinary for non-image binary files", async () => {
    const buf = Buffer.from([0x00, 0x01, 0x02, 0x03]);
    fs.writeFileSync(path.join(sessionDir, "data.bin"), buf);

    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/files/data.bin` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.isBinary).toBe(true);
    expect(body.content).toContain("Binary file");
  });

  it("returns isBinary for large files", async () => {
    const bigContent = "x".repeat(1_048_577);
    fs.writeFileSync(path.join(sessionDir, "big.txt"), bigContent);

    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/files/big.txt` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.isBinary).toBe(true);
    expect(body.content).toContain("too large");
    expect(body.size).toBe(1_048_577);
  });

  it("writes text file content", async () => {
    fs.writeFileSync(path.join(sessionDir, "hello.ts"), "const x = 1;\n");

    const res = await app.inject({
      method: "PUT",
      url: `/api/sessions/${sessionId}/files/hello.ts`,
      payload: { content: "const x = 2;\n" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ path: "hello.ts", size: 13 });
    expect(fs.readFileSync(path.join(sessionDir, "hello.ts"), "utf8")).toBe("const x = 2;\n");
  });

  it("writes nested text file content", async () => {
    fs.mkdirSync(path.join(sessionDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "src", "app.ts"), "old");

    const res = await app.inject({
      method: "PUT",
      url: `/api/sessions/${sessionId}/files/src/app.ts`,
      payload: { content: "new" },
    });

    expect(res.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(sessionDir, "src", "app.ts"), "utf8")).toBe("new");
  });

  it("rejects write path traversal", async () => {
    const res = await app.inject({
      method: "PUT",
      url: `/api/sessions/${sessionId}/files/..%2F..%2Fetc%2Fpasswd`,
      payload: { content: "nope" },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });

  it("rejects writes without string content", async () => {
    fs.writeFileSync(path.join(sessionDir, "hello.ts"), "old");

    const res = await app.inject({
      method: "PUT",
      url: `/api/sessions/${sessionId}/files/hello.ts`,
      payload: { content: 123 },
    });

    expect(res.statusCode).toBe(400);
    expect(fs.readFileSync(path.join(sessionDir, "hello.ts"), "utf8")).toBe("old");
  });

  it("rejects writing missing files", async () => {
    const res = await app.inject({
      method: "PUT",
      url: `/api/sessions/${sessionId}/files/missing.ts`,
      payload: { content: "new" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("rejects writing directories", async () => {
    fs.mkdirSync(path.join(sessionDir, "src"), { recursive: true });

    const res = await app.inject({
      method: "PUT",
      url: `/api/sessions/${sessionId}/files/src`,
      payload: { content: "new" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects writing binary files", async () => {
    fs.writeFileSync(path.join(sessionDir, "data.bin"), Buffer.from([0x00, 0x01, 0x02]));

    const res = await app.inject({
      method: "PUT",
      url: `/api/sessions/${sessionId}/files/data.bin`,
      payload: { content: "new" },
    });
    expect(res.statusCode).toBe(415);
  });

  it("rejects oversized write payloads", async () => {
    fs.writeFileSync(path.join(sessionDir, "big.txt"), "old");

    const res = await app.inject({
      method: "PUT",
      url: `/api/sessions/${sessionId}/files/big.txt`,
      payload: { content: "x".repeat(1_048_577) },
    });
    expect(res.statusCode).toBe(413);
  });

  it("commits a saved edit as its own commit", async () => {
    fs.writeFileSync(path.join(sessionDir, "hello.ts"), "const x = 1;\n");

    const res = await app.inject({
      method: "PUT",
      url: `/api/sessions/${sessionId}/files/hello.ts`,
      payload: { content: "const x = 2;\n" },
    });
    expect(res.statusCode).toBe(200);

    const log = await new GitManager(sessionDir).log();
    expect(log[0]?.message).toBe("Edit hello.ts");
  });

  for (const kind of ["ops", "sandbox"] as const) {
    it(`saves but does not commit a manual edit in a ${kind} session`, async () => {
      fs.writeFileSync(path.join(sessionDir, "hello.ts"), "const x = 1;\n");
      const before = (await new GitManager(sessionDir).log()).length;
      sessionManager.setKind(sessionId, kind);

      const res = await app.inject({
        method: "PUT",
        url: `/api/sessions/${sessionId}/files/hello.ts`,
        payload: { content: "const x = 2;\n" },
      });

      expect(res.statusCode).toBe(200);
      expect(fs.readFileSync(path.join(sessionDir, "hello.ts"), "utf8")).toBe("const x = 2;\n");
      expect((await new GitManager(sessionDir).log()).length).toBe(before);
    });
  }

  // Mode bits simulate unreadable data without requiring a foreign owner.
  it("warns in the transcript when a manual edit's commit came up short", async () => {
    fs.writeFileSync(path.join(sessionDir, "hello.ts"), "const x = 1;\n");
    const dataDir = path.join(sessionDir, "pgdata");
    fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(dataDir, "PG_VERSION"), "14\n");
    fs.chmodSync(dataDir, 0o000);
    try {
      const res = await app.inject({
        method: "PUT",
        url: `/api/sessions/${sessionId}/files/hello.ts`,
        payload: { content: "const x = 3;\n" },
      });
      expect(res.statusCode).toBe(200);

      const history = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/history` });
      expect(history.body).toContain("pgdata/");
    } finally {
      fs.chmodSync(dataDir, 0o755);
    }
  });

  it("rejects edits on a warm (not-yet-graduated) session", async () => {
    fs.writeFileSync(path.join(sessionDir, "hello.ts"), "old");
    // Let startup finish before marking the session warm, or its sweep can delete it.
    await flushStartupTasks();
    sessionManager.setWarm(sessionId, true);

    const res = await app.inject({
      method: "PUT",
      url: `/api/sessions/${sessionId}/files/hello.ts`,
      payload: { content: "new" },
    });

    expect(res.statusCode).toBe(409);
    expect(fs.readFileSync(path.join(sessionDir, "hello.ts"), "utf8")).toBe("old");
  });
});
