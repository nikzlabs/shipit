import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup, within, waitFor } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import userEvent from "@testing-library/user-event";
import { MarkdownSelectionComments, type SelectionCommentData } from "./MarkdownSelectionComments.js";
import { useIssuesStore } from "../stores/issues-store.js";
import { useFileStore } from "../stores/file-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog.js";

afterEach(cleanup);

const DECLARED_LINEAR = {
  id: "linear:TRACKER" as const,
  kind: "linear" as const,
  label: "roadmap",
  name: "roadmap",
  configured: true,
  binding: { key: "TRACKER", name: "TRACKER" },
};

const SAMPLE_DOC = `Intro paragraph.

## Architecture

Architecture body with details.

## Testing

Testing body lives here.
`;

type Props = ComponentProps<typeof MarkdownSelectionComments>;

function makeProps(overrides: Partial<Props> = {}): Props {
  return {
    content: SAMPLE_DOC,
    comments: [],
    onAddComment: () => undefined,
    onEditComment: () => {},
    onDeleteComment: () => {},
    ...overrides,
  };
}

function comment(
  overrides: Pick<SelectionCommentData, "text"> & Partial<SelectionCommentData>,
): SelectionCommentData {
  return { id: "c1", quotedText: "Architecture body", contextBefore: "", contextAfter: "", ...overrides };
}

/** Keeps the last added comment, as a parent that saves it does. */
function StatefulComments({ content }: { content: string }) {
  const [comments, setComments] = useState<SelectionCommentData[]>([]);
  return (
    <MarkdownSelectionComments
      {...makeProps({
        content,
        comments,
        onAddComment: (quotedText, contextBefore, contextAfter, text) => {
          setComments([{ id: "c1", quotedText, contextBefore, contextAfter, text }]);
          return Promise.resolve({ id: "c1" });
        },
      })}
    />
  );
}

function textNodeContaining(root: HTMLElement, text: string, occurrence = 0): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let seen = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (node.data.includes(text)) {
      if (seen === occurrence) return node;
      seen += 1;
    }
  }
  throw new Error(`Text node not found: ${text}`);
}

function selectText(root: HTMLElement, text: string, occurrence = 0): void {
  const node = textNodeContaining(root, text, occurrence);
  const start = node.data.indexOf(text);
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, start + text.length);
  Object.defineProperty(range, "getClientRects", {
    value: vi.fn(() => [
      {
        width: 24,
        height: 16,
        top: 10,
        right: 34,
        bottom: 26,
        left: 10,
        x: 10,
        y: 10,
        toJSON: () => ({}),
      },
    ] as unknown as DOMRectList),
  });
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  fireEvent(document, new Event("selectionchange"));
}

