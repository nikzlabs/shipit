import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { AuthManager } from "../agents/claude/auth-manager.js";

import type { FastifyInstance } from "fastify";
import {
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
  createTestSession,
} from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";
import { GitHubAuthManager } from "../github-auth.js";
import { CredentialStore } from "../credential-store.js";
import type { FileReview, ReviewComment } from "../../shared/types.js";

describe("Integration: File Review HTTP Endpoints", () => {
  let app: FastifyInstance;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let credentialStore: CredentialStore;
  let sessionManager: SessionManager;
  let sessionId: string;
  let sessionDir: string;
  const featureId = "012-deployment";

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-file-reviews-"));
    sessionManager = new SessionManager(dbManager);

    credentialStore = createTestCredentialStore(tmpDir);

    app = await buildApp({
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      githubAuthManager: new StubGitHubAuthManager() as unknown as GitHubAuthManager,
      agentFactory: () => new FakeClaudeProcess() as unknown as never,
      credentialStore,
      databaseManager: dbManager,
      workspaceDir: tmpDir,
      serveStatic: false,
    });

    const created = await createTestSession(sessionManager, tmpDir);
    sessionId = created.sessionId;
    sessionDir = created.sessionDir;

    const docsDir = path.join(sessionDir, "docs", featureId);
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(
      path.join(docsDir, "plan.md"),
      `---
status: in-progress
---
# 012 — Deployment

## Summary
Add deployment support.

## Architecture
Plugin-based approach.

## Testing
Unit and integration tests.
`,
    );

    fs.mkdirSync(path.join(sessionDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, "src", "api.ts"),
      "export function hello() {\n  return 'world';\n}\n",
    );
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* ignore cleanup failures */ }
  });

  const planPath = `docs/${featureId}/plan.md`;
  const codePath = "src/api.ts";

  async function createDraft(filePath = planPath): Promise<FileReview> {
    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/draft`,
      payload: { filePath },
    });
    return res.json() as FileReview;
  }

  async function addComment(draftId: string, payload: Record<string, unknown>): Promise<ReviewComment> {
    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/${draftId}/comments`,
      payload,
    });
    return res.json() as ReviewComment;
  }

  const getDraft = () => app.inject({
    method: "GET",
    url: `/api/sessions/${sessionId}/file-reviews/draft?filePath=${encodeURIComponent(planPath)}`,
  });

  it("POST /file-reviews/draft creates a markdown draft", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/draft`,
      payload: { filePath: planPath },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as FileReview;
    expect(body.status).toBe("draft");
    expect(body.fileType).toBe("markdown");
    expect(body.sessionId).toBe(sessionId);
    expect(body.filePath).toBe(planPath);
    expect(body.comments).toHaveLength(0);
  });

  it("POST /file-reviews/draft creates a code draft", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/draft`,
      payload: { filePath: codePath },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as FileReview;
    expect(body.fileType).toBe("code");
  });

  it.each(["scratch:/persist", "uploads:/uploads"])("reviews a file outside the workspace (%s)", async (mapping) => {
    const [dirName, mount] = mapping.split(":");
    const workspace = path.join(tmpDir, "sessions", "full-layout", "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    sessionId = "full-layout";
    sessionManager.track(sessionId, "Full layout", workspace);
    const dir = path.join(path.dirname(workspace), dirName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "notes.md"), "# Notes\n\nShip it on Friday.\n");

    const draft = await createDraft(`${mount}/notes.md`);
    await addComment(draft.id, { kind: "selection", quotedText: "Friday", text: "Monday" });
    const res = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/send` });

    expect(res.statusCode).toBe(200);
    const { prompt } = res.json() as { prompt: string };
    expect(prompt).toContain(`I've reviewed ${mount}/notes.md`);
    expect(prompt).not.toContain("Comments on removed/edited text");
  });

  it("refuses an absolute path the session has not presented", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/draft`,
      payload: { filePath: "/etc/passwd" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("POST /file-reviews/draft is idempotent — returns the same draft on repeat calls", async () => {
    const first = await createDraft();

    const second = await createDraft();

    expect(second.id).toBe(first.id);
  });

  it("GET /file-reviews/draft returns existing draft", async () => {
    await createDraft();

    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/file-reviews/draft?filePath=${encodeURIComponent(planPath)}`,
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as FileReview).status).toBe("draft");
  });

  it("GET /file-reviews/draft returns 404 when no draft", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/file-reviews/draft?filePath=${encodeURIComponent(planPath)}`,
    });
    expect(res.statusCode).toBe(404);
  });

  it("POST /comments adds a selection comment to a markdown draft", async () => {
    const draft = await createDraft();

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/comments`,
      payload: {
        kind: "selection",
        quotedText: "Plugin-based approach",
        contextBefore: "## Architecture\n",
        contextAfter: ".",
        text: "Consider a registry pattern",
      },
    });
    expect(res.statusCode).toBe(200);
    const comment = res.json() as ReviewComment;
    expect(comment.kind).toBe("selection");
    expect(comment.text).toBe("Consider a registry pattern");
  });

  it("POST /comments adds a line comment to a code draft", async () => {
    const draft = await createDraft(codePath);

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/comments`,
      payload: { kind: "line", line: 2, text: "Why hardcode 'world'?" },
    });
    expect(res.statusCode).toBe(200);
    const comment = res.json() as ReviewComment;
    expect(comment.kind).toBe("line");
    if (comment.kind !== "line") throw new Error("expected line");
    expect(comment.line).toBe(2);
  });

  it("takes the comment kind the file is shown with, whatever its extension", async () => {
    fs.writeFileSync(path.join(sessionDir, "plan.txt"), "Ship it on Friday.\n");
    const draft = await createDraft("plan.txt");
    await addComment(draft.id, { kind: "selection", quotedText: "Friday", text: "Monday" });
    const res = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/send` });
    expect((res.json() as { prompt: string }).prompt).toContain("> Friday");
  });

  it("sends both kinds when a file was commented on as a document and as source", async () => {
    const draft = await createDraft();
    await addComment(draft.id, { kind: "selection", quotedText: "Plugin-based approach", text: "On the text" });
    await addComment(draft.id, { kind: "line", line: 2, text: "On the source" });
    const res = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/send` });
    const { prompt } = res.json() as { prompt: string };
    expect(prompt).toContain("On the text");
    expect(prompt).toContain("On the source");
  });

  it("POST /comments validates empty text", async () => {
    const draft = await createDraft();

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/comments`,
      payload: { kind: "selection", quotedText: "Plugin-based approach", text: "  " },
    });
    expect(res.statusCode).toBe(400);
  });

  it("POST /comments validates empty selection", async () => {
    const draft = await createDraft();

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/comments`,
      payload: { kind: "selection", quotedText: "", text: "needs anchor" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("PATCH /comments/:id updates comment text", async () => {
    const draft = await createDraft();

    const comment = await addComment(draft.id, { kind: "selection", quotedText: "Add deployment support", text: "Original" });

    const res = await app.inject({
      method: "PATCH",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/comments/${comment.id}`,
      payload: { text: "Updated" },
    });
    expect(res.statusCode).toBe(200);

    const draftRes = (await getDraft()).json() as FileReview;
    expect(draftRes.comments[0].text).toBe("Updated");
  });

  it("DELETE /comments/:id removes comment", async () => {
    const draft = await createDraft();

    const comment = await addComment(draft.id, { kind: "selection", quotedText: "Add deployment support", text: "Delete me" });

    const res = await app.inject({
      method: "DELETE",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/comments/${comment.id}`,
    });
    expect(res.statusCode).toBe(200);

    const draftRes = (await getDraft()).json() as FileReview;
    expect(draftRes.comments).toHaveLength(0);
  });

  it("POST /send marks markdown review as sent and returns a quoted-text prompt", async () => {
    const draft = await createDraft();

    await addComment(draft.id, {
      kind: "selection",
      quotedText: "Plugin-based approach",
      text: "Add Netlify support",
    });

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/send`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { prompt: string; review: FileReview };
    expect(body.prompt).toContain("Add Netlify support");
    expect(body.prompt).toContain("Plugin-based approach");
    expect(body.prompt).toContain(planPath);
    expect(body.review.status).toBe("sent");

    const draftRes = await getDraft();
    expect(draftRes.statusCode).toBe(404);
  });

  it("POST /send returns a snippet-based prompt for code reviews", async () => {
    const draft = await createDraft(codePath);

    await addComment(draft.id, { kind: "line", line: 2, text: "Hardcoded value" });

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/send`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { prompt: string; review: FileReview };
    expect(body.prompt).toContain(codePath);
    expect(body.prompt).toContain("Hardcoded value");
    expect(body.prompt).toContain(":2");
  });

  it("POST /send carries the note into the prompt and onto the sent review", async () => {
    const draft = await createDraft();

    await addComment(draft.id, { kind: "selection", quotedText: "Plugin-based approach", text: "Add Netlify support" });

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/send`,
      payload: { note: "Overall this is close. Don't restructure the file." },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { prompt: string; review: FileReview };

    const leadIn = body.prompt.indexOf("I've reviewed");
    const note = body.prompt.indexOf("Overall this is close.");
    const firstComment = body.prompt.indexOf("> Plugin-based approach");
    expect(leadIn).toBe(0);
    expect(note).toBeGreaterThan(leadIn);
    expect(firstComment).toBeGreaterThan(note);

    expect(body.review.note).toBe("Overall this is close. Don't restructure the file.");
    const list = (await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/file-reviews?filePath=${encodeURIComponent(planPath)}`,
    })).json() as { reviews: FileReview[] };
    expect(list.reviews.find((r) => r.id === draft.id)?.note)
      .toBe("Overall this is close. Don't restructure the file.");
  });

  it("POST /send still works with no body, and stores no note", async () => {
    const draft = await createDraft();

    await addComment(draft.id, { kind: "selection", quotedText: "Plugin-based approach", text: "x" });

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/send`,
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { review: FileReview }).review.note).toBeUndefined();
  });

  it("POST /send rejects an over-long note", async () => {
    const draft = await createDraft();

    await addComment(draft.id, { kind: "selection", quotedText: "Plugin-based approach", text: "x" });

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/send`,
      payload: { note: "x".repeat(4001) },
    });
    expect(res.statusCode).toBe(400);
    const draftRes = await getDraft();
    expect(draftRes.statusCode).toBe(200);
  });

  it("POST /send fulfils only one of two concurrent sends of the same draft", async () => {
    const draft = await createDraft();

    await addComment(draft.id, { kind: "selection", quotedText: "Plugin-based approach", text: "x" });

    const send = () => app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/send`,
      payload: { note: "once" },
    });
    const [a, b] = await Promise.all([send(), send()]);

    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes).toEqual([200, 400]);
  });

  it("POST /send rejects review with no comments", async () => {
    const draft = await createDraft();

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}/send`,
    });
    expect(res.statusCode).toBe(400);
  });

  it("GET /file-reviews lists all reviews for a (session, file)", async () => {
    const first = await createDraft();
    await addComment(first.id, { kind: "selection", quotedText: "Add deployment support", text: "Good" });
    await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/file-reviews/${first.id}/send`,
    });

    await createDraft();

    const res = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/file-reviews?filePath=${encodeURIComponent(planPath)}`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { reviews: FileReview[] };
    expect(body.reviews).toHaveLength(2);
  });

  it("DELETE /file-reviews/:reviewId deletes an empty draft", async () => {
    const draft = await createDraft();

    const res = await app.inject({
      method: "DELETE",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}`,
    });
    expect(res.statusCode).toBe(200);

    const draftRes = await getDraft();
    expect(draftRes.statusCode).toBe(404);
  });

  it("DELETE /file-reviews/:reviewId refuses a draft that has comments", async () => {
    const draft = await createDraft();
    await addComment(draft.id, { kind: "selection", quotedText: "Plugin-based", contextBefore: "", contextAfter: "", text: "keep me" });

    const res = await app.inject({
      method: "DELETE",
      url: `/api/sessions/${sessionId}/file-reviews/${draft.id}`,
    });
    expect(res.statusCode).toBe(409);

    const draftRes = await getDraft();
    expect(draftRes.statusCode).toBe(200);
    expect((draftRes.json() as FileReview).comments).toHaveLength(1);
  });
});
