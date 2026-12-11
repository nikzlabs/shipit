import { describe, it, expect, afterEach, vi } from "vitest";
import { render, cleanup, waitFor } from "@testing-library/react";
import { CodeEditor } from "./CodeEditor.js";
import { useFileReviewStore } from "../../stores/file-review-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import { resetUnsavedCommentsForTest } from "../../utils/unsaved-comment-toast.js";
import type { createCommentWidgetManager } from "../MonacoCommentWidgets.js";

type Options = Parameters<typeof createCommentWidgetManager>[1];
const captured: Options[] = [];
const managers: { setComments: ReturnType<typeof vi.fn> }[] = [];

const editors: {
  value: string;
  setValue: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  revealLineInCenter: ReturnType<typeof vi.fn>;
}[] = [];
vi.mock("monaco-editor", () => ({
  Range: function Range(this: { args: number[] }, ...args: number[]) { this.args = args; },
  editor: {
    create: (_el: unknown, opts: { value: string }) => {
      const ed = {
        value: opts.value,
        getValue: () => ed.value,
        setValue: vi.fn((v: string) => { ed.value = v; }),
        dispose: vi.fn(),
        getModel: () => null,
        revealLineInCenter: vi.fn(),
        setPosition: vi.fn(),
        createDecorationsCollection: vi.fn(() => ({ clear: vi.fn() })),
      };
      editors.push(ed);
      return ed;
    },
  },
}));
vi.mock("../MonacoCommentWidgets.js", () => ({
  createCommentWidgetManager: (_editor: unknown, options: Options) => {
    captured.push(options);
    const manager = { setComments: vi.fn(), openCommentInput: vi.fn(), dispose: vi.fn() };
    managers.push(manager);
    return manager;
  },
}));

describe("CodeEditor comment wiring", () => {
  const original = useFileReviewStore.getState().editComment;
  afterEach(() => {
    cleanup();
    captured.length = 0;
    editors.length = 0;
    managers.length = 0;
    useFileReviewStore.setState({ editComment: original, composingByKey: {} });
  });

  it("updates the text in place when the file changes, keeping the editor and its open comment boxes", async () => {
    const comments: { id: string; kind: "line"; line: number; text: string }[] = [];
    const { rerender } = render(<CodeEditor filePath="src/a.ts" content="one" sessionId="s1" comments={comments} />);
    await waitFor(() => { expect(editors).toHaveLength(1); });
    rerender(<CodeEditor filePath="src/a.ts" content="two" sessionId="s1" comments={comments} />);

    expect(editors).toHaveLength(1);
    expect(editors[0].dispose).not.toHaveBeenCalled();
    expect(editors[0].setValue).toHaveBeenCalledWith("two");
    expect(captured).toHaveLength(1);
    // setValue clears Monaco's decorations, so the comment markers are applied again.
    expect(managers[0].setComments).toHaveBeenCalledTimes(2);
  });

  it("moves to another line without recreating the editor", async () => {
    const comments: { id: string; kind: "line"; line: number; text: string }[] = [];
    const { rerender } = render(<CodeEditor filePath="src/a.ts" content="x" sessionId="s1" comments={comments} revealLine={1} />);
    await waitFor(() => { expect(editors).toHaveLength(1); });
    rerender(<CodeEditor filePath="src/a.ts" content="x" sessionId="s1" comments={comments} revealLine={5} />);

    expect(editors).toHaveLength(1);
    expect(editors[0].dispose).not.toHaveBeenCalled();
    expect(editors[0].revealLineInCenter).toHaveBeenLastCalledWith(5);
  });

  it("sets new content before revealing a line that only exists in it", async () => {
    const comments: { id: string; kind: "line"; line: number; text: string }[] = [];
    const { rerender } = render(<CodeEditor filePath="src/a.ts" content="short" sessionId="s1" comments={comments} revealLine={1} />);
    await waitFor(() => { expect(editors).toHaveLength(1); });
    rerender(<CodeEditor filePath="src/a.ts" content="much longer" sessionId="s1" comments={comments} revealLine={80} />);

    const setAt = editors[0].setValue.mock.invocationCallOrder[0];
    const revealAt = editors[0].revealLineInCenter.mock.invocationCallOrder.at(-1) ?? 0;
    expect(setAt).toBeLessThan(revealAt);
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
