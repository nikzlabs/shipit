import { describe, it, expect, afterEach, vi } from "vitest";
import { render, cleanup, waitFor } from "@testing-library/react";
import { CodeEditor } from "./CodeEditor.js";
import { useFileReviewStore } from "../../stores/file-review-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import { resetUnsavedCommentsForTest } from "../../utils/unsaved-comment-toast.js";
import type { createCommentWidgetManager } from "../MonacoCommentWidgets.js";

type Options = Parameters<typeof createCommentWidgetManager>[1];
const captured: Options[] = [];

vi.mock("monaco-editor", () => ({
  editor: { create: () => ({ dispose: vi.fn(), getModel: () => null }) },
}));
vi.mock("../MonacoCommentWidgets.js", () => ({
  createCommentWidgetManager: (_editor: unknown, options: Options) => {
    captured.push(options);
    return { setComments: vi.fn(), openCommentInput: vi.fn(), dispose: vi.fn() };
  },
}));

describe("CodeEditor comment wiring", () => {
  const original = useFileReviewStore.getState().editComment;
  afterEach(() => {
    cleanup();
    captured.length = 0;
    useFileReviewStore.setState({ editComment: original, composingByKey: {} });
  });

  async function mount(): Promise<Options> {
    render(<CodeEditor filePath="src/a.ts" content="x" sessionId="s1" comments={[]} />);
    await waitFor(() => { expect(captured.length).toBeGreaterThan(0); });
    return captured[captured.length - 1];
  }

  it("passes a failed edit back to the widget", async () => {
    useFileReviewStore.setState({ editComment: vi.fn(() => Promise.resolve(false)) });
    const options = await mount();
    await expect(options.onEditComment("c1", "new")).resolves.toBe(false);
  });

  it("sends text from a save that failed after its box closed to the recovery toast", async () => {
    useUiStore.setState({ toast: null });
    resetUnsavedCommentsForTest();
    const options = await mount();
    options.onUnsavedText?.("rescue me");
    expect(useUiStore.getState().toast?.message).toContain("rescue me");
    expect(useUiStore.getState().toast?.message).toContain("src/a.ts");
    expect(JSON.parse(localStorage.getItem("shipit:unsaved-comments") ?? "[]")).toMatchObject([
      { sessionId: "s1", filePath: "src/a.ts", text: "rescue me" },
    ]);
    resetUnsavedCommentsForTest();
  });

  it("reports composing under its own view id", async () => {
    const options = await mount();
    options.onInputOpenChange?.(true);
    expect(useFileReviewStore.getState().composingByKey["s1::src/a.ts"]).toHaveLength(1);
  });
});
