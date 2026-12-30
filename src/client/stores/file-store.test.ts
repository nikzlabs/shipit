import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useFileStore, markUploadDeleted, clearUploadTombstone, noteUploadsChanged } from "./file-store.js";
import { useSessionStore } from "./session-store.js";
import { getSavedDraftUploads, saveDraftUploads } from "../utils/local-storage.js";
import type { UploadItem, UploadedFile } from "../../server/shared/types.js";

const SESSION_ID = "session-1";
const DELETED_UPLOADS_KEY = `shipit:deletedUploads:${SESSION_ID}`;

function uploaded(name: string): UploadedFile {
  return { name, path: `/uploads/${name}`, size: 123, type: "upload" };
}

function stubUploadsFetch(files: UploadedFile[]) {
  globalThis.fetch = vi.fn(
    async () => new Response(JSON.stringify({ files }), { status: 200 }),
  ) as unknown as typeof fetch;
}

describe("file-store upload tombstones", () => {
  beforeEach(() => {
    localStorage.clear();
    useFileStore.getState().reset();

    useSessionStore.setState({ messages: [], sessionId: SESSION_ID });
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  describe("clearUploadTombstone", () => {
    it("removes a single path and leaves others intact", () => {
      markUploadDeleted(SESSION_ID, "/uploads/a.png");
      markUploadDeleted(SESSION_ID, "/uploads/b.png");
      clearUploadTombstone(SESSION_ID, "/uploads/a.png");
      const remaining = JSON.parse(localStorage.getItem(DELETED_UPLOADS_KEY) ?? "[]") as string[];
      expect(remaining).toEqual(["/uploads/b.png"]);
    });

    it("clears the localStorage key entirely when the set empties", () => {
      markUploadDeleted(SESSION_ID, "/uploads/a.png");
      clearUploadTombstone(SESSION_ID, "/uploads/a.png");
      expect(localStorage.getItem(DELETED_UPLOADS_KEY)).toBeNull();
    });

    it("is a no-op for a path that was never tombstoned", () => {
      markUploadDeleted(SESSION_ID, "/uploads/a.png");
      clearUploadTombstone(SESSION_ID, "/uploads/missing.png");
      const remaining = JSON.parse(localStorage.getItem(DELETED_UPLOADS_KEY) ?? "[]") as string[];
      expect(remaining).toEqual(["/uploads/a.png"]);
    });
  });

  describe("hydrateUploads deletedPaths filter", () => {
    it("drops a server upload whose path is still tombstoned", async () => {

      markUploadDeleted(SESSION_ID, "/uploads/data.csv");
      stubUploadsFetch([uploaded("data.csv")]);

      await useFileStore.getState().hydrateUploads(SESSION_ID);

      expect(useFileStore.getState().sessionUploads).toHaveLength(0);
    });

    it("retains a freshly re-uploaded file once its tombstone is cleared", async () => {
      markUploadDeleted(SESSION_ID, "/uploads/data.csv");
      clearUploadTombstone(SESSION_ID, "/uploads/data.csv");
      stubUploadsFetch([uploaded("data.csv")]);

      await useFileStore.getState().hydrateUploads(SESSION_ID);

      const uploads = useFileStore.getState().sessionUploads;
      expect(uploads).toHaveLength(1);
      expect(uploads[0].path).toBe("/uploads/data.csv");
      expect(uploads[0].pending).toBe(false);
    });

    it("keeps a file whose name was deleted in another session", async () => {
      markUploadDeleted("session-2", "/uploads/image.png");
      stubUploadsFetch([uploaded("image.png")]);

      await useFileStore.getState().hydrateUploads(SESSION_ID);

      expect(useFileStore.getState().sessionUploads.map((u) => u.path)).toEqual(["/uploads/image.png"]);
    });

    it("prunes a tombstone whose file is gone from the server, keeping unrelated files", async () => {

      markUploadDeleted(SESSION_ID, "/uploads/gone.png");
      stubUploadsFetch([uploaded("present.png")]);

      await useFileStore.getState().hydrateUploads(SESSION_ID);

      expect(useFileStore.getState().sessionUploads.map((u) => u.path)).toEqual([
        "/uploads/present.png",
      ]);

      expect(localStorage.getItem(DELETED_UPLOADS_KEY)).toBeNull();
    });
  });

  describe("hydrateUploads pending semantics", () => {
    function pendingUpload(name: string): UploadItem {
      return {
        id: `mem-${name}`,
        name,
        status: "ready",
        path: `/uploads/${name}`,
        progress: 100,
        pending: true,
      };
    }

    it("never resurrects a chip from disk — every hydrated file is non-pending", async () => {
      stubUploadsFetch([uploaded("sent.png"), uploaded("old.csv")]);

      await useFileStore.getState().hydrateUploads(SESSION_ID);

      const uploads = useFileStore.getState().sessionUploads;
      expect(uploads).toHaveLength(2);
      expect(uploads.every((u) => u.pending === false)).toBe(true);
    });

    it("preserves an in-memory pending upload (attached, not yet sent) across hydrate", async () => {
      useFileStore.getState().addSessionUploads([pendingUpload("draft.png")]);
      stubUploadsFetch([uploaded("draft.png")]);

      await useFileStore.getState().hydrateUploads(SESSION_ID);

      const uploads = useFileStore.getState().sessionUploads;

      expect(uploads.filter((u) => u.path === "/uploads/draft.png")).toHaveLength(1);
      expect(uploads[0].id).toBe("mem-draft.png");
      expect(uploads[0].pending).toBe(true);
    });

    it("markUploadsSent clears pending so the chip disappears but the file remains", () => {
      useFileStore.getState().addSessionUploads([pendingUpload("note.txt")]);

      useFileStore.getState().markUploadsSent();

      const uploads = useFileStore.getState().sessionUploads;
      expect(uploads).toHaveLength(1);
      expect(uploads[0].pending).toBe(false);
    });
  });

  describe("hydrateUploads draft restoration", () => {
    it("restores a chip for an attached-but-unsent file after a reload (memory empty)", async () => {

      saveDraftUploads(SESSION_ID, ["/uploads/draft.png"]);
      stubUploadsFetch([uploaded("draft.png"), uploaded("leftover.csv")]);

      await useFileStore.getState().hydrateUploads(SESSION_ID);

      const uploads = useFileStore.getState().sessionUploads;
      const draft = uploads.find((u) => u.path === "/uploads/draft.png");
      const leftover = uploads.find((u) => u.path === "/uploads/leftover.csv");
      expect(draft?.pending).toBe(true);                      
      expect(leftover?.pending).toBe(false);                                       
    });

    it("self-heals: a drafted path that chat history shows was sent is pruned, not shown as a chip", async () => {

      saveDraftUploads(SESSION_ID, ["/uploads/sent.png"]);
      useSessionStore.setState({
        messages: [{ role: "user", text: "look at this", uploadPaths: ["/uploads/sent.png"] }],
      });
      stubUploadsFetch([uploaded("sent.png")]);

      await useFileStore.getState().hydrateUploads(SESSION_ID);

      const uploads = useFileStore.getState().sessionUploads;
      expect(uploads[0].pending).toBe(false);

      expect(getSavedDraftUploads(SESSION_ID)).toEqual([]);
    });

    it("shows no chip for a drafted path the server does not have", async () => {

      saveDraftUploads(SESSION_ID, ["/uploads/gone.png"]);
      stubUploadsFetch([uploaded("present.png")]);

      await useFileStore.getState().hydrateUploads(SESSION_ID);

      const uploads = useFileStore.getState().sessionUploads;
      expect(uploads.map((u) => u.path)).toEqual(["/uploads/present.png"]);
      expect(uploads[0].pending).toBe(false);
    });

    it("forgets a restored attachment whose file is gone", async () => {
      saveDraftUploads(SESSION_ID, ["/uploads/gone.png"]);
      useFileStore.getState().restoreUploads(SESSION_ID);
      expect(useFileStore.getState().sessionUploads).toHaveLength(1);
      stubUploadsFetch([]);

      await useFileStore.getState().hydrateUploads(SESSION_ID);

      expect(useFileStore.getState().sessionUploads).toEqual([]);
      expect(getSavedDraftUploads(SESSION_ID)).toEqual([]);
    });

    it("ignores a listing from before a switch away and back", async () => {
      let answer: ((r: Response) => void) | undefined;
      globalThis.fetch = vi.fn(() => new Promise<Response>((r) => { answer = r; })) as unknown as typeof fetch;
      const old = useFileStore.getState().hydrateUploads(SESSION_ID);
      useFileStore.getState().reset();
      saveDraftUploads(SESSION_ID, ["/uploads/other-tab.png"]);
      useFileStore.getState().restoreUploads(SESSION_ID);
      answer?.(new Response(JSON.stringify({ files: [] })));
      await old;

      expect(getSavedDraftUploads(SESSION_ID)).toEqual(["/uploads/other-tab.png"]);
      expect(useFileStore.getState().sessionUploads).toHaveLength(1);
    });

    it("does not erase a draft path another tab saved while this listing was in flight", async () => {

      saveDraftUploads(SESSION_ID, ["/uploads/theirs.png"]);
      stubUploadsFetch([uploaded("mine.png")]);

      await useFileStore.getState().hydrateUploads(SESSION_ID);

      expect(getSavedDraftUploads(SESSION_ID)).toEqual(["/uploads/theirs.png"]);
    });
  });
});

/**
 * docs/294 reqs 1-4 — an upload listing is a snapshot, and `hydrateUploads`
 * treats it as authority: it prunes the persisted draft set and rebuilds every
 * non-pending chip. An answer that is no longer current must not get that
 * authority, because the damage is invisible — `pendingInMemory` keeps the chip
 * on screen and the attachment is only missing at the next reload.
 */
describe("hydrateUploads — an out-of-date listing is never applied", () => {
  const OTHER_SESSION = "session-2";

  beforeEach(() => {
    localStorage.clear();
    useFileStore.getState().reset();
    useSessionStore.setState({ messages: [], sessionId: SESSION_ID });
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("refuses a listing for a session the user has left (req 2)", async () => {

    saveDraftUploads(OTHER_SESSION, ["/uploads/theirs.png"]);
    stubUploadsFetch([uploaded("theirs.png")]);

    await useFileStore.getState().hydrateUploads(OTHER_SESSION);

    expect(useFileStore.getState().sessionUploads).toEqual([]);
  });

  it("refuses a listing superseded by a newer one, and does not refetch (req 3)", async () => {
    let calls = 0;
    const resolvers: (() => void)[] = [];
    globalThis.fetch = vi.fn(async () => {
      const mine = ++calls;
      await new Promise<void>((r) => resolvers.push(r));

      return new Response(
        JSON.stringify({ files: mine === 1 ? [uploaded("old.png")] : [uploaded("new.png")] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const first = useFileStore.getState().hydrateUploads(SESSION_ID);
    const second = useFileStore.getState().hydrateUploads(SESSION_ID);
    // Let the OLDER one answer last — the race this guards.
    resolvers[1]();
    resolvers[0]();
    await Promise.all([first, second]);

    const names = useFileStore.getState().sessionUploads.map((u) => u.name);
    expect(names).toEqual(["new.png"]);

    expect(calls).toBe(2);
  });

  it("refetches when an upload landed while the listing was in flight (req 1)", async () => {

    saveDraftUploads(SESSION_ID, ["/uploads/late.png"]);
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      const mine = ++calls;
      if (mine === 1) {

        noteUploadsChanged(SESSION_ID);
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ files: [uploaded("late.png")] }), { status: 200 });
    }) as unknown as typeof fetch;

    await useFileStore.getState().hydrateUploads(SESSION_ID);
    await vi.waitFor(() => expect(calls).toBe(2));
    await vi.waitFor(() =>
      expect(useFileStore.getState().sessionUploads.map((u) => u.name)).toEqual(["late.png"]),
    );

    expect(getSavedDraftUploads(SESSION_ID)).toEqual(["/uploads/late.png"]);
    expect(useFileStore.getState().sessionUploads[0].pending).toBe(true);
  });

  it("is not disturbed by a change in a session the user has left (req 1)", async () => {

    let listings = 0;
    globalThis.fetch = vi.fn(async () => {
      listings++;
      noteUploadsChanged(OTHER_SESSION);
      return new Response(JSON.stringify({ files: [uploaded("mine.png")] }), { status: 200 });
    }) as unknown as typeof fetch;

    await useFileStore.getState().hydrateUploads(SESSION_ID);

    expect(listings).toBe(1);
    expect(useFileStore.getState().sessionUploads.map((u) => u.name)).toEqual(["mine.png"]);
  });

  it("gives up refetching rather than chasing a churning session (req 1)", async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls++;

      if (calls <= 10) noteUploadsChanged(SESSION_ID);
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    await useFileStore.getState().hydrateUploads(SESSION_ID);

    await new Promise((r) => setTimeout(r, 100));
    const settled = calls;
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toBe(settled);

    expect(calls).toBe(4);
  });
});

describe("file-store /persist files", () => {
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    useFileStore.getState().reset();
    useSessionStore.setState({ sessionId: SESSION_ID });
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("drops a tree listing for a session the user has left", async () => {
    globalThis.fetch = vi.fn(async () => {
      useSessionStore.setState({ sessionId: "session-2" });
      return new Response(JSON.stringify({
        tree: [{ name: "a.ts", path: "a.ts", type: "file" }],
        persist: [{ name: "a.md", path: "/persist/a.md", type: "file" }],
      }), { status: 200 });
    }) as unknown as typeof fetch;

    await useFileStore.getState().fetchTree(SESSION_ID);

    expect(useFileStore.getState().tree).toEqual([]);
    expect(useFileStore.getState().persistTree).toEqual([]);
  });

  it("keeps the /persist tree that the tree listing returns", async () => {
    const persist = [{ name: "a.md", path: "/persist/a.md", type: "file" as const }];
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ tree: [], persist }), { status: 200 }),
    ) as unknown as typeof fetch;

    await useFileStore.getState().fetchTree(SESSION_ID);

    expect(useFileStore.getState().persistTree).toEqual(persist);
  });

  it("opens a /persist file through its encoded absolute path", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ content: "x", size: 1 }), { status: 200 }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await useFileStore.getState().openPreview(SESSION_ID, "/persist/my notes/a.md");
    await useFileStore.getState().openPreview(SESSION_ID, "/persist/chart.html");

    expect(fetchMock.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
      `/api/sessions/${SESSION_ID}/docs/%2Fpersist/my%20notes/a.md`,
      `/api/sessions/${SESSION_ID}/files/%2Fpersist/chart.html`,
    ]);
  });
});

