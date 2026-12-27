import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { renderHook, cleanup, act } from "@testing-library/react";
import { useFileReviewControls } from "./use-file-review-controls.js";
import { useFileReviewStore } from "../stores/file-review-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";
import type { AgentOption } from "../agent-types.js";
import type { FileReview } from "../../server/shared/types.js";

const claude: AgentOption = {
  id: "claude", name: "Claude Code", installed: true, hasRunnableModels: true,
  models: ["sonnet"], supportsReview: true,
};
const codex: AgentOption = {
  id: "codex", name: "Codex", installed: true, hasRunnableModels: true,
  models: ["gpt"], supportsReview: false,
};

beforeEach(() => {

  vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok: true, status: 200, json: async () => ({ id: "d1", comments: [], reviews: [] }),
  } as unknown as Response);
  useSessionStore.getState().setSessionId("sess_1");
  useUiStore.getState().setAgentList([claude, codex]);
  useUiStore.getState().setActiveAgentId("claude");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useFileReviewStore.setState({ draftByKey: {}, historyByKey: {}, composingByKey: {} });
  useSessionStore.getState().setSessionId(undefined);
  useUiStore.getState().setToast(null);
  useUiStore.getState().setAgentList([]);
  useUiStore.getState().setActiveAgentId("claude");
});

function seedDraft() {
  act(() => {
    useFileReviewStore.setState({
      draftByKey: {
        "sess_1::docs/x.md": {
          id: "d1",
          sessionId: "sess_1",
          filePath: "docs/x.md",
          status: "draft",
          comments: [{
            id: "c1", kind: "selection", quotedText: "q", contextBefore: "", contextAfter: "",
            text: "note",
          }],
          createdAt: "", updatedAt: "",
        } as unknown as FileReview,
      },
    });
  });
}

describe("useFileReviewControls — reviewable gate", () => {
  it("is true for a workspace-relative markdown file", () => {
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x" }),
    );
    expect(result.current.reviewable).toBe(true);
  });

  it("is false for an absolute (/persist) artifact", () => {
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "/persist/x.html", kind: "html", content: "<h1/>" }),
    );
    expect(result.current.reviewable).toBe(false);
  });

  it("is false for a non-reviewable kind (image)", () => {
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.png", kind: "image", content: "data:..." }),
    );
    expect(result.current.reviewable).toBe(false);
  });
});

describe("useFileReviewControls — showAskReview gate", () => {
  it("shows for a reviewable file when the active agent supports review", () => {
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x", onAskAgentReview: () => {} }),
    );
    expect(result.current.showAskReview).toBe(true);
  });

  it("hides when the active agent does not support review (Codex)", () => {
    useUiStore.getState().setActiveAgentId("codex");
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x", onAskAgentReview: () => {} }),
    );
    expect(result.current.showAskReview).toBe(false);
  });

  it("hides when no onAskAgentReview handler is supplied", () => {
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x" }),
    );
    expect(result.current.showAskReview).toBe(false);
  });

  it("hides for a source view over the 10 KB cap", () => {
    const big = "x".repeat(11 * 1024);
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.html", kind: "html", content: big, onAskAgentReview: () => {} }),
    );
    expect(result.current.showAskReview).toBe(false);
  });

  it("allows a source view under the cap (html as code review)", () => {
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.html", kind: "html", content: "<h1/>", onAskAgentReview: () => {} }),
    );
    expect(result.current.showAskReview).toBe(true);
  });
});

describe("useFileReviewControls — canSend", () => {
  it("is false with no draft comments even when a handler exists", () => {
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x", onSendComments: () => {} }),
    );
    expect(result.current.commentCount).toBe(0);
    expect(result.current.canSend).toBe(false);
  });

  it("is false while a comment editor is open, even with draft comments", async () => {
    const onSendComments = vi.fn();
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x", onSendComments }),
    );

    seedDraft();
    expect(result.current.canSend).toBe(true);

    act(() => {
      useFileReviewStore.getState().setComposing("sess_1", "docs/x.md", "view-a", true);
    });
    expect(result.current.composing).toBe(true);
    expect(result.current.canSend).toBe(false);

    act(() => { result.current.handleSend(); });
    expect(result.current.sendDialogOpen).toBe(false);
    await act(async () => { await result.current.confirmSend(); });
    expect(onSendComments).not.toHaveBeenCalled();

    seedDraft();
    act(() => {
      useFileReviewStore.getState().setComposing("sess_1", "docs/x.md", "view-a", false);
    });
    expect(result.current.canSend).toBe(true);

    act(() => {
      useFileReviewStore.getState().setComposing("sess_1", "docs/x.md", "view-a", true);
      useFileReviewStore.getState().setComposing("sess_1", "docs/x.md", "view-b", true);
      useFileReviewStore.getState().setComposing("sess_1", "docs/x.md", "view-a", false);
    });
    expect(result.current.composing).toBe(true);
    expect(result.current.canSend).toBe(false);

    act(() => {
      useFileReviewStore.getState().setComposing("sess_1", "docs/x.md", "view-b", false);
    });
    expect(result.current.canSend).toBe(true);
  });
});

