import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { useFileReviewStore } from "./file-review-store.js";
import type { FileReview, ReviewComment } from "../../server/shared/types.js";

class HttpStatus {
  constructor(public status: number, public body: unknown = { error: "fake" }) {}
}

interface FakeRoute {
  matches: (method: string, url: string) => boolean;
  respond: (body: unknown) => unknown;
}

class FakeFetch {
  routes: FakeRoute[] = [];
  calls: { method: string; url: string; body?: unknown }[] = [];

  on(method: string, urlOrRegex: string | RegExp, respond: (body: unknown) => unknown): this {
    this.routes.push({
      matches: (m, u) => {
        if (m !== method) return false;
        return typeof urlOrRegex === "string" ? u === urlOrRegex : urlOrRegex.test(u);
      },
      respond,
    });
    return this;
  }

  install(): void {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as URL).toString();
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body as string) as unknown : undefined;
      this.calls.push({ method, url, body });
      const route = this.routes.find((r) => r.matches(method, url));
      if (!route) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "no fake route" }), { status: 404 }),
        );
      }
      const response = route.respond(body);
      if (response instanceof Promise) {
        return (async () => new Response(JSON.stringify(await response), { status: 200 }))();
      }
      if (response instanceof HttpStatus) {
        return Promise.resolve(new Response(JSON.stringify(response.body), { status: response.status }));
      }
      return Promise.resolve(new Response(JSON.stringify(response), { status: 200 }));
    }) as typeof fetch;
  }
}

function makeDraft(overrides?: Partial<FileReview>): FileReview {
  return {
    id: overrides?.id ?? "draft-1",
    sessionId: overrides?.sessionId ?? "s1",
    filePath: overrides?.filePath ?? "plan.md",
    fileType: overrides?.fileType ?? "markdown",
    status: overrides?.status ?? "draft",
    comments: overrides?.comments ?? [],
    docSnapshotHash: overrides?.docSnapshotHash ?? "h",
    createdAt: overrides?.createdAt ?? "2025-01-01T00:00:00Z",
    updatedAt: overrides?.updatedAt ?? "2025-01-01T00:00:00Z",
    sentAt: overrides?.sentAt,
  };
}

function selectionComment(id: string, text = "x"): ReviewComment {
  return {
    id,
    kind: "selection",
    quotedText: "anchored text",
    contextBefore: "",
    contextAfter: "",
    text,
  };
}

function lineComment(id: string, line = 1, text = "x"): ReviewComment {
  return { id, kind: "line", line, text };
}

const originalFetch = globalThis.fetch;

