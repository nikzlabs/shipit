import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { openInPresent } from "./open-in-present.js";
import { useFileReviewStore } from "../stores/file-review-store.js";
import { useFileStore } from "../stores/file-store.js";
import { usePresentStore } from "../stores/present-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";

const ENTRY = {
  presentId: "pres_plan",
  mimeType: "text/markdown",
  filePath: "docs/1-x/plan.md",
  createdAt: "2026-12-25T00:00:00.000Z",
};

function respond(status: number, body: unknown) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  useSessionStore.setState({ sessionId: "sess-1" });
  usePresentStore.getState().reset();
  usePresentStore.getState().addOrReplace({ ...ENTRY, presentId: "other", filePath: "other.html" });
  useUiStore.setState({ rightTab: "docs", mobilePanel: "chat" });
  useFileStore.setState({ previewFile: ENTRY.filePath, previewType: "markdown", previewContent: "# Plan" });
});

afterEach(() => {
  vi.unstubAllGlobals();
  useFileStore.getState().closePreview();
  useSessionStore.setState({ sessionId: undefined });
});

describe("openInPresent", () => {
  it("shows the document in the Present tab and closes the dialog", async () => {
    const fetchMock = respond(200, ENTRY);
    await openInPresent(ENTRY.filePath);

    expect(fetchMock.mock.calls[0][0]).toBe("/api/sessions/sess-1/present");
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ file: ENTRY.filePath });
    const present = usePresentStore.getState();
    expect(present.presentations[present.activePresentIndex].presentId).toBe("pres_plan");
    expect(useUiStore.getState()).toMatchObject({ rightTab: "present", mobilePanel: "preview" });
    expect(useFileStore.getState().previewFile).toBeNull();
  });

  it("leaves no unseen badge and keeps the user's place when the broadcast of the same entry arrives second", async () => {
    respond(200, ENTRY);
    await openInPresent(ENTRY.filePath);
    usePresentStore.getState().setActiveIndex(0);
    usePresentStore.getState().addOrReplace(ENTRY);
    expect(usePresentStore.getState()).toMatchObject({ unseenCount: 0, activePresentIndex: 0 });
    expect(usePresentStore.getState().presentations).toHaveLength(2);
  });

  it("keeps a newer revision that arrived before the response", async () => {
    respond(200, ENTRY);
    const newer = { ...ENTRY, title: "Newer", createdAt: "2026-12-25T00:00:01.000Z" };
    usePresentStore.getState().addOrReplace(newer);
    await openInPresent(ENTRY.filePath);
    expect(usePresentStore.getState().presentations[1]).toMatchObject(newer);
  });

  it("keeps the dialog open when a comment was started during the request", async () => {
    respond(200, ENTRY);
    useFileReviewStore.setState({ composingByKey: { [`sess-1::${ENTRY.filePath}`]: ["editor"] } });
    expect(await openInPresent(ENTRY.filePath)).toContain("Finish your comment");
    expect(useFileStore.getState().previewFile).toBe(ENTRY.filePath);
    useFileReviewStore.setState({ composingByKey: {} });
  });

  it.each([
    ["/docs/1-x/plan.md", "docs/1-x/plan.md"],
    ["/persist/plan.md", "/persist/plan.md"],
  ])("presents %s as %s", async (opened, sent) => {
    useFileStore.setState({ previewFile: opened });
    const fetchMock = respond(200, { ...ENTRY, filePath: sent });
    await openInPresent(opened);
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ file: sent });
  });

  it("keeps the dialog open and says why when it fails", async () => {
    respond(404, { error: "Session is not active" });
    expect(await openInPresent(ENTRY.filePath)).toContain("Session is not active");
    expect(useFileStore.getState().previewFile).toBe(ENTRY.filePath);
    expect(useUiStore.getState().rightTab).toBe("docs");  });

  it.each([
    ["closed the dialog", () => useFileStore.getState().closePreview()],
    ["switched session", () => useSessionStore.setState({ sessionId: "sess-2" })],
  ])("does not move the user when they %s during the request", async (_name, leave) => {
    respond(200, ENTRY);
    const pending = openInPresent(ENTRY.filePath);
    leave();
    await pending;
    expect(useUiStore.getState().rightTab).toBe("docs");
    expect(usePresentStore.getState().presentations).toHaveLength(1);
  });
});
