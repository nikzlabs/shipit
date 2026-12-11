import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useUiStore } from "../stores/ui-store.js";
import {
  showUnsavedCommentToast,
  restoreUnsavedCommentToast,
  resetUnsavedCommentsForTest,
} from "./unsaved-comment-toast.js";

const copyText = vi.fn((_value: string) => Promise.resolve(true));
vi.mock("./copy-text.js", () => ({ copyText: (value: string) => copyText(value) }));

const KEY = "shipit:unsaved-comments";
const stored = (): { sessionId: string; filePath: string; text: string }[] =>
  JSON.parse(localStorage.getItem(KEY) ?? "[]") as { sessionId: string; filePath: string; text: string }[];
const fail = (text: string, filePath = "docs/a.md") => { showUnsavedCommentToast({ sessionId: "s1", filePath, text }); };

async function copyAll(): Promise<void> {
  useUiStore.getState().toast?.action?.onClick();
  await vi.waitFor(() => { expect(copyText).toHaveBeenCalled(); });
  await Promise.resolve();
}

describe("unsaved comment toast", () => {
  beforeEach(() => {
    resetUnsavedCommentsForTest();
    useUiStore.getState().setToast(null);
    copyText.mockReset();
    copyText.mockResolvedValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetUnsavedCommentsForTest();
  });

  it("shows the text with its file until dismissed, and stores it with its session and file", () => {
    fail("first");
    const toast = useUiStore.getState().toast;
    expect(toast?.message).toContain("first");
    expect(toast?.message).toContain("docs/a.md");
    expect(toast?.duration).toBe(Infinity);
    expect(stored()).toMatchObject([{ sessionId: "s1", filePath: "docs/a.md", text: "first" }]);
  });

  it("keeps the text stored after the toast is dismissed, and shows it again on page load", () => {
    fail("first");
    useUiStore.getState().setToast(null);
    restoreUnsavedCommentToast();
    expect(useUiStore.getState().toast?.message).toContain("first");
  });

  it("shows nothing on page load when nothing is stored", () => {
    restoreUnsavedCommentToast();
    expect(useUiStore.getState().toast).toBeNull();
  });

  it("collects several failures and removes them once copied", async () => {
    fail("first");
    fail("second", "src/b.ts");
    expect(useUiStore.getState().toast?.message).toContain("2 comments");
    await copyAll();
    expect(copyText).toHaveBeenCalledWith("first\n\nsecond");
    expect(stored()).toEqual([]);
  });

  it("removes only the texts it copied, not one that arrived after the toast was shown", async () => {
    fail("first");
    const toast = useUiStore.getState().toast;
    // Another tab adds an entry while this toast is up.
    localStorage.setItem(KEY, JSON.stringify([...stored(), { id: "other", sessionId: "s2", filePath: "x.md", text: "other tab" }]));
    toast?.action?.onClick();
    await vi.waitFor(() => { expect(copyText).toHaveBeenCalledWith("first"); });
    await Promise.resolve();
    expect(stored().map((e) => e.text)).toEqual(["other tab"]);
  });

  it("comes back with every uncopied text when copying fails", async () => {
    vi.useFakeTimers();
    try {
      copyText.mockResolvedValueOnce(false);
      const long = "x".repeat(300);
      fail(long);
      useUiStore.getState().toast?.action?.onClick();
      useUiStore.getState().setToast(null);
      fail("second");
      await vi.advanceTimersByTimeAsync(400);
      const message = useUiStore.getState().toast?.message ?? "";
      expect(message).toContain(long);
      expect(message).toContain("second");
      expect(stored()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still keeps the text in memory when localStorage cannot be written", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    fail("first");
    useUiStore.getState().setToast(null);
    restoreUnsavedCommentToast();
    expect(useUiStore.getState().toast?.message).toContain("first");
    await copyAll();
    expect(copyText).toHaveBeenCalledWith("first");
  });
});
