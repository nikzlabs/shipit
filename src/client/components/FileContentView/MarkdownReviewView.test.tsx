import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MarkdownReviewView } from "./MarkdownReviewView.js";
import { useFileReviewStore } from "../../stores/file-review-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import { resetUnsavedCommentsForTest } from "../../utils/unsaved-comment-toast.js";

const comment = { id: "c1", quotedText: "Body text", contextBefore: "", contextAfter: "", text: "old" };

describe("MarkdownReviewView", () => {
  const original = useFileReviewStore.getState().editComment;
  beforeEach(() => { useFileReviewStore.setState({ composingByKey: {} }); });
  afterEach(() => {
    cleanup();
    useFileReviewStore.setState({ editComment: original });
  });

  it("scrolls a #section link to a heading in another block of the document", async () => {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
    render(<MarkdownReviewView filePath="docs/a.md" content={"See [risks](#risks).\n\nBody\n\n## Risks"} sessionId="s1" comments={[]} />);
    await userEvent.click(screen.getByText("risks"));
    expect(scrolled).toEqual([screen.getByRole("heading", { name: "Risks" })]);
  });

  it("opens at the linked section once, not again when the content changes", () => {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
    const props = { filePath: "docs/a.md", sessionId: "s1", comments: [], openAtFragment: "risks" };
    const { rerender } = render(<MarkdownReviewView {...props} content={"Body\n\n## Risks"} />);
    expect(scrolled).toHaveLength(1);
    expect(scrolled[0]).toBe(screen.getByRole("heading", { name: "Risks" }));
    rerender(<MarkdownReviewView {...props} content={"Body changed\n\n## Risks"} />);
    expect(scrolled).toHaveLength(1);
  });

  it("keeps an edit open with an error when the store reports a failed save", async () => {
    useFileReviewStore.setState({ editComment: vi.fn(() => Promise.resolve(false)) });
    const user = userEvent.setup();
    render(<MarkdownReviewView filePath="docs/a.md" content={"# A\n\nBody text here."} sessionId="s1" comments={[comment]} />);

    await user.click(screen.getByTitle("Edit"));
    await user.type(screen.getByPlaceholderText(/Add a comment/), " new");
    await user.click(screen.getByText("Add"));

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save this edit");
    expect(screen.getByPlaceholderText(/Add a comment/)).toHaveValue("old new");
  });

  it("stores the text of an edit that fails after its box was closed, with its session and file", async () => {
    resetUnsavedCommentsForTest();
    useUiStore.setState({ toast: null });
    let resolveSave: (ok: boolean) => void = () => {};
    useFileReviewStore.setState({ editComment: vi.fn(() => new Promise<boolean>((resolve) => { resolveSave = resolve; })) });
    const user = userEvent.setup();
    render(<MarkdownReviewView filePath="docs/a.md" content={"# A\n\nBody text here."} sessionId="s1" comments={[comment]} />);

    await user.click(screen.getByTitle("Edit"));
    await user.type(screen.getByPlaceholderText(/Add a comment/), " new");
    await user.click(screen.getByText("Add"));
    await user.click(screen.getByText("Cancel"));
    resolveSave(false);

    await vi.waitFor(() => { expect(useUiStore.getState().toast?.message).toContain("old new"); });
    expect(JSON.parse(localStorage.getItem("shipit:unsaved-comments") ?? "[]")).toMatchObject([
      { sessionId: "s1", filePath: "docs/a.md", text: "old new" },
    ]);
    resetUnsavedCommentsForTest();
  });

  it("reports composing per view, so closing one view's box keeps Send blocked for the other", async () => {
    const user = userEvent.setup();
    const props = { filePath: "docs/a.md", content: "# A\n\nBody text here.", sessionId: "s1", comments: [comment] };
    const { container } = render(<><div data-view="1"><MarkdownReviewView {...props} /></div><div data-view="2"><MarkdownReviewView {...props} /></div></>);
    const edits = screen.getAllByTitle("Edit");
    await user.click(edits[0]);
    await user.click(edits[1]);
    expect(useFileReviewStore.getState().composingByKey["s1::docs/a.md"]).toHaveLength(2);

    const cancel = container.querySelector('[data-view="1"]')!.querySelectorAll("button");
    await user.click([...cancel].find((b) => b.textContent === "Cancel")!);
    expect(useFileReviewStore.getState().composingByKey["s1::docs/a.md"]).toHaveLength(1);
  });
});