describe("file-store answers that arrive late", () => {
  const realFetch = globalThis.fetch;
  let answers: Map<string, (body: unknown) => void>;

  beforeEach(() => {
    useFileStore.getState().reset();
    useSessionStore.setState({ sessionId: SESSION_ID });
    answers = new Map();
    globalThis.fetch = vi.fn((url: string) => new Promise<Response>((resolve) => {
      answers.set(url, (body) => resolve(new Response(JSON.stringify(body), { status: 200 })));
    })) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("keep the doc that was opened last, also across a session change", async () => {
    const first = useFileStore.getState().openPreview("session-1", "docs/plan.md");
    useFileStore.getState().reset();
    const second = useFileStore.getState().openPreview("session-2", "docs/plan.md");
    answers.get("/api/sessions/session-2/docs/docs/plan.md")!({ content: "second" });
    await second;
    answers.get("/api/sessions/session-1/docs/docs/plan.md")!({ content: "first" });
    await first;
    expect(useFileStore.getState().previewContent).toBe("second");
  });

  it("keep the linked section, and drop it when the document cannot be read or another opens", async () => {
    const opened = useFileStore.getState().openPreview(SESSION_ID, "a.md", { fragment: "risks" });
    answers.get(`/api/sessions/${SESSION_ID}/docs/a.md`)!({ content: "## Risks" });
    await opened;
    expect(useFileStore.getState().previewFragment).toBe("risks");

    const next = useFileStore.getState().openPreview(SESSION_ID, "b.md");
    expect(useFileStore.getState().previewFragment).toBeNull();
    answers.get(`/api/sessions/${SESSION_ID}/docs/b.md`)!({ content: "b" });
    await next;

    globalThis.fetch = vi.fn(() => Promise.resolve(new Response("", { status: 404 }))) as unknown as typeof fetch;
    await useFileStore.getState().openPreview(SESSION_ID, "missing.md", { fragment: "risks" });
    expect(useFileStore.getState().previewFragment).toBeNull();
  });

  it("do not fill a preview that was closed, or one shown with its own content", async () => {
    const closed = useFileStore.getState().openPreview(SESSION_ID, "a.ts");
    useFileStore.getState().closePreview();
    answers.get(`/api/sessions/${SESSION_ID}/files/a.ts`)!({ content: "late" });
    await closed;
    expect(useFileStore.getState().previewContent).toBeNull();

    const replaced = useFileStore.getState().openPreview(SESSION_ID, "b.ts");
    useFileStore.getState().openPreviewWithContent("c.md", "own content", "markdown");
    answers.get(`/api/sessions/${SESSION_ID}/files/b.ts`)!({ content: "late" });
    await replaced;
    expect(useFileStore.getState().previewContent).toBe("own content");
  });

  it("do not put one file's text into the editor of another file", async () => {
    const first = useFileStore.getState().openEditor(SESSION_ID, "a.ts");
    const second = useFileStore.getState().openEditor(SESSION_ID, "b.ts");
    answers.get(`/api/sessions/${SESSION_ID}/files/b.ts`)!({ content: "b" });
    await second;
    answers.get(`/api/sessions/${SESSION_ID}/files/a.ts`)!({ content: "a" });
    await first;
    expect(useFileStore.getState()).toMatchObject({ editFile: "b.ts", editContent: "b", editOriginalContent: "b" });
  });

  it("drop the docs list and the skills of a session the user has left", async () => {
    const docs = useFileStore.getState().fetchDocs(SESSION_ID);
    const skills = useFileStore.getState().fetchSkills(SESSION_ID);
    useSessionStore.setState({ sessionId: "session-2" });
    answers.get(`/api/sessions/${SESSION_ID}/docs`)!({ docs: [{ path: "a.md", title: "A" }] });
    answers.get(`/api/sessions/${SESSION_ID}/skills`)!({ skills: [{ name: "a" }] });
    await Promise.all([docs, skills]);
    expect(useFileStore.getState().docFiles).toEqual([]);
    expect(useFileStore.getState().skills).toEqual([]);
  });

  it("keep the newest docs list when the user comes back to a session", async () => {
    const resolvers: ((body: unknown) => void)[] = [];
    globalThis.fetch = vi.fn(() => new Promise<Response>((resolve) => {
      resolvers.push((body) => resolve(new Response(JSON.stringify(body), { status: 200 })));
    })) as unknown as typeof fetch;
    const older = useFileStore.getState().fetchDocs(SESSION_ID);
    const newer = useFileStore.getState().fetchDocs(SESSION_ID);
    resolvers[1]({ docs: [{ path: "new.md", title: "New" }] });
    await newer;
    resolvers[0]({ docs: [{ path: "old.md", title: "Old" }] });
    await older;
    expect(useFileStore.getState().docFiles.map((d) => d.path)).toEqual(["new.md"]);
  });

  it("say that a file could not be read, instead of loading without end", async () => {
    globalThis.fetch = vi.fn(async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;
    await useFileStore.getState().openPreview(SESSION_ID, "missing.ts");
    expect(useFileStore.getState()).toMatchObject({ previewContent: "Failed to load file.", previewLoading: false });
  });

  it("saves a file with a # in its name under its full name", async () => {
    const opening = useFileStore.getState().openEditor(SESSION_ID, "docs/issue-#42.md");
    const url = `/api/sessions/${SESSION_ID}/files/docs/issue-%2342.md`;
    answers.get(url)!({ content: "x" });
    await opening;
    void useFileStore.getState().saveEditor(SESSION_ID).catch(() => {});
    expect(globalThis.fetch).toHaveBeenLastCalledWith(url, expect.objectContaining({ method: "PUT" }));
  });
});
