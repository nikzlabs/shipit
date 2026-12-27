import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
// eslint-disable-next-line no-restricted-imports -- useEffect: the fake editor mounts and disposes like the real component
import { useEffect } from "react";
import { DiffPanel, type TurnDiffData } from "./DiffPanel.js";
import { useCommentStore } from "../stores/comment-store.js";
import { useSessionStore } from "../stores/session-store.js";

type MouseDown = (e: { target: { type: number; position: { lineNumber: number } } }) => void;
const clickMargin = new Map<string, () => void>();
const nothing = () => ({ dispose: () => {} });

function fakeEditor(name: string) {
  let attached = true;
  const zones = new Map<string, HTMLElement>();
  const modified = {
    getContentHeight: () => 100,
    onDidContentSizeChange: nothing,
    changeViewZones: (cb: (a: object) => void) => {
      // Like Monaco: without a model the callback does not run.
      if (!attached) return;
      cb({
        addZone: (zone: { domNode: HTMLElement }) => { const id = String(zones.size); zones.set(id, document.body.appendChild(zone.domNode)); return id; },
        removeZone: (id: string) => { zones.get(id)?.remove(); },
        layoutZone: () => {},
      });
    },
    onMouseDown: (handler: MouseDown) => {
      clickMargin.set(name, () => { handler({ target: { type: 2, position: { lineNumber: 1 } } }); });
      return nothing();
    },
    onMouseMove: nothing,
    onMouseLeave: nothing,
    onDidScrollChange: nothing,
    onDidLayoutChange: nothing,
    getLayoutInfo: () => ({ contentWidth: 800 }),
    getScrollLeft: () => 0,
    updateOptions: () => {},
    createDecorationsCollection: () => ({ clear: () => {}, set: () => {} }),
  };
  return { getModifiedEditor: () => modified, getModel: () => null, setModel: () => { attached = false; }, layout: () => {}, dispose: () => {} };
}

vi.mock("@monaco-editor/react", () => ({
  DiffEditor: ({ modified, onMount }: { modified: string; onMount: (editor: unknown) => void }) => {
    // eslint-disable-next-line no-restricted-syntax -- mounts and disposes the editor as the real component does
    useEffect(() => {
      const editor = fakeEditor(modified);
      onMount(editor);
      return () => { editor.dispose(); };
      // eslint-disable-next-line react-hooks/exhaustive-deps -- once per mount, like the real component
    }, []);
    return <div data-testid={`editor-${modified}`} />;
  },
}));

function mockMobile(isMobile: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({ matches: query === "(max-width: 767px)" && isMobile, media: query, addEventListener: () => {}, removeEventListener: () => {} }),
  });
}

const file = (name: string) => ({
  path: `${name}.ts`, status: "modified" as const, insertions: 1, deletions: 1, binary: false, oldContent: "", newContent: name,
});
const diff: TurnDiffData = {
  fromCommit: "aaa1111", toCommit: "bbb2222", files: [file("one"), file("two")],
  stats: { totalInsertions: 2, totalDeletions: 2, filesChanged: 2 },
};

beforeEach(() => {
  mockMobile(false);
  useSessionStore.setState({ sessionId: "s1" });
  useCommentStore.getState().addLineComment("s1", "two.ts", 1, "Saved");
});
afterEach(() => {
  cleanup();
  useCommentStore.getState().clearComments("s1");
  document.body.innerHTML = "";
  clickMargin.clear();
});

const send = () => screen.getByRole("button", { name: /Send 1 comment/ });
const collapse = (name: string) => { fireEvent.click(screen.getAllByText(`${name}.ts`).at(-1)!); };
const openBox = (name: string) => { act(() => { clickMargin.get(name)!(); }); };

describe("DiffPanel — a comment on a file outside the open diff", () => {
  it("is sent with its place and text, without an empty code block", () => {
    useCommentStore.getState().addLineComment("s1", "elsewhere.ts", 40, "Rename this");
    const onSendComments = vi.fn();
    render(<DiffPanel diff={diff} onClose={vi.fn()} onSendComments={onSendComments} />);
    // The dialog's button has the same name, and hides the panel's.
    for (let i = 0; i < 2; i++) fireEvent.click(screen.getByRole("button", { name: /Send 2 comments/ }));

    const { prompt } = onSendComments.mock.calls[0]![0] as { prompt: string };
    expect(prompt).toContain("**two.ts:1**\n```\n→ 1 │ two\n```\nComment: Saved");
    expect(prompt).toContain("**elsewhere.ts:40** (not in the open diff)\nComment: Rename this");
  });
});

describe("DiffPanel — an open comment box whose file is closed", () => {
  it("enables Send again when the file is collapsed, and still guards it after reopening", () => {
    render(<DiffPanel diff={diff} onClose={vi.fn()} onSendComments={vi.fn()} />);
    openBox("one");
    expect(send()).toBeDisabled();

    collapse("one");
    expect(screen.queryByTestId("editor-one")).toBeNull();
    expect(send()).toBeEnabled();
    expect(screen.queryByText("Finish your comment first")).toBeNull();
    expect(screen.queryByPlaceholderText(/Add a comment/)).toBeNull();

    collapse("one");
    openBox("one");
    expect(send()).toBeDisabled();
  });

  it("keeps Send disabled while a box in another file is open", () => {
    render(<DiffPanel diff={diff} onClose={vi.fn()} onSendComments={vi.fn()} />);
    openBox("one");
    openBox("two");
    collapse("one");
    expect(send()).toBeDisabled();
  });

  it("enables Send again when the user goes back to the file list on a phone", () => {
    mockMobile(true);
    render(<DiffPanel diff={diff} onClose={vi.fn()} onSendComments={vi.fn()} />);
    fireEvent.click(screen.getByText("one.ts"));
    openBox("one");
    expect(send()).toBeDisabled();
    fireEvent.click(screen.getByLabelText("Back to file list"));
    expect(send()).toBeEnabled();
  });

  it("closes cleanly with a box open", () => {
    const { unmount } = render(<DiffPanel diff={diff} onClose={vi.fn()} onSendComments={vi.fn()} />);
    openBox("one");
    expect(() => { unmount(); }).not.toThrow();
  });
});
