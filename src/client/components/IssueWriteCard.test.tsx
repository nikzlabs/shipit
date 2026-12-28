import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IssueWriteCard } from "./IssueWriteCard.js";
import { useIssueWriteStore } from "../stores/issue-write-store.js";
import type { IssueWriteCard as IssueWriteCardData } from "../../server/shared/types.js";

const CARD_ID = "iw-1";

const base: IssueWriteCardData = {
  cardId: CARD_ID,
  tracker: "linear",
  issueId: "SHI-48",
  identifier: "SHI-48",
  title: "Rewind handle hugs long user bubbles",
  url: "https://linear.app/x/issue/SHI-48",
  verb: "comment",
  summary: "commented on SHI-48",
  attribution: "workspace",
  undo: { kind: "comment", commentId: "c-1" },
  undoState: "available",
  createdAt: "2026-06-05T00:00:00.000Z",
};

function seed(overrides: Partial<IssueWriteCardData> = {}) {
  useIssueWriteStore.getState().reset();
  useIssueWriteStore.getState().upsertCard({ ...base, ...overrides });
}

afterEach(() => {
  cleanup();
  useIssueWriteStore.getState().reset();
});

describe("IssueWriteCard (docs/189)", () => {
  it("renders nothing when the card is unknown (e.g. after a reload)", () => {
    useIssueWriteStore.getState().reset();
    const { container } = render(<IssueWriteCard cardId="missing" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("leads with an explicit verb + the identifier and shows the faint title", () => {
    seed({ verb: "comment", content: { comment: "Confirmed on staging." } });
    render(<IssueWriteCard cardId={CARD_ID} />);
    expect(screen.getByText("Commented on")).toBeInTheDocument();
    expect(screen.getAllByText("SHI-48")).toHaveLength(1);
    expect(screen.getByText("Rewind handle hugs long user bubbles")).toBeInTheDocument();
    expect(screen.getByText("Confirmed on staging.")).toBeInTheDocument();
  });

  it("shows the relations and links that a create or an edit made", () => {
    for (const verb of ["create", "edit"] as const) {
      seed({ verb, content: { attrs: "blocked by ops#OPS-3" }, undo: { kind: verb } });
      render(<IssueWriteCard cardId={CARD_ID} />);
      expect(screen.getByText("blocked by ops#OPS-3")).toBeInTheDocument();
      cleanup();
    }
  });

  it("renders a comment edit with the new body and anchors to that comment (planning#88)", () => {
    const onOpen = vi.fn();
    seed({
      verb: "comment-edit",
      summary: "edited a comment on SHI-48",
      content: { comment: "Corrected: it clamps the offset, not the height." },
      undo: { kind: "comment-edit", commentId: "c-1", previousBody: "it clamps the height" },
    });
    render(<IssueWriteCard cardId={CARD_ID} onOpen={onOpen} />);
    expect(screen.getByText("Edited a comment on")).toBeInTheDocument();
    expect(screen.getByText("Corrected: it clamps the offset, not the height.")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("issue-write-card"));
    expect(onOpen.mock.calls[0][0]).toMatchObject({ anchorCommentId: "c-1" });
  });

  it("renders a title delta and 'description updated' for an edit", () => {
    seed({
      verb: "edit",
      summary: "edited title & description on SHI-48",
      content: {
        title: { before: "Rewind handle bug", after: "Rewind handle hugs long user bubbles" },
        descriptionChanged: true,
      },
    });
    render(<IssueWriteCard cardId={CARD_ID} />);
    expect(screen.getByText("Edited")).toBeInTheDocument();
    expect(screen.getByText("Rewind handle bug")).toBeInTheDocument();
    expect(screen.getByText("description updated")).toBeInTheDocument();
  });

  it("renders a label edit with the rename delta and the recolor, and does not open an issue (planning#88)", () => {
    const onOpen = vi.fn();
    seed({
      verb: "label-edit",
      issueId: "",
      identifier: "Bug",
      title: "",
      summary: 'edited label renamed "bug" → "Bug"',
      content: { label: { before: "bug", after: "Bug" }, attrs: "color → #d73a4a" },
      undo: { kind: "label-edit", labelId: "Bug", previousName: "bug", previousColor: "#ededed" },
    });
    render(<IssueWriteCard cardId={CARD_ID} onOpen={onOpen} />);
    expect(screen.getByText("Edited label")).toBeInTheDocument();
    expect(screen.getByText("bug")).toBeInTheDocument();
    expect(screen.getByText("color → #d73a4a")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("issue-write-card"));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("renders a status transition for a status write", () => {
    seed({
      verb: "status",
      summary: "set SHI-48 → In Review",
      content: { status: { from: "In Progress", to: "In Review" } },
    });
    render(<IssueWriteCard cardId={CARD_ID} />);
    expect(screen.getByText("Set status of")).toBeInTheDocument();
    expect(screen.getByText("In Progress")).toBeInTheDocument();
    expect(screen.getByText("In Review")).toBeInTheDocument();
  });

  it("renders the new assignee for an assignee write", () => {
    seed({ verb: "assignee", summary: "assigned SHI-48 → Nik", content: { assignee: "Nik Zherebtsov" } });
    render(<IssueWriteCard cardId={CARD_ID} />);
    expect(screen.getByText("Assigned")).toBeInTheDocument();
    expect(screen.getByText("Nik Zherebtsov")).toBeInTheDocument();
  });

  it("shows 'Unassigned' and no assignee line when the assignee was cleared", () => {
    seed({ verb: "assignee", summary: "unassigned SHI-48", content: { assignee: null } });
    render(<IssueWriteCard cardId={CARD_ID} />);
    expect(screen.getByText(/Unassigned/)).toBeInTheDocument();
    expect(screen.queryByText(/→/)).not.toBeInTheDocument();
  });

  it("disables Undo while undoing", () => {
    seed({ undoState: "undoing" });
    render(<IssueWriteCard cardId={CARD_ID} onUndo={vi.fn()} />);
    const btn = screen.getByRole("button", { name: /undoing/i });
    expect(btn).toBeDisabled();
  });

  it("calls onUndo (and not onOpen) when Undo is clicked", () => {
    const onUndo = vi.fn();
    const onOpen = vi.fn();
    seed();
    render(<IssueWriteCard cardId={CARD_ID} onUndo={onUndo} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button", { name: /^undo$/i }));
    expect(onUndo).toHaveBeenCalledWith(CARD_ID);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("opens the inline detail view (not a link-out) when the card is clicked", () => {
    const onOpen = vi.fn();
    seed();
    render(<IssueWriteCard cardId={CARD_ID} onOpen={onOpen} />);
    fireEvent.click(screen.getByTestId("issue-write-card"));
    expect(onOpen).toHaveBeenCalledWith({
      tracker: "linear",
      identifier: "SHI-48",
      title: "Rewind handle hugs long user bubbles",
      url: "https://linear.app/x/issue/SHI-48",
      anchorCommentId: "c-1",
    });
  });

  it("does not anchor to a comment for a non-comment write (planning#105)", () => {
    const onOpen = vi.fn();
    seed({ verb: "status", undo: { kind: "status", previousStatus: "In Progress" } });
    render(<IssueWriteCard cardId={CARD_ID} onOpen={onOpen} />);
    fireEvent.click(screen.getByTestId("issue-write-card"));
    expect(onOpen).toHaveBeenCalledWith({
      tracker: "linear",
      identifier: "SHI-48",
      title: "Rewind handle hugs long user bubbles",
      url: "https://linear.app/x/issue/SHI-48",
    });
    expect(onOpen.mock.calls[0][0]).not.toHaveProperty("anchorCommentId");
  });

  it.each(["{Enter}", " "])("takes the focus from Tab, and opens the issue on %j", async (key) => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    seed();
    render(<IssueWriteCard cardId={CARD_ID} onOpen={onOpen} />);
    await user.tab();
    expect(screen.getByTestId("issue-write-card")).toHaveFocus();
    await user.keyboard(key);
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("undoes, and does not open the issue, when Undo is pressed from the keyboard", async () => {
    const user = userEvent.setup();
    const onUndo = vi.fn();
    const onOpen = vi.fn();
    seed();
    render(<IssueWriteCard cardId={CARD_ID} onUndo={onUndo} onOpen={onOpen} />);
    screen.getByRole("button", { name: /^undo$/i }).focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    expect(onUndo).toHaveBeenCalledTimes(2);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("collapses to a struck-through summary with no Undo once undone", () => {
    seed({ undoState: "undone", content: { comment: "Confirmed on staging." } });
    render(<IssueWriteCard cardId={CARD_ID} />);
    expect(screen.getByText(/Commented on SHI-48/)).toBeInTheDocument();
    expect(screen.getByText(/undone/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /undo/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Confirmed on staging.")).not.toBeInTheDocument();
  });

  it("re-offers Undo and surfaces the error after a failed undo", () => {
    seed({ undoState: "failed", errorMessage: "Linear API rejected the delete" });
    render(<IssueWriteCard cardId={CARD_ID} />);
    expect(screen.getByText(/Linear API rejected the delete/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry undo/i })).toBeEnabled();
  });
});