describe("file-review-store", () => {
  beforeEach(() => {

    useFileReviewStore.setState({
      draftByKey: {},
      historyByKey: {},
      loadingByKey: {},
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("load() ensures a draft via POST and populates history", async () => {
    const draft = makeDraft({ id: "d1" });
    const sent = makeDraft({ id: "s0", status: "sent", sentAt: "2025-01-02T00:00:00Z" });

    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => draft);
    fake.on("GET", /\/api\/sessions\/s1\/file-reviews\?filePath=/, () => ({ reviews: [draft, sent] }));
    fake.install();

    const result = await useFileReviewStore.getState().load("s1", "plan.md");
    expect(result?.id).toBe("d1");
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.id).toBe("d1");
    expect(useFileReviewStore.getState().getHistory("s1", "plan.md").map((r) => r.id)).toEqual(["s0"]);
  });

  it("addSelectionComment() appends to draft locally after successful POST", async () => {
    const draft = makeDraft({ id: "d2" });
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => draft);
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/d2/comments", () => selectionComment("c1", "hello"));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    const comment = await useFileReviewStore.getState().addSelectionComment(
      "s1",
      "plan.md",
      "anchored text",
      "",
      "",
      "hello",
    );
    expect(comment?.id).toBe("c1");
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.comments).toHaveLength(1);
  });

  it("addLineComment() appends to a code draft", async () => {
    const draft = makeDraft({ id: "d3", fileType: "code" });
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => draft);
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/d3/comments", () => lineComment("c1", 5, "fix"));
    fake.install();

    await useFileReviewStore.getState().load("s1", "src/foo.ts");
    const c = await useFileReviewStore.getState().addLineComment("s1", "src/foo.ts", 5, "fix");
    expect(c?.id).toBe("c1");
    expect(useFileReviewStore.getState().getDraft("s1", "src/foo.ts")?.comments).toHaveLength(1);
  });

  it("editComment() updates the local comment text", async () => {
    const draft = makeDraft({ id: "d4", comments: [selectionComment("c1", "old")] });
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => draft);
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("PATCH", "/api/sessions/s1/file-reviews/d4/comments/c1", () => ({ ok: true }));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().editComment("s1", "plan.md", "c1", "new");
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.comments[0].text).toBe("new");
  });

  it("deleteComment() removes the local comment", async () => {
    const draft = makeDraft({ id: "d5", comments: [selectionComment("c1"), selectionComment("c2")] });
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => draft);
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("DELETE", "/api/sessions/s1/file-reviews/d5/comments/c1", () => ({ ok: true }));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().deleteComment("s1", "plan.md", "c1");
    const comments = useFileReviewStore.getState().getDraft("s1", "plan.md")?.comments ?? [];
    expect(comments.map((c) => c.id)).toEqual(["c2"]);
  });

  it("sendDraft() returns the structured payload, clears the draft, and prepends to history", async () => {
    const draft = makeDraft({ id: "d6", comments: [selectionComment("c1")] });
    const sentReview: FileReview = { ...draft, status: "sent", sentAt: "2025-01-03T00:00:00Z" };
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => draft);
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/d6/send", () => ({
      prompt: "I've reviewed plan.md and have the following feedback:",
      review: sentReview,
    }));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    const result = await useFileReviewStore.getState().sendDraft("s1", "plan.md");
    expect(result?.prompt).toContain("I've reviewed plan.md");
    expect(result?.filePath).toBe("plan.md");
    expect(result?.commentCount).toBe(1);
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")).toBeNull();
    expect(useFileReviewStore.getState().getHistory("s1", "plan.md")[0]?.id).toBe("d6");
  });

  it("sendDraft() puts the note in the send request body", async () => {
    const draft = makeDraft({ id: "d6b", comments: [selectionComment("c1")] });
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => draft);
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/d6b/send", () => ({
      prompt: "p",
      review: { ...draft, status: "sent", note: "keep the structure" },
    }));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().sendDraft("s1", "plan.md", "  keep the structure  ");

    const send = fake.calls.find((c) => c.url.endsWith("/send"));
    expect(send?.body).toEqual({ note: "keep the structure" });
    expect(useFileReviewStore.getState().getHistory("s1", "plan.md")[0]?.note)
      .toBe("keep the structure");
  });

  it("sendDraft() refuses to send when there are no comments", async () => {
    const draft = makeDraft({ id: "d7", comments: [] });
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => draft);
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    const result = await useFileReviewStore.getState().sendDraft("s1", "plan.md");
    expect(result).toBeNull();
    expect(fake.calls.find((c) => c.url.endsWith("/send"))).toBeUndefined();
  });

  it("discardEmptyDraft() deletes empty drafts on the server", async () => {
    const draft = makeDraft({ id: "d9" });
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => draft);
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("DELETE", "/api/sessions/s1/file-reviews/d9", () => ({ ok: true }));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().discardEmptyDraft("s1", "plan.md");
    expect(fake.calls.find((c) => c.method === "DELETE" && c.url.endsWith("/d9"))).toBeDefined();
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")).toBeNull();
  });

  it("discardEmptyDraft() leaves drafts with comments alone", async () => {
    const draft = makeDraft({ id: "d10", comments: [selectionComment("c1")] });
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => draft);
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().discardEmptyDraft("s1", "plan.md");
    expect(fake.calls.find((c) => c.method === "DELETE")).toBeUndefined();
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.id).toBe("d10");
  });

  it("addSelectionComment() creates a draft when there is none, then saves the comment", async () => {
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => makeDraft({ id: "d11" }));
    fake.on("POST", "/api/sessions/s1/file-reviews/d11/comments", () => selectionComment("c1", "hello"));
    fake.install();

    const comment = await useFileReviewStore.getState().addSelectionComment(
      "s1", "plan.md", "anchored text", "", "", "hello",
    );
    expect(comment?.id).toBe("c1");
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.id).toBe("d11");
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.comments.map((c) => c.id)).toEqual(["c1"]);
  });

  it("addLineComment() recreates a draft deleted on the server (404) and retries once", async () => {
    const drafts = [makeDraft({ id: "d-old", fileType: "code" }), makeDraft({ id: "d-new", fileType: "code" })];
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => drafts.shift());
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/d-old/comments", () => new HttpStatus(404));
    fake.on("POST", "/api/sessions/s1/file-reviews/d-new/comments", () => lineComment("c1", 5, "fix"));
    fake.install();

    await useFileReviewStore.getState().load("s1", "src/foo.ts");
    const comment = await useFileReviewStore.getState().addLineComment("s1", "src/foo.ts", 5, "fix");
    expect(comment?.id).toBe("c1");
    const draft = useFileReviewStore.getState().getDraft("s1", "src/foo.ts");
    expect(draft?.id).toBe("d-new");
    expect(draft?.comments.map((c) => c.id)).toEqual(["c1"]);
  });

  it("addLineComment() returns null without retrying on a non-404 failure", async () => {
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => makeDraft({ id: "d12", fileType: "code" }));
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/d12/comments", () => new HttpStatus(500));
    fake.install();
    vi.spyOn(console, "error").mockImplementation(() => {});

    await useFileReviewStore.getState().load("s1", "src/foo.ts");
    const comment = await useFileReviewStore.getState().addLineComment("s1", "src/foo.ts", 5, "fix");
    expect(comment).toBeNull();
    expect(fake.calls.filter((c) => c.url.endsWith("/comments"))).toHaveLength(1);
  });

  it("discardEmptyDraft() reloads the draft on 409 instead of clearing it", async () => {
    const loads = [makeDraft({ id: "d13" }), makeDraft({ id: "d13", comments: [selectionComment("c1")] })];
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => loads.shift());
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("DELETE", "/api/sessions/s1/file-reviews/d13", () => new HttpStatus(409));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().discardEmptyDraft("s1", "plan.md");
    const draft = useFileReviewStore.getState().getDraft("s1", "plan.md");
    expect(draft?.id).toBe("d13");
    expect(draft?.comments.map((c) => c.id)).toEqual(["c1"]);
  });

  it("sendDraft() keeps a newer draft another view created while sending", async () => {
    const draft = makeDraft({ id: "d18", comments: [selectionComment("c1")] });
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => draft);
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/d18/send", () => {
      useFileReviewStore.setState((s) => ({
        draftByKey: { ...s.draftByKey, "s1::plan.md": makeDraft({ id: "d19", comments: [selectionComment("c2")] }) },
      }));
      return { prompt: "p", review: { ...draft, status: "sent" } };
    });
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().sendDraft("s1", "plan.md");
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.id).toBe("d19");
  });

  it("editComment() keeps a comment another view added while the edit was in flight", async () => {
    const draft = makeDraft({ id: "d20", comments: [selectionComment("c1", "old")] });
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => draft);
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("PATCH", "/api/sessions/s1/file-reviews/d20/comments/c1", () => {
      useFileReviewStore.setState((s) => ({
        draftByKey: { ...s.draftByKey, "s1::plan.md": { ...draft, comments: [...draft.comments, selectionComment("c2")] } },
      }));
      return { ok: true };
    });
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().editComment("s1", "plan.md", "c1", "new");
    const comments = useFileReviewStore.getState().getDraft("s1", "plan.md")?.comments ?? [];
    expect(comments.map((c) => [c.id, c.text])).toEqual([["c1", "new"], ["c2", "x"]]);
  });

  it("deleteComment() keeps a comment another view added while the delete was in flight", async () => {
    const draft = makeDraft({ id: "d21", comments: [selectionComment("c1")] });
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => draft);
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("DELETE", "/api/sessions/s1/file-reviews/d21/comments/c1", () => {
      useFileReviewStore.setState((s) => ({
        draftByKey: { ...s.draftByKey, "s1::plan.md": { ...draft, comments: [...draft.comments, selectionComment("c2")] } },
      }));
      return { ok: true };
    });
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().deleteComment("s1", "plan.md", "c1");
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.comments.map((c) => c.id)).toEqual(["c2"]);
  });

  it("addSelectionComment() leaves a newer draft alone when its response arrives late", async () => {
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => makeDraft({ id: "d22" }));
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/d22/comments", () => {
      useFileReviewStore.setState((s) => ({
        draftByKey: { ...s.draftByKey, "s1::plan.md": makeDraft({ id: "d23", comments: [selectionComment("c9")] }) },
      }));
      return selectionComment("c1");
    });
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().addSelectionComment("s1", "plan.md", "anchored text", "", "", "x");
    const draft = useFileReviewStore.getState().getDraft("s1", "plan.md");
    expect(draft?.id).toBe("d23");
    expect(draft?.comments.map((c) => c.id)).toEqual(["c9"]);
  });

  it("discardEmptyDraft() keeps the local draft when the delete fails", async () => {
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => makeDraft({ id: "d16" }));
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("DELETE", "/api/sessions/s1/file-reviews/d16", () => new HttpStatus(500));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().discardEmptyDraft("s1", "plan.md");
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.id).toBe("d16");
  });

  it("load() publishes the draft fetched after history, so it is the newest copy", async () => {
    const fake = new FakeFetch();
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => makeDraft({ id: "d17" }));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    expect(fake.calls.map((c) => c.method)).toEqual(["GET", "POST"]);
  });

  it("discardEmptyDraft() keeps a draft another view created while the delete was in flight", async () => {
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => makeDraft({ id: "d14" }));
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("DELETE", "/api/sessions/s1/file-reviews/d14", () => {
      useFileReviewStore.setState((s) => ({
        draftByKey: { ...s.draftByKey, "s1::plan.md": makeDraft({ id: "d15", comments: [selectionComment("c1")] }) },
      }));
      return { ok: true };
    });
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().discardEmptyDraft("s1", "plan.md");
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.id).toBe("d15");
  });

  it("editComment() resolves false when the save fails, and true when it succeeds", async () => {
    let fail = true;
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => makeDraft({ id: "d24", comments: [selectionComment("c1", "old")] }));
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("PATCH", "/api/sessions/s1/file-reviews/d24/comments/c1", () => (fail ? new HttpStatus(500) : { ok: true }));
    fake.install();
    vi.spyOn(console, "error").mockImplementation(() => {});

    await useFileReviewStore.getState().load("s1", "plan.md");
    expect(await useFileReviewStore.getState().editComment("s1", "plan.md", "c1", "new")).toBe(false);
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.comments[0].text).toBe("old");
    fail = false;
    expect(await useFileReviewStore.getState().editComment("s1", "plan.md", "c1", "new")).toBe(true);
  });

  it("load() keeps a comment added while its draft request was in flight", async () => {
    let calls = 0;
    let release: (draft: FileReview) => void = () => {};
    const fake = new FakeFetch();
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => {
      calls += 1;
      if (calls === 1) return makeDraft({ id: "d30" });
      return new Promise<FileReview>((resolve) => { release = resolve; });
    });
    fake.on("POST", "/api/sessions/s1/file-reviews/d30/comments", () => selectionComment("c1", "added"));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    const reloading = useFileReviewStore.getState().load("s1", "plan.md");
    await vi.waitFor(() => { expect(calls).toBe(2); });
    await useFileReviewStore.getState().addSelectionComment("s1", "plan.md", "anchored text", "", "", "added");
    release(makeDraft({ id: "d30" }));
    await reloading;

    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.comments.map((c) => c.id)).toEqual(["c1"]);
  });

  it("load() does not bring back a draft that was sent while its request was in flight", async () => {
    let calls = 0;
    let release: (draft: FileReview) => void = () => {};
    const sent: FileReview = { ...makeDraft({ id: "d32", comments: [selectionComment("c1")] }), status: "sent" };
    const fake = new FakeFetch();
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => {
      calls += 1;
      if (calls === 1) return makeDraft({ id: "d32", comments: [selectionComment("c1")] });
      return new Promise<FileReview>((resolve) => { release = resolve; });
    });
    fake.on("POST", "/api/sessions/s1/file-reviews/d32/send", () => ({ prompt: "p", review: sent }));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    const reloading = useFileReviewStore.getState().load("s1", "plan.md");
    await vi.waitFor(() => { expect(calls).toBe(2); });
    await useFileReviewStore.getState().sendDraft("s1", "plan.md");
    release(makeDraft({ id: "d32", comments: [selectionComment("c1")] }));
    await reloading;

    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")).toBeNull();
    expect(useFileReviewStore.getState().getHistory("s1", "plan.md").map((r) => r.id)).toEqual(["d32"]);
  });

  it("load() still applies the fetched history when a comment was added meanwhile", async () => {
    let calls = 0;
    let release: (draft: FileReview) => void = () => {};
    const old: FileReview = { ...makeDraft({ id: "s9" }), status: "sent", sentAt: "2025-01-02T00:00:00Z" };
    const fake = new FakeFetch();
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: calls === 0 ? [] : [old] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => {
      calls += 1;
      if (calls === 1) return makeDraft({ id: "d33" });
      return new Promise<FileReview>((resolve) => { release = resolve; });
    });
    fake.on("POST", "/api/sessions/s1/file-reviews/d33/comments", () => selectionComment("c1", "added"));
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    const reloading = useFileReviewStore.getState().load("s1", "plan.md");
    await vi.waitFor(() => { expect(calls).toBe(2); });
    await useFileReviewStore.getState().addSelectionComment("s1", "plan.md", "anchored text", "", "", "added");
    release(makeDraft({ id: "d33" }));
    await reloading;

    expect(useFileReviewStore.getState().getHistory("s1", "plan.md").map((r) => r.id)).toEqual(["s9"]);
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.comments.map((c) => c.id)).toEqual(["c1"]);
  });

  it("an add that had to create a draft keeps a comment another add saved meanwhile", async () => {
    let draftCalls = 0;
    let release: (draft: FileReview) => void = () => {};
    const fake = new FakeFetch();
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => {
      draftCalls += 1;
      if (draftCalls === 1) return new Promise<FileReview>((resolve) => { release = resolve; });
      return makeDraft({ id: "d40" });
    });
    fake.on("POST", "/api/sessions/s1/file-reviews/d40/comments", (body) =>
      selectionComment((body as { text: string }).text === "A" ? "cA" : "cB", (body as { text: string }).text));
    fake.install();

    const addingA = useFileReviewStore.getState().addSelectionComment("s1", "plan.md", "anchored text", "", "", "A");
    await vi.waitFor(() => { expect(draftCalls).toBe(1); });
    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().addSelectionComment("s1", "plan.md", "anchored text", "", "", "B");
    release(makeDraft({ id: "d40" }));
    await addingA;

    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.comments.map((c) => c.id)).toEqual(["cB", "cA"]);
  });

  it("an older load() finishing last does not overwrite a newer one", async () => {
    let calls = 0;
    let releaseFirst: (draft: FileReview) => void = () => {};
    const fake = new FakeFetch();
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => {
      calls += 1;
      if (calls === 1) return new Promise<FileReview>((resolve) => { releaseFirst = resolve; });
      return makeDraft({ id: "d41", comments: [selectionComment("c7")] });
    });
    fake.install();

    const older = useFileReviewStore.getState().load("s1", "plan.md");
    await vi.waitFor(() => { expect(calls).toBe(1); });
    await useFileReviewStore.getState().load("s1", "plan.md");
    releaseFirst(makeDraft({ id: "d41" }));
    await older;

    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.comments.map((c) => c.id)).toEqual(["c7"]);
  });

  it("load() takes the fetched draft when nothing changed locally meanwhile", async () => {
    const drafts = [makeDraft({ id: "d31" }), makeDraft({ id: "d31", comments: [selectionComment("c7")] })];
    const fake = new FakeFetch();
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", () => drafts.shift());
    fake.install();

    await useFileReviewStore.getState().load("s1", "plan.md");
    await useFileReviewStore.getState().load("s1", "plan.md");
    expect(useFileReviewStore.getState().getDraft("s1", "plan.md")?.comments.map((c) => c.id)).toEqual(["c7"]);
  });

  it("isolates state between (session, file) pairs", async () => {
    const a = makeDraft({ id: "da", filePath: "a.md" });
    const b = makeDraft({ id: "db", filePath: "b.md" });
    const fake = new FakeFetch();
    fake.on("POST", "/api/sessions/s1/file-reviews/draft", (body) => {
      const filePath = (body as { filePath: string }).filePath;
      return filePath === "a.md" ? a : b;
    });
    fake.on("GET", /file-reviews\?filePath/, () => ({ reviews: [] }));
    fake.install();

    await useFileReviewStore.getState().load("s1", "a.md");
    await useFileReviewStore.getState().load("s1", "b.md");
    expect(useFileReviewStore.getState().getDraft("s1", "a.md")?.id).toBe("da");
    expect(useFileReviewStore.getState().getDraft("s1", "b.md")?.id).toBe("db");
  });
});
