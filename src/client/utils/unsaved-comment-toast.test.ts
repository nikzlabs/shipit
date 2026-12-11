import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useUiStore } from "../stores/ui-store.js";
import { showUnsavedCommentToast } from "./unsaved-comment-toast.js";

const copyText = vi.fn((_value: string) => Promise.resolve(true));
vi.mock("./copy-text.js", () => ({ copyText: (value: string) => copyText(value) }));

async function copyAll(): Promise<void> {
  useUiStore.getState().toast?.action?.onClick();
  await vi.waitFor(() => { expect(copyText).toHaveBeenCalled(); });
  await Promise.resolve();
}

describe("showUnsavedCommentToast", () => {
  beforeEach(() => {
    useUiStore.getState().setToast(null);
    copyText.mockClear();
  });
  afterEach(async () => {
    // Drain what a test left unsaved, so the next one starts empty.
    copyText.mockResolvedValue(true);
    if (useUiStore.getState().toast) await copyAll();
    useUiStore.getState().setToast(null);
  });

  it("shows the text until dismissed and copies it", async () => {
    showUnsavedCommentToast("first");
    const toast = useUiStore.getState().toast;
    expect(toast?.message).toContain("first");
    expect(toast?.duration).toBe(Infinity);
    await copyAll();
    expect(copyText).toHaveBeenCalledWith("first");
  });

  it("collects a second failure instead of replacing the first", async () => {
    showUnsavedCommentToast("first");
    showUnsavedCommentToast("second");
    expect(useUiStore.getState().toast?.message).toContain("2 comments");
    await copyAll();
    expect(copyText).toHaveBeenCalledWith("first\n\nsecond");
  });

  it("keeps a dismissed text for the next toast, and drops texts once copied", async () => {
    showUnsavedCommentToast("first");
    useUiStore.getState().setToast(null);
    showUnsavedCommentToast("second");
    await copyAll();
    expect(copyText).toHaveBeenLastCalledWith("first\n\nsecond");

    copyText.mockClear();
    showUnsavedCommentToast("third");
    await copyAll();
    expect(copyText).toHaveBeenLastCalledWith("third");
  });

  it("comes back with every uncopied text when copying fails, even if another failure arrived", async () => {
    vi.useFakeTimers();
    try {
      copyText.mockResolvedValueOnce(false);
      const long = "x".repeat(300);
      showUnsavedCommentToast(long);
      useUiStore.getState().toast?.action?.onClick();
      useUiStore.getState().setToast(null);
      showUnsavedCommentToast("second");
      await vi.advanceTimersByTimeAsync(400);
      const message = useUiStore.getState().toast?.message ?? "";
      expect(message).toContain(long);
      expect(message).toContain("second");
    } finally {
      vi.useRealTimers();
    }
  });
});