describe("MarkdownSelectionComments", () => {
  describe("rendering", () => {
    it("renders all top-level markdown blocks", () => {
      render(<MarkdownSelectionComments {...makeProps()} />);
      expect(screen.getByText("Architecture")).toBeInTheDocument();
      expect(screen.getByText("Testing")).toBeInTheDocument();
      expect(screen.getByText("Intro paragraph.")).toBeInTheDocument();
    });

    it("renders YAML frontmatter as a styled header and strips it from the body", () => {
      const content = `---
issue: https://linear.app/example/issue/TRACKER-28/decouple
description: Align spawned sessions with the user path.
---

# Align agent-spawned session startup

Context body.
`;
      useIssuesStore.setState({ trackers: [DECLARED_LINEAR] });
      render(<MarkdownSelectionComments {...makeProps({ content })} />);
      const chip = screen.getByText("roadmap#TRACKER-28");
      expect(chip.closest("a")).toBeNull();
      expect(chip.closest("button")).toHaveAttribute("title", "Open roadmap#TRACKER-28 in ShipIt");
      expect(
        screen.getByText("Align spawned sessions with the user path."),
      ).toBeInTheDocument();
      expect(screen.queryByText(/issue: https/)).not.toBeInTheDocument();
    });

    it("opens the frontmatter issue pointer inline (Issues tab), not in a new tab", () => {
      const openIssue = vi.fn();
      useIssuesStore.setState({ openIssue, trackers: [DECLARED_LINEAR] });
      const closePreview = vi.fn();
      useFileStore.setState({ closePreview });
      const content = `---
issue: https://linear.app/example/issue/TRACKER-28/decouple
---

# Title
`;
      render(<MarkdownSelectionComments {...makeProps({ content })} />);
      fireEvent.click(screen.getByText("roadmap#TRACKER-28"));
      expect(openIssue).toHaveBeenCalledWith(
        expect.objectContaining({
          tracker: "linear:TRACKER",
          identifier: "roadmap#TRACKER-28",
          id: "TRACKER-28",
          url: "https://linear.app/example/issue/TRACKER-28/decouple",
        }),
      );
      expect(useUiStore.getState().rightTab).toBe("issues");
      expect(closePreview).toHaveBeenCalled();
    });

    it("shows one chip per issue when the frontmatter lists several", () => {
      const content = "---\nissue:\n  - roadmap#TRACKER-1\n  - roadmap#TRACKER-2\n---\n\n# Title\n";
      useIssuesStore.setState({ trackers: [DECLARED_LINEAR] });
      render(<MarkdownSelectionComments {...makeProps({ content })} />);
      expect(screen.getByText("roadmap#TRACKER-1").closest("button")).not.toBeNull();
      expect(screen.getByText("roadmap#TRACKER-2").closest("button")).not.toBeNull();
    });

    it("keeps the external-link escape hatch for an unknown-shape pointer", () => {
      const content = `---
issue: https://example.com/tickets/42
---

# Title
`;
      render(<MarkdownSelectionComments {...makeProps({ content })} />);
      const chip = screen.getByText("https://example.com/tickets/42");
      expect(chip.closest("a")).toHaveAttribute("href", "https://example.com/tickets/42");
    });
  });

  describe("displaying existing comments", () => {
    const comments = [
      comment({ id: "c1", quotedText: "Architecture body", text: "human comment" }),
      comment({ id: "c2", quotedText: "Architecture body", text: "second comment" }),
    ];

    it("renders existing comment text", () => {
      render(<MarkdownSelectionComments {...makeProps({ comments })} />);
      expect(screen.getByText("human comment")).toBeInTheDocument();
      expect(screen.getByText("second comment")).toBeInTheDocument();
    });

    it("shows the quoted text inside each comment card", () => {
      render(<MarkdownSelectionComments {...makeProps({ comments })} />);
      const matches = screen.getAllByText("Architecture body");
      expect(matches.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe("editing a comment", () => {
    it("calls onEditComment with new text", async () => {
      const user = userEvent.setup();
      const onEditComment = vi.fn();
      const comments = [comment({ id: "c1", text: "old" })];
      render(<MarkdownSelectionComments {...makeProps({ comments, onEditComment })} />);

      await user.click(screen.getByTitle("Edit"));

      const textarea = screen.getByPlaceholderText(/Add a comment/) as HTMLTextAreaElement;
      expect(textarea.value).toBe("old");
      await user.clear(textarea);
      await user.type(textarea, "new text");
      await user.click(screen.getByText("Add"));
      expect(onEditComment).toHaveBeenCalledWith("c1", "new text");
    });

    it("closes only the focused input on Escape, and keeps the other drafts", async () => {
      const user = userEvent.setup();
      const comments = [comment({ id: "c1", text: "c1" }), comment({ id: "c2", text: "c2" })];
      render(<MarkdownSelectionComments {...makeProps({ comments })} />);
      for (let i = 0; i < 2; i++) await user.click(screen.getAllByTitle("Edit")[0]);
      const [first, second] = screen.getAllByPlaceholderText<HTMLTextAreaElement>(/Add a comment/);
      await user.type(first, " first draft");
      await user.type(second, " second draft");

      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(screen.getAllByPlaceholderText(/Add a comment/)).toHaveLength(2);

      fireEvent.keyDown(first, { key: "Escape", isComposing: true });
      expect(screen.getAllByPlaceholderText(/Add a comment/)).toHaveLength(2);

      fireEvent.keyDown(first, { key: "Escape" });
      expect(screen.getByPlaceholderText(/Add a comment/)).toHaveValue("c2 second draft");
    });

    it("does not let the dialog around the document close on that Escape", async () => {
      const user = userEvent.setup();
      const onOpenChange = vi.fn();
      render(
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent aria-label="Document">
            <DialogTitle>Document</DialogTitle>
            <MarkdownSelectionComments {...makeProps({ comments: [comment({ text: "old" })] })} />
          </DialogContent>
        </Dialog>,
      );
      await user.click(screen.getByTitle("Edit"));

      await user.keyboard("{Escape}");
      expect(screen.queryByPlaceholderText(/Add a comment/)).not.toBeInTheDocument();
      expect(onOpenChange).not.toHaveBeenCalled();
    });

    it("closes the input on Escape", async () => {
      const user = userEvent.setup();
      const comments = [comment({ id: "c1", text: "old" })];
      render(<MarkdownSelectionComments {...makeProps({ comments })} />);
      await user.click(screen.getByTitle("Edit"));
      expect(screen.getByPlaceholderText(/Add a comment/)).toBeInTheDocument();
      fireEvent.keyDown(screen.getByPlaceholderText(/Add a comment/), { key: "Escape" });
      expect(screen.queryByPlaceholderText(/Add a comment/)).not.toBeInTheDocument();
    });
  });

  describe("deleting a comment", () => {
    it("calls onDeleteComment with the comment id", async () => {
      const user = userEvent.setup();
      const onDeleteComment = vi.fn();
      const comments = [comment({ id: "c1", text: "x" })];
      render(<MarkdownSelectionComments {...makeProps({ comments, onDeleteComment })} />);
      await user.click(screen.getByTitle("Delete"));
      expect(onDeleteComment).toHaveBeenCalledWith("c1");
    });
  });

  describe("orphaned comments", () => {
    it("renders comments whose quoted text is gone under a dedicated heading", () => {
      const comments = [comment({ id: "c1", quotedText: "this phrase has been deleted", text: "stale feedback" })];
      render(<MarkdownSelectionComments {...makeProps({ comments })} />);
      expect(screen.getByText("Orphaned comments")).toBeInTheDocument();
      expect(screen.getByText("stale feedback")).toBeInTheDocument();
    });
  });

  describe("comment placement", () => {
    it("disambiguates duplicate quoted text across top-level blocks by same-block context", () => {
      const content = [
        "Alpha section repeats the selected phrase.",
        "",
        "Beta section repeats the selected phrase.",
      ].join("\n");
      const comments: SelectionCommentData[] = [
        {
          id: "c1",
          quotedText: "selected phrase",
          contextBefore: "Beta section repeats the ",
          contextAfter: ".",
          text: "about the beta occurrence",
        },
      ];
      const { container } = render(
        <MarkdownSelectionComments {...makeProps({ content, comments })} />,
      );
      const firstBlock = within(container).getByText(/Alpha section/).parentElement!.parentElement!;
      const secondBlock = within(container).getByText(/Beta section/).parentElement!.parentElement!;

      expect(within(firstBlock).queryByText("about the beta occurrence")).toBeNull();
      expect(within(secondBlock).getByText("about the beta occurrence")).toBeInTheDocument();
      expect(screen.queryByText("Orphaned comments")).not.toBeInTheDocument();
    });

    it("disambiguates duplicate quoted text with context crossing top-level block boundaries", () => {
      const content = [
        "Shared token appears in the opening block.",
        "",
        "A bridge paragraph provides unique prior context.",
        "",
        "Shared token appears in the final block.",
      ].join("\n");
      const comments: SelectionCommentData[] = [
        {
          id: "c1",
          quotedText: "Shared token",
          contextBefore: "unique prior context.",
          contextAfter: " appears in the final block.",
          text: "about the final occurrence",
        },
      ];
      const { container } = render(
        <MarkdownSelectionComments {...makeProps({ content, comments })} />,
      );
      const openingBlock = within(container).getByText(/opening block/).parentElement!.parentElement!;
      const finalBlock = within(container).getByText(/final block/).parentElement!.parentElement!;

      expect(within(openingBlock).queryByText("about the final occurrence")).toBeNull();
      expect(within(finalBlock).getByText("about the final occurrence")).toBeInTheDocument();
      expect(screen.queryByText("Orphaned comments")).not.toBeInTheDocument();
    });

    it("anchors comments to their own top-level block when quoted text is unique per block", () => {
      const content = "First block mentions kestrels here.\n\nSecond block mentions albatross there.";
      const comments = [
        comment({ id: "c1", quotedText: "kestrels", text: "about kestrels" }),
        comment({ id: "c2", quotedText: "albatross", text: "about albatross" }),
      ];
      const { container } = render(
        <MarkdownSelectionComments {...makeProps({ content, comments })} />,
      );
      const firstBlock = within(container).getByText(/First block/).parentElement!.parentElement!;
      const secondBlock = within(container).getByText(/Second block/).parentElement!.parentElement!;
      expect(within(firstBlock).getByText("about kestrels")).toBeInTheDocument();
      expect(within(firstBlock).queryByText("about albatross")).toBeNull();
      expect(within(secondBlock).getByText("about albatross")).toBeInTheDocument();
      expect(within(secondBlock).queryByText("about kestrels")).toBeNull();
    });

    it("opens the pending editor under the selected duplicate text occurrence", () => {
      const content = "Repeat target appears first.\n\nRepeat target appears second.";
      const { container } = render(
        <MarkdownSelectionComments {...makeProps({ content })} />,
      );

      selectText(container, "Repeat target", 1);
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));

      const blocks = container.querySelectorAll("[data-markdown-block-index]");
      expect(within(blocks[0] as HTMLElement).queryByPlaceholderText(/Add a comment/)).toBeNull();
      expect(
        within(blocks[1] as HTMLElement).getByPlaceholderText(/Add a comment/),
      ).toBeInTheDocument();
    });

    it.each([
      ["a comment card between them", "Same text\n\nSame text", 2, [0, 1], [0, 1]],
      ["a frontmatter header", "---\ndescription: About this\n---\n\nSame text\n\nSame text", 2, [1], [1]],
      ["a list between them", "Same text\n\n- a\n- b\n\nSame text", 3, [1], [2]],
      ["a code block between them", "Same text\n\n```ts\nx\n```\n\nSame text", 3, [1], [2]],
    ])("keeps comments on repeated text in place after a reload, with %s", async (_name, content, blockCount, picks, expected) => {
      const saved: SelectionCommentData[] = [];
      const onAddComment = (quotedText: string, contextBefore: string, contextAfter: string, text: string) => {
        saved.push({ id: text, quotedText, contextBefore, contextAfter, text });
        return Promise.resolve({ id: text });
      };
      const user = userEvent.setup();
      const first = render(<MarkdownSelectionComments {...makeProps({ content, onAddComment })} />);
      for (const [i, pick] of picks.entries()) {
        const paragraphs = [...first.container.querySelectorAll<HTMLElement>(".prose p")].filter((p) => p.textContent === "Same text");
        selectText(paragraphs[pick], "Same text");
        fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
        await user.type(screen.getByPlaceholderText(/Add a comment/), `note ${i}`);
        await user.click(screen.getByText("Add"));
        await waitFor(() => { expect(saved).toHaveLength(i + 1); });
        first.rerender(<MarkdownSelectionComments {...makeProps({ content, onAddComment, comments: [...saved] })} />);
      }
      first.unmount();

      const { container } = render(<MarkdownSelectionComments {...makeProps({ content, comments: saved })} />);
      const blocks = [...container.querySelectorAll<HTMLElement>("[data-markdown-block-index]")];
      expect(blocks).toHaveLength(blockCount);
      expect(saved.map((c) => blocks.findIndex((b) => within(b).queryByText(c.text)))).toEqual(expected);
    });

    it.each([
      ["a wrapped line", "Ship it\non **Friday**.\n\nOther.\n\nShip it\non **Friday**.", 0, "Ship it on Friday", 2],
      ["two paragraphs", "One.\n\nTwo.\n\nOne.\n\nTwo.", 1, "One.\n\nTwo.", 2],
      ["a code block and its header", "One.\n\n```ts\nx\n```\n\nTwo.\n\nOne.\n\n```ts\nx\n```\n\nTwo.", 2, "One.\n\nts\nCopy\nx\n\nTwo.", 3],
    ])("keeps a comment over %s in place after a reload", async (_name, content, span, quote, expected) => {
      const onAddComment = vi.fn();
      const first = render(<MarkdownSelectionComments {...makeProps({ content, onAddComment })} />);
      const shown = [...first.container.querySelectorAll<HTMLElement>("[data-markdown-block-index]")];
      const range = document.createRange();
      range.setStart(shown[expected].querySelector("p")!, 0);
      const lastParagraph = shown[expected + span].querySelector("p")!;
      range.setEnd(lastParagraph, lastParagraph.childNodes.length);
      Object.defineProperty(range, "getClientRects", { value: () => [{ width: 1, height: 1, top: 0, left: 0, right: 1, bottom: 1 }] });
      const getSelection = vi.spyOn(window, "getSelection").mockReturnValue({
        isCollapsed: false, rangeCount: 1, getRangeAt: () => range, toString: () => quote, removeAllRanges: () => {},
      } as unknown as Selection);
      fireEvent(document, new Event("selectionchange"));
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
      fireEvent.change(screen.getByPlaceholderText(/Add a comment/), { target: { value: "note" } });
      fireEvent.click(screen.getByText("Add"));
      getSelection.mockRestore();
      const [quotedText, contextBefore, contextAfter] = onAddComment.mock.calls[0] as string[];
      first.unmount();

      const comments = [comment({ quotedText, contextBefore, contextAfter, text: "note" })];
      const { container } = render(<MarkdownSelectionComments {...makeProps({ content, comments })} />);
      const blocks = [...container.querySelectorAll<HTMLElement>("[data-markdown-block-index]")];
      expect(blocks.findIndex((b) => within(b).queryByText("note"))).toBe(expected);
    });

    it.each([
      ["inside a code block", "```ts\nconst ts = 1;\n```\n\nAbout ts here.", "pre", "const "],
      ["before a code block in the same quote", "About ts.\n\n> The ts part\n>\n> ```ts\n> const ts = 1;\n> ```", "blockquote p", "About ts.\nThe "],
      ["after a code block in the same quote", "> ```ts\n> x\n> ```\n>\n> The ts part", "blockquote p", "x\nThe "],
    ])("does not count a code block's label when it takes the context %s", (_name, content, selector, before) => {
      const onAddComment = vi.fn();
      const { container } = render(<MarkdownSelectionComments {...makeProps({ content, onAddComment })} />);
      selectText(container.querySelector(selector)!, "ts");
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
      fireEvent.change(screen.getByPlaceholderText(/Add a comment/), { target: { value: "note" } });
      fireEvent.click(screen.getByText("Add"));
      expect(onAddComment.mock.calls[0].slice(0, 2)).toEqual(["ts", before]);
    });

    it.each([
      ["from between blocks", (c: Element, w: Element[]) => [c, [...c.children].indexOf(w[1]), w[2], 1]],
      ["from the edge of a block to the start of the next", (_c: Element, w: Element[]) => [w[1], 0, w[3], 0]],
    ] as [string, (c: Element, w: Element[]) => [Node, number, Node, number]][])("quotes only the selected paragraphs %s", (_name, points) => {
      const onAddComment = vi.fn();
      const { container } = render(<MarkdownSelectionComments {...makeProps({ content: "Intro.\n\nOne.\n\nTwo.\n\nEnd.", onAddComment })} />);
      const wrappers = [...container.querySelectorAll("[data-markdown-block-index]")];
      const [startNode, start, endNode, end] = points(wrappers[0].parentElement!, wrappers);
      const range = document.createRange();
      range.setStart(startNode, start);
      range.setEnd(endNode, end);
      Object.defineProperty(range, "getClientRects", { value: () => [{ width: 1, height: 1, top: 0, left: 0, right: 1, bottom: 1 }] });
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      fireEvent(document, new Event("selectionchange"));
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
      fireEvent.change(screen.getByPlaceholderText(/Add a comment/), { target: { value: "note" } });
      fireEvent.click(screen.getByText("Add"));
      expect(onAddComment).toHaveBeenCalledWith("One.\nTwo.", "Intro.\n", "\nEnd.", "note");
    });

    it("takes the context of the selected occurrence within one paragraph", () => {
      const onAddComment = vi.fn();
      const { container } = render(<MarkdownSelectionComments {...makeProps({ content: "One word, two word, three.", onAddComment })} />);
      const node = textNodeContaining(container, "two word");
      const range = document.createRange();
      range.setStart(node, 14);
      range.setEnd(node, 18);
      Object.defineProperty(range, "getClientRects", { value: () => [{ width: 1, height: 1, top: 0, left: 0, right: 1, bottom: 1 }] });
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      fireEvent(document, new Event("selectionchange"));
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
      fireEvent.change(screen.getByPlaceholderText(/Add a comment/), { target: { value: "note" } });
      fireEvent.click(screen.getByText("Add"));
      expect(onAddComment).toHaveBeenCalledWith("word", "One word, two ", ", three.", "note");
    });

    it("keeps a newly added duplicate-text comment pinned to the selected block after saving", async () => {
      const user = userEvent.setup();
      const { container } = render(
        <StatefulComments content={"Repeat target appears first.\n\nRepeat target appears second."} />,
      );
      selectText(container, "Repeat target", 1);
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));

      await user.type(screen.getByPlaceholderText(/Add a comment/), "second occurrence note");
      await user.click(screen.getByText("Add"));

      await waitFor(() => {
        const blocks = container.querySelectorAll("[data-markdown-block-index]");
        expect(within(blocks[0] as HTMLElement).queryByText("second occurrence note")).toBeNull();
        expect(
          within(blocks[1] as HTMLElement).getByText("second occurrence note"),
        ).toBeInTheDocument();
      });
    });

    it("keeps the comment box open with the text and an error when the add fails", async () => {
      const onAddComment = vi.fn()
        .mockReturnValueOnce(Promise.resolve(null))
        .mockReturnValueOnce(Promise.resolve({ id: "c1" }));
      const user = userEvent.setup();
      const { container } = render(<MarkdownSelectionComments {...makeProps({ onAddComment })} />);
      selectText(container, "Architecture body");
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));

      await user.type(screen.getByPlaceholderText(/Add a comment/), "keep this text");
      await user.click(screen.getByText("Add"));

      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save this comment");
      expect(screen.getByPlaceholderText(/Add a comment/)).toHaveValue("keep this text");

      await user.click(screen.getByText("Add"));
      await waitFor(() => { expect(screen.queryByPlaceholderText(/Add a comment/)).toBeNull(); });
      expect(onAddComment).toHaveBeenCalledTimes(2);
    });

    it("makes the comment text read-only while the add is in flight", async () => {
      let resolveAdd: (value: { id: string }) => void = () => {};
      const onAddComment = () => new Promise<{ id: string }>((resolve) => { resolveAdd = resolve; });
      const user = userEvent.setup();
      const { container } = render(<MarkdownSelectionComments {...makeProps({ onAddComment })} />);
      selectText(container, "Architecture body");
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));

      await user.type(screen.getByPlaceholderText(/Add a comment/), "note");
      await user.click(screen.getByText("Add"));
      expect(screen.getByPlaceholderText(/Add a comment/)).toHaveAttribute("readonly");
      expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();

      resolveAdd({ id: "c1" });
      await waitFor(() => { expect(screen.queryByPlaceholderText(/Add a comment/)).toBeNull(); });
    });

    it("passes the text on when an add fails after its box was closed", async () => {
      let resolveAdd: (value: null) => void = () => {};
      const onAddComment = () => new Promise<null>((resolve) => { resolveAdd = resolve; });
      const onUnsavedText = vi.fn();
      const user = userEvent.setup();
      const { container } = render(<MarkdownSelectionComments {...makeProps({ onAddComment })} onUnsavedText={onUnsavedText} />);
      selectText(container, "Architecture body");
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));

      await user.type(screen.getByPlaceholderText(/Add a comment/), "rescue me");
      await user.click(screen.getByText("Add"));
      await user.click(screen.getByText("Cancel"));
      resolveAdd(null);

      await waitFor(() => { expect(onUnsavedText).toHaveBeenCalledWith("rescue me"); });
    });

    it("keeps an edit open with its text and an error when the save fails", async () => {
      const onEditComment = vi.fn()
        .mockReturnValueOnce(Promise.resolve(false))
        .mockReturnValueOnce(Promise.resolve(true));
      const user = userEvent.setup();
      render(
        <MarkdownSelectionComments
          {...makeProps({
            comments: [comment({ text: "old" })],
            onEditComment,
          })}
        />,
      );
      await user.click(screen.getByTitle("Edit"));
      const box = screen.getByPlaceholderText(/Add a comment/);
      await user.clear(box);
      await user.type(box, "new text");
      await user.click(screen.getByText("Add"));

      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save this edit");
      expect(screen.getByPlaceholderText(/Add a comment/)).toHaveValue("new text");

      await user.click(screen.getByText("Add"));
      await waitFor(() => { expect(screen.queryByPlaceholderText(/Add a comment/)).toBeNull(); });
      expect(onEditComment).toHaveBeenLastCalledWith("c1", "new text");
    });

    it("does not let an earlier edit's late failure act on a reopened edit box", async () => {
      let resolveSave: (ok: boolean) => void = () => {};
      const onEditComment = () => new Promise<boolean>((resolve) => { resolveSave = resolve; });
      const user = userEvent.setup();
      const onUnsavedText = vi.fn();
      render(
        <MarkdownSelectionComments
          {...makeProps({
            comments: [comment({ text: "old" })],
            onEditComment,
          })}
          onUnsavedText={onUnsavedText}
        />,
      );
      await user.click(screen.getByTitle("Edit"));
      await user.clear(screen.getByPlaceholderText(/Add a comment/));
      await user.type(screen.getByPlaceholderText(/Add a comment/), "first try");
      await user.click(screen.getByText("Add"));
      await user.click(screen.getByText("Cancel"));
      await user.click(screen.getByTitle("Edit"));
      await user.type(screen.getByPlaceholderText(/Add a comment/), " more");

      resolveSave(false);
      await waitFor(() => { expect(onUnsavedText).toHaveBeenCalledWith("first try"); });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByPlaceholderText(/Add a comment/)).toHaveValue("old more");
    });

    it("keeps an open add box and its text when the document changes and its block is gone", async () => {
      const user = userEvent.setup();
      const content = "First block.\n\nSecond block to comment on.";
      const { container, rerender } = render(<MarkdownSelectionComments {...makeProps({ content })} />);
      selectText(container, "comment on");
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
      await user.type(screen.getByPlaceholderText(/Add a comment/), "still here");

      rerender(<MarkdownSelectionComments {...makeProps({ content: "First block." })} />);
      expect(screen.getByPlaceholderText(/Add a comment/)).toHaveValue("still here");
    });

    it("moves an open add box to the end, not onto another paragraph, when a middle paragraph is removed", async () => {
      const user = userEvent.setup();
      const content = "First block.\n\nMiddle block to comment on.\n\nLast block.";
      const { container, rerender } = render(<MarkdownSelectionComments {...makeProps({ content })} />);
      selectText(container, "comment on");
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
      await user.type(screen.getByPlaceholderText(/Add a comment/), "kept");

      rerender(<MarkdownSelectionComments {...makeProps({ content: "First block.\n\nLast block." })} />);
      const box = screen.getByPlaceholderText(/Add a comment/);
      expect(box).toHaveValue("kept");
      const blocks = container.querySelectorAll("[data-markdown-block-index]");
      for (const block of blocks) expect(block.contains(box)).toBe(false);
    });

    it("does not move an open add box onto the same words in another paragraph", async () => {
      const user = userEvent.setup();
      const content = "Alpha says comment on this.\n\nBeta says comment on that.";
      const { container, rerender } = render(<MarkdownSelectionComments {...makeProps({ content })} />);
      selectText(container, "comment on", 1);
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
      await user.type(screen.getByPlaceholderText(/Add a comment/), "about beta");

      rerender(<MarkdownSelectionComments {...makeProps({ content: "Alpha says comment on this." })} />);
      const box = screen.getByPlaceholderText(/Add a comment/);
      expect(box).toHaveValue("about beta");
      for (const block of container.querySelectorAll("[data-markdown-block-index]")) expect(block.contains(box)).toBe(false);
    });

    it("does not leave an open add box on another paragraph that moved into its place", async () => {
      const user = userEvent.setup();
      const content = "Intro.\n\nAlpha says comment on this.\n\nBeta says comment on that.";
      const { container, rerender } = render(<MarkdownSelectionComments {...makeProps({ content })} />);
      selectText(container, "comment on", 0);
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
      await user.type(screen.getByPlaceholderText(/Add a comment/), "about alpha");

      rerender(<MarkdownSelectionComments {...makeProps({ content: "Intro.\n\nBeta says comment on that." })} />);
      const box = screen.getByPlaceholderText(/Add a comment/);
      expect(box).toHaveValue("about alpha");
      for (const block of container.querySelectorAll("[data-markdown-block-index]")) expect(block.contains(box)).toBe(false);
    });

    it("closes a remounted edit once the save started before the move succeeds", async () => {
      let resolveSave: (ok: boolean) => void = () => {};
      const onEditComment = () => new Promise<boolean>((resolve) => { resolveSave = resolve; });
      const user = userEvent.setup();
      const comments = [comment({ quotedText: "Architecture body", text: "old" })];
      const { rerender } = render(<MarkdownSelectionComments {...makeProps({ comments, onEditComment })} />);
      await user.click(screen.getByTitle("Edit"));
      await user.type(screen.getByPlaceholderText(/Add a comment/), " edited");
      await user.click(screen.getByText("Add"));

      rerender(<MarkdownSelectionComments {...makeProps({ comments, onEditComment, content: "Intro paragraph.\n\nOther text.\n" })} />);
      expect(screen.getByPlaceholderText(/Add a comment/)).toHaveValue("old edited");
      resolveSave(true);
      await waitFor(() => { expect(screen.queryByPlaceholderText(/Add a comment/)).toBeNull(); });
    });

    it("moves a comment saved in this view to Orphaned comments once its paragraph is removed", async () => {
      const user = userEvent.setup();
      const { container, rerender } = render(<StatefulComments content={"Intro.\n\nAlpha has the quoted words.\n\nBeta is different."} />);
      selectText(container, "quoted words");
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
      await user.type(screen.getByPlaceholderText(/Add a comment/), "about alpha");
      await user.click(screen.getByText("Add"));
      await waitFor(() => { expect(screen.getByText("about alpha")).toBeInTheDocument(); });

      rerender(<StatefulComments content={"Intro.\n\nBeta is different."} />);
      expect(screen.getByText("Orphaned comments")).toBeInTheDocument();
      const blocks = container.querySelectorAll("[data-markdown-block-index]");
      for (const block of blocks) expect(within(block as HTMLElement).queryByText("about alpha")).toBeNull();
    });

    it("moves a comment saved in this view with its paragraph when another one is split", async () => {
      const user = userEvent.setup();
      const { container, rerender } = render(<StatefulComments content={"Intro\nMiddle\n\nTarget"} />);
      selectText(container, "Target");
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
      await user.type(screen.getByPlaceholderText(/Add a comment/), "on target");
      await user.click(screen.getByText("Add"));
      rerender(<StatefulComments content={"Intro\n\nMiddle\n\nTarget"} />);
      const blocks = [...container.querySelectorAll<HTMLElement>("[data-markdown-block-index]")];
      expect(blocks.findIndex((b) => within(b).queryByText("on target"))).toBe(2);
    });

    it("saves a comment on the paragraph its box followed, not the box's original position", async () => {
      let resolveAdd: (value: { id: string }) => void = () => {};
      function Harness({ content }: { content: string }) {
        const [comments, setComments] = useState<SelectionCommentData[]>([]);
        return (
          <MarkdownSelectionComments
            {...makeProps({
              content,
              comments,
              onAddComment: (quotedText, contextBefore, contextAfter, text) =>
                new Promise((resolve) => {
                  resolveAdd = (value) => {
                    setComments([{ id: value.id, quotedText, contextBefore, contextAfter, text }]);
                    resolve(value);
                  };
                }),
            })}
          />
        );
      }
      const user = userEvent.setup();
      const { container, rerender } = render(<Harness content={"Intro.\n\nFiller.\n\nTarget has the quoted words.\n\nTail."} />);
      selectText(container, "quoted words");
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
      await user.type(screen.getByPlaceholderText(/Add a comment/), "on target");

      rerender(<Harness content={"Intro.\n\nTarget has the quoted words.\n\nTail."} />);
      await user.click(screen.getByText("Add"));
      resolveAdd({ id: "c1" });
      await waitFor(() => { expect(screen.getByText("on target")).toBeInTheDocument(); });
      const blocks = container.querySelectorAll("[data-markdown-block-index]");
      expect(within(blocks[1] as HTMLElement).getByText("on target")).toBeInTheDocument();
    });

    it("keeps an open add box on its paragraph when other text changes", async () => {
      const content = "First block.\n\nMiddle block to comment on.\n\nLast block.";
      const { container, rerender } = render(<MarkdownSelectionComments {...makeProps({ content })} />);
      selectText(container, "comment on");
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));

      rerender(<MarkdownSelectionComments {...makeProps({ content: "Changed first block.\n\nMiddle block to comment on.\n\nLast block." })} />);
      const blocks = container.querySelectorAll("[data-markdown-block-index]");
      expect(blocks[1].contains(screen.getByPlaceholderText(/Add a comment/))).toBe(true);
    });

    it("keeps an open edit and its text when its comment moves to the orphaned list", async () => {
      const user = userEvent.setup();
      const onComposingChange = vi.fn();
      const comments = [comment({ quotedText: "Architecture body", text: "old" })];
      const { rerender } = render(
        <MarkdownSelectionComments {...makeProps({ comments })} onComposingChange={onComposingChange} />,
      );
      await user.click(screen.getByTitle("Edit"));
      await user.type(screen.getByPlaceholderText(/Add a comment/), " edited");

      rerender(
        <MarkdownSelectionComments
          {...makeProps({ comments, content: "Intro paragraph.\n\n## Testing\n\nTesting body lives here.\n" })}
          onComposingChange={onComposingChange}
        />,
      );
      expect(screen.getByText("Orphaned comments")).toBeInTheDocument();
      expect(screen.getByPlaceholderText(/Add a comment/)).toHaveValue("old edited");
      expect(onComposingChange).toHaveBeenLastCalledWith(true);
    });

    it("anchors a quote inside a code block to that block", () => {
      const content = "Header text.\n\n```\nspecial_token_inside_code\n```\n\nFollowing paragraph.";
      const comments = [comment({ id: "c1", quotedText: "special_token_inside_code", text: "about the code" })];
      const { container } = render(<MarkdownSelectionComments {...makeProps({ content, comments })} />);
      const codeBlock = container.querySelector<HTMLElement>('[data-markdown-block-index="1"]')!;
      expect(within(codeBlock).getByText("about the code")).toBeInTheDocument();
      expect(screen.queryByText("Orphaned comments")).not.toBeInTheDocument();
    });
  });

  describe("onComposingChange (blocks Send while an editor is open)", () => {
    const oneComment = [comment({ id: "c1", text: "old" })];

    function last(fn: ReturnType<typeof vi.fn>): unknown {
      return fn.mock.calls.at(-1)?.[0];
    }

    it("reports false while idle", () => {
      const onComposingChange = vi.fn();
      render(
        <MarkdownSelectionComments {...makeProps()} onComposingChange={onComposingChange} />,
      );
      expect(last(onComposingChange)).toBe(false);
    });

    it("reports true when the add-comment input opens, false once submitted", async () => {
      const user = userEvent.setup();
      const onComposingChange = vi.fn();
      const { container } = render(
        <MarkdownSelectionComments
          {...makeProps({ onAddComment: () => ({ id: "c-new" }) })}
          onComposingChange={onComposingChange}
        />,
      );

      selectText(container, "Architecture body");
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
      expect(last(onComposingChange)).toBe(true);

      await user.type(screen.getByPlaceholderText(/Add a comment/), "a note");
      await user.click(screen.getByText("Add"));
      expect(last(onComposingChange)).toBe(false);
    });

    it("reports false when the add-comment input is cancelled with Escape", () => {
      const onComposingChange = vi.fn();
      const { container } = render(
        <MarkdownSelectionComments {...makeProps()} onComposingChange={onComposingChange} />,
      );

      selectText(container, "Architecture body");
      fireEvent.mouseDown(screen.getByTitle("Comment on this selection"));
      expect(last(onComposingChange)).toBe(true);

      fireEvent.keyDown(screen.getByPlaceholderText(/Add a comment/), { key: "Escape" });
      expect(last(onComposingChange)).toBe(false);
    });

    it("reports true while an existing comment is being edited", async () => {
      const user = userEvent.setup();
      const onComposingChange = vi.fn();
      render(
        <MarkdownSelectionComments
          {...makeProps({ comments: oneComment })}
          onComposingChange={onComposingChange}
        />,
      );

      await user.click(screen.getByTitle("Edit"));
      expect(last(onComposingChange)).toBe(true);

      fireEvent.keyDown(screen.getByPlaceholderText(/Add a comment/), { key: "Escape" });
      expect(last(onComposingChange)).toBe(false);
    });

    it("reports false on unmount so closing the viewer mid-compose can't strand it", async () => {
      const user = userEvent.setup();
      const onComposingChange = vi.fn();
      const { unmount } = render(
        <MarkdownSelectionComments
          {...makeProps({ comments: oneComment })}
          onComposingChange={onComposingChange}
        />,
      );

      await user.click(screen.getByTitle("Edit"));
      expect(last(onComposingChange)).toBe(true);

      unmount();
      expect(last(onComposingChange)).toBe(false);
    });
  });

  describe("heading rendering", () => {
    it("renders headings as plain elements without wrapping anchors", () => {
      const { container } = render(<MarkdownSelectionComments {...makeProps()} />);
      const heading = container.querySelector("h2");
      expect(heading).toBeInTheDocument();
      expect(heading?.textContent).toBe("Architecture");
      expect(heading?.querySelector("a")).toBeNull();
    });
  });
});