describe("useFileReviewControls — send dialog", () => {
  it("opens the dialog instead of sending", () => {
    const onSendComments = vi.fn();
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x", onSendComments }),
    );
    seedDraft();

    expect(result.current.sendDialogOpen).toBe(false);
    act(() => { result.current.handleSend(); });
    expect(result.current.sendDialogOpen).toBe(true);
    expect(onSendComments).not.toHaveBeenCalled();
  });

  it("does not open the dialog with an empty draft", () => {
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x", onSendComments: vi.fn() }),
    );
    act(() => { result.current.handleSend(); });
    expect(result.current.sendDialogOpen).toBe(false);
  });

  it("keeps the typed note when the dialog is cancelled", () => {
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x", onSendComments: vi.fn() }),
    );
    seedDraft();

    act(() => { result.current.handleSend(); });
    act(() => { result.current.setNote("keep the structure"); });
    act(() => { result.current.closeSendDialog(); });

    expect(result.current.sendDialogOpen).toBe(false);
    expect(result.current.note).toBe("keep the structure");
  });

  it("confirmSend passes the note to sendDraft and closes the dialog", async () => {
    const onSendComments = vi.fn();
    const sendDraft = vi.fn().mockResolvedValue({
      prompt: "p", filePath: "docs/x.md", commentCount: 1,
    });
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x", onSendComments }),
    );
    seedDraft();
    act(() => { useFileReviewStore.setState({ sendDraft }); });

    act(() => { result.current.handleSend(); });
    act(() => { result.current.setNote("  overall: close  "); });
    await act(async () => { await result.current.confirmSend(); });

    expect(sendDraft).toHaveBeenCalledWith("sess_1", "docs/x.md", "  overall: close  ");
    expect(onSendComments).toHaveBeenCalledWith({
      prompt: "p", filePaths: ["docs/x.md"], commentCount: 1,
    });
    expect(result.current.sendDialogOpen).toBe(false);
    expect(result.current.note).toBe("");
  });

  it("ignores a second confirm while the first send is in flight", async () => {
    const onSendComments = vi.fn();

    let release: (v: unknown) => void = () => {};
    const pending = new Promise((r) => { release = r; });
    const sendDraft = vi.fn().mockImplementation(async () => {
      await pending;
      return { prompt: "p", filePath: "docs/x.md", commentCount: 1 };
    });
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x", onSendComments }),
    );
    seedDraft();
    act(() => { useFileReviewStore.setState({ sendDraft }); });

    act(() => { result.current.handleSend(); });
    act(() => { void result.current.confirmSend(); });
    expect(result.current.sending).toBe(true);

    await act(async () => { await result.current.confirmSend(); });
    expect(sendDraft).toHaveBeenCalledTimes(1);

    await act(async () => { release(null); await pending; });
    expect(sendDraft).toHaveBeenCalledTimes(1);
    expect(onSendComments).toHaveBeenCalledTimes(1);
    expect(result.current.sending).toBe(false);
  });

  it("drops the dialog and the note when the file changes", () => {
    const { result, rerender } = renderHook(
      ({ filePath }) => useFileReviewControls({
        filePath, kind: "markdown", content: "# x", onSendComments: vi.fn(),
      }),
      { initialProps: { filePath: "docs/x.md" } },
    );
    seedDraft();

    act(() => { result.current.handleSend(); });
    act(() => { result.current.setNote("this is about file A"); });
    expect(result.current.sendDialogOpen).toBe(true);

    rerender({ filePath: "docs/other.md" });

    expect(result.current.sendDialogOpen).toBe(false);
    expect(result.current.note).toBe("");
  });

  it.each([
    ["succeeds", { prompt: "p", filePath: "docs/x.md", commentCount: 1 }, null],
    ["fails", null, "Couldn't send the review of docs/x.md. Your comments are still there."],
  ])("leaves the next file's dialog alone when the send of the previous one %s", async (_name, answer, toast) => {
    let release: (v: unknown) => void = () => {};
    const sendDraft = vi.fn(() => new Promise((r) => { release = r; }));
    const onSendComments = vi.fn();
    const { result, rerender } = renderHook(
      ({ filePath }) => useFileReviewControls({ filePath, kind: "markdown", content: "# x", onSendComments }),
      { initialProps: { filePath: "docs/x.md" } },
    );
    seedDraft();
    act(() => { useFileReviewStore.setState({ sendDraft: sendDraft as never }); });
    act(() => { result.current.handleSend(); });
    act(() => { void result.current.confirmSend(); });

    rerender({ filePath: "docs/other.md" });
    act(() => { result.current.setNote("for the other file"); });
    await act(async () => { release(answer); await Promise.resolve(); });

    expect(result.current.note).toBe("for the other file");
    expect(result.current.sendError).toBeNull();
    expect(onSendComments).toHaveBeenCalledTimes(answer ? 1 : 0);
    expect(useUiStore.getState().toast?.message ?? null).toBe(toast);
  });

  it("does not hand the review to the agent of a session opened during the send", async () => {
    let release: (v: unknown) => void = () => {};
    const sendDraft = vi.fn(() => new Promise((r) => { release = r; }));
    const onSendComments = vi.fn();
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x", onSendComments }),
    );
    seedDraft();
    act(() => { useFileReviewStore.setState({ sendDraft: sendDraft as never }); });
    act(() => { void result.current.confirmSend(); });
    act(() => { useSessionStore.getState().setSessionId("sess_2"); });
    await act(async () => { release({ prompt: "p", filePath: "docs/x.md", commentCount: 1 }); await Promise.resolve(); });

    expect(onSendComments).not.toHaveBeenCalled();
    expect(useUiStore.getState().toast?.message).toContain("did not reach the agent");
  });

  it("keeps the dialog open and reports the failure when the send fails", async () => {
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x", onSendComments: vi.fn() }),
    );
    seedDraft();
    act(() => { useFileReviewStore.setState({ sendDraft: vi.fn().mockResolvedValue(null) }); });

    act(() => { result.current.handleSend(); });
    await act(async () => { await result.current.confirmSend(); });

    expect(result.current.sendDialogOpen).toBe(true);
    expect(result.current.sendError).toBeTruthy();
    expect(result.current.sending).toBe(false);
  });

  it("keeps the note when the send fails", async () => {
    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x", onSendComments: vi.fn() }),
    );
    seedDraft();
    act(() => { useFileReviewStore.setState({ sendDraft: vi.fn().mockResolvedValue(null) }); });

    act(() => { result.current.handleSend(); });
    act(() => { result.current.setNote("do not lose me"); });
    await act(async () => { await result.current.confirmSend(); });

    expect(result.current.note).toBe("do not lose me");
  });
});

describe("useFileReviewControls — discardEmptyDraftNow", () => {
  /**
   * Regression guard (surfaced by `react-hooks/exhaustive-deps`): this callback
   * is captured at effect-setup by its callers, so the cleanup targets the
   * OUTGOING file. It therefore must not pre-check the captured `draft` — that
   * value can be arbitrarily stale, and the store is the authoritative
   * emptiness guard.
   */
  it("still discards when the draft arrived after the callback was captured", async () => {
    const discardEmptyDraft = vi.fn().mockResolvedValue(undefined);
    act(() => { useFileReviewStore.setState({ discardEmptyDraft }); });

    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x" }),
    );

    act(() => { useFileReviewStore.setState({ draftByKey: {} }); });
    const captured = result.current.discardEmptyDraftNow;

    act(() => {
      useFileReviewStore.setState({
        draftByKey: {
          "sess_1::docs/x.md": {
            id: "d1", sessionId: "sess_1", filePath: "docs/x.md",
            status: "draft", comments: [], createdAt: "", updatedAt: "",
          } as unknown as FileReview,
        },
      });
    });

    act(() => { captured(); });
    expect(discardEmptyDraft).toHaveBeenCalledWith("sess_1", "docs/x.md");
  });

  it("leaves the emptiness decision to the store", () => {
    const discardEmptyDraft = vi.fn().mockResolvedValue(undefined);
    act(() => { useFileReviewStore.setState({ discardEmptyDraft }); });

    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "docs/x.md", kind: "markdown", content: "# x" }),
    );
    act(() => { result.current.discardEmptyDraftNow(); });

    expect(discardEmptyDraft).toHaveBeenCalled();
  });

  it("does not call the store for a non-reviewable file", () => {
    const discardEmptyDraft = vi.fn().mockResolvedValue(undefined);
    act(() => { useFileReviewStore.setState({ discardEmptyDraft }); });

    const { result } = renderHook(() =>
      useFileReviewControls({ filePath: "/persist/x.html", kind: "html", content: "<h1/>" }),
    );
    act(() => { result.current.discardEmptyDraftNow(); });

    expect(discardEmptyDraft).not.toHaveBeenCalled();
  });
});
