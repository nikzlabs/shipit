import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IssueDetail } from "./IssueDetail.js";
import { useUiStore } from "../stores/ui-store.js";
import type { IssueSelection } from "../stores/issues-store.js";
import type { DocEntry, RepoInfo, TrackerComment, TrackerInfo, TrackerIssue } from "../../server/shared/types.js";

const SELECTION: IssueSelection = {
  tracker: "linear",
  id: "node-1",
  identifier: "SHI-1",
  title: "Seed title",
  url: "https://linear.app/x/issue/SHI-1",
};

const INFO: TrackerInfo = { id: "linear", kind: "linear" as const, label: "Linear", configured: true };

function makeIssue(over: Partial<TrackerIssue> = {}): TrackerIssue {
  return {
    id: "node-1",
    identifier: "SHI-1",
    title: "Redesign the auth flow",
    url: "https://linear.app/x/issue/SHI-1",
    description: "Body paragraph here.",
    priority: { level: "urgent", sortOrder: 0, label: "Urgent" },
    status: { name: "In Progress", type: "started" },
    labels: [{ name: "security" }, { name: "bug" }],
    assignee: { name: "Nik" },
    ...over,
  };
}

function baseProps() {
  return {
    selection: SELECTION,
    detail: makeIssue(),
    loading: false,
    error: null as string | null,
    info: INFO,
    canStart: true,
    repos: [] as RepoInfo[],
    docs: null as DocEntry[] | null,
    onOpenDoc: vi.fn(),
    comments: [] as TrackerComment[] | null,
    commentsLoading: false,
    commentsError: null as string | null,
    availableStatuses: [] as { name: string; type?: string }[],
    canEditPriority: true,
    availableLabels: [{ name: "security" }, { name: "bug" }, { name: "design" }],
    canEditLabels: true,
    onBack: vi.fn(),
    onRefresh: vi.fn(),
    onStartSession: vi.fn(),
    onPostComment: vi.fn(async () => null as string | null),
    onSetStatus: vi.fn(async () => null as string | null),
    onSetPriority: vi.fn(async () => null as string | null),
    onFetchLabels: vi.fn(),
    onSetLabels: vi.fn(async () => null as string | null),
  };
}

afterEach(() => {
  cleanup();
  useUiStore.getState().setToast(null);
});

describe("IssueDetail (docs/189)", () => {
  it("renders the hydrated issue with title, status, priority, labels, and body", () => {
    render(<IssueDetail {...baseProps()} />);
    expect(screen.getByText("Redesign the auth flow")).toBeInTheDocument();
    expect(screen.getByText("In Progress")).toBeInTheDocument();
    expect(screen.getByText("Urgent")).toBeInTheDocument();
    expect(screen.getByText("security")).toBeInTheDocument();
    expect(screen.getByText("bug")).toBeInTheDocument();
    expect(screen.getByText("Nik")).toBeInTheDocument();
    expect(screen.getByText("Body paragraph here.")).toBeInTheDocument();
  });

  it("keeps the tracker deep link as the only external escape hatch", () => {
    render(<IssueDetail {...baseProps()} />);
    const link = screen.getByRole("link") as HTMLAnchorElement;
    expect(link.href).toBe("https://linear.app/x/issue/SHI-1");
    expect(link.target).toBe("_blank");
    expect(screen.getByText(/Open in Linear/)).toBeInTheDocument();
  });

  it("shows the skeleton when loading with no detail yet", () => {
    render(<IssueDetail {...baseProps()} detail={null} loading />);
    expect(screen.getByTestId("issue-detail-skeleton")).toBeInTheDocument();
  });

  it("shows an error state with retry when the fetch fails and there is no detail", () => {
    const props = { ...baseProps(), detail: null, error: "Issue not found" };
    render(<IssueDetail {...props} />);
    expect(screen.getByText("Issue not found")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    expect(props.onRefresh).toHaveBeenCalled();
  });

  it("says that a refresh failed while it keeps showing the issue", () => {
    render(<IssueDetail {...baseProps()} error="Linear unreachable" />);
    expect(screen.getByRole("alert")).toHaveTextContent("Linear unreachable");
    expect(screen.getByText("Redesign the auth flow")).toBeInTheDocument();
  });

  it("fires onBack and onStartSession from the controls", () => {
    const props = baseProps();
    render(<IssueDetail {...props} />);
    fireEvent.click(screen.getByRole("button", { name: /Issues/i }));
    expect(props.onBack).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Start session/i }));
    expect(props.onStartSession).toHaveBeenCalledWith(props.detail);
  });

  it("edits the status inline from the detail view (docs/191)", async () => {
    const user = userEvent.setup();
    const props = {
      ...baseProps(),
      detail: makeIssue({
        availableStatuses: [
          { name: "In Progress", type: "started" },
          { name: "Done", type: "completed" },
        ],
      }),
    };
    render(<IssueDetail {...props} />);
    await user.click(screen.getByLabelText(/Change status/));
    await user.click(screen.getByRole("menuitem", { name: "Done" }));
    expect(props.onSetStatus).toHaveBeenCalledWith("Done");
  });

  it("offers an editable priority for Linear", () => {
    render(<IssueDetail {...baseProps()} />);
    expect(screen.getByLabelText(/Change priority/)).toBeInTheDocument();
  });

  it("renders priority read-only when the tracker can't edit it (GitHub)", () => {
    render(<IssueDetail {...baseProps()} canEditPriority={false} />);
    expect(screen.queryByLabelText(/Change priority/)).toBeNull();
    expect(screen.getByText("Urgent")).toBeInTheDocument();
  });

  it("renders an empty-description placeholder", () => {
    render(<IssueDetail {...baseProps()} detail={makeIssue({ description: undefined })} />);
    expect(screen.getByText("No description.")).toBeInTheDocument();
  });
});

describe("IssueDetail design docs (docs/347)", () => {
  const plan: DocEntry = { path: "docs/001-auth/plan.md", title: "Auth", issues: ["SHI-1"] };
  const requirements: DocEntry = { path: "docs/001-auth/requirements.md", title: "Requirements", issues: ["SHI-1"] };

  it("lists the docs and opens the one that is clicked", () => {
    const props = { ...baseProps(), docs: [plan, requirements] };
    render(<IssueDetail {...props} />);
    expect(screen.getByRole("heading", { name: /Design docs/ })).toBeInTheDocument();
    fireEvent.click(screen.getByText("docs/001-auth/requirements.md"));
    expect(props.onOpenDoc).toHaveBeenCalledExactlyOnceWith(requirements);
  });

  it.each([["none point to the issue", []], ["they are not read yet", null]])("shows no section when %s", (_name, docs) => {
    render(<IssueDetail {...baseProps()} docs={docs} />);
    expect(screen.queryByRole("heading", { name: /Design docs/ })).not.toBeInTheDocument();
  });
});

describe("IssueDetail label editing", () => {
  it("removes a label via its chip ✕, committing the remaining set", () => {
    const props = baseProps();
    render(<IssueDetail {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove security" }));
    expect(props.onSetLabels).toHaveBeenCalledWith(["bug"]);
  });

  it("says why a label could not be removed", async () => {
    render(<IssueDetail {...baseProps()} onSetLabels={async () => "Linear API error (502)"} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove security" }));
    await waitFor(() => expect(useUiStore.getState().toast).toMatchObject({
      message: "Could not remove security: Linear API error (502)", variant: "error",
    }));
  });

  it("opens the editor (lazily fetching the set) and adds an existing label", async () => {
    const user = userEvent.setup();
    const props = baseProps();
    render(<IssueDetail {...props} />);
    await user.click(screen.getByRole("button", { name: "Edit labels" }));
    expect(props.onFetchLabels).toHaveBeenCalled();
    await user.click(screen.getByRole("menuitemcheckbox", { name: "design" }));
    expect(props.onSetLabels).toHaveBeenCalledWith(["security", "bug", "design"]);
  });

  it("shows an Add-label affordance when the issue has no labels", () => {
    render(<IssueDetail {...baseProps()} detail={makeIssue({ labels: [] })} />);
    expect(screen.getByRole("button", { name: "Edit labels" })).toHaveTextContent("Add label");
  });

  it("hides label editing affordances when the tracker can't edit labels", () => {
    render(<IssueDetail {...baseProps()} canEditLabels={false} />);
    expect(screen.queryByRole("button", { name: "Edit labels" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove security" })).toBeNull();
    expect(screen.getByText("security")).toBeInTheDocument();
  });
});

describe("IssueDetail comments (docs/189 follow-up)", () => {
  const COMMENT: TrackerComment = {
    id: "c-1",
    body: "First reply on the thread.",
    author: { name: "Reviewer" },
    createdAt: "2026-06-01T00:00:00.000Z",
  };

  it("renders the comment thread with author and body", () => {
    render(<IssueDetail {...baseProps()} comments={[COMMENT]} />);
    expect(screen.getByText("Reviewer")).toBeInTheDocument();
    expect(screen.getByText("First reply on the thread.")).toBeInTheDocument();
    expect(screen.getByText("· 1")).toBeInTheDocument();
  });

  it("shows a loading hint until the thread is fetched (comments null)", () => {
    render(<IssueDetail {...baseProps()} comments={null} commentsLoading />);
    expect(screen.getByText("Loading comments…")).toBeInTheDocument();
  });

  it("shows the empty state when the thread has no comments", () => {
    render(<IssueDetail {...baseProps()} comments={[]} />);
    expect(screen.getByText("No comments yet.")).toBeInTheDocument();
  });

  it("surfaces a fetch error for the thread", () => {
    render(<IssueDetail {...baseProps()} comments={null} commentsError="Linear unreachable" />);
    expect(screen.getByText("Linear unreachable")).toBeInTheDocument();
  });

  it("posts a comment and clears the draft on success", async () => {
    const props = baseProps();
    render(<IssueDetail {...props} />);
    const input = screen.getByTestId("issue-comment-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Looks good to me" } });
    fireEvent.click(screen.getByRole("button", { name: /^Comment$/i }));
    await waitFor(() => expect(props.onPostComment).toHaveBeenCalledWith("Looks good to me"));
    await waitFor(() => expect(input.value).toBe(""));
  });

  it("keeps the draft and shows an error when posting fails", async () => {
    const props = { ...baseProps(), onPostComment: vi.fn(async () => "Posting failed") };
    render(<IssueDetail {...props} />);
    const input = screen.getByTestId("issue-comment-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Draft survives" } });
    fireEvent.click(screen.getByRole("button", { name: /^Comment$/i }));
    await waitFor(() => expect(screen.getByText("Posting failed")).toBeInTheDocument());
    expect(input.value).toBe("Draft survives");
  });

  it("disables the Comment button for an empty draft", () => {
    render(<IssueDetail {...baseProps()} />);
    expect(screen.getByRole("button", { name: /^Comment$/i })).toBeDisabled();
  });
});

describe("IssueDetail comment anchoring (planning#105)", () => {
  const THREAD: TrackerComment[] = [
    { id: "c-1", body: "First reply.", author: { name: "A" } },
    { id: "c-2", body: "Second reply, the target.", author: { name: "B" } },
  ];

  function stubScroll() {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    return scrollIntoView;
  }

  it("scrolls to the anchored comment once the thread lands and consumes the anchor", async () => {
    const scrollIntoView = stubScroll();
    const onAnchorConsumed = vi.fn();
    const { container } = render(
      <IssueDetail
        {...baseProps()}
        comments={THREAD}
        anchorCommentId="c-2"
        onAnchorConsumed={onAnchorConsumed}
      />,
    );
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    expect(onAnchorConsumed).toHaveBeenCalled();
    const target = container.querySelector('[data-comment-id="c-2"]');
    expect(target?.className).toMatch(/bg-\(--color-bg-hover\)/);
    const other = container.querySelector('[data-comment-id="c-1"]');
    expect(other?.className).not.toMatch(/bg-\(--color-bg-hover\)/);
  });

  it("consumes a stale anchor that matches no comment without scrolling", async () => {
    const scrollIntoView = stubScroll();
    const onAnchorConsumed = vi.fn();
    render(
      <IssueDetail
        {...baseProps()}
        comments={THREAD}
        anchorCommentId="c-missing"
        onAnchorConsumed={onAnchorConsumed}
      />,
    );
    await waitFor(() => expect(onAnchorConsumed).toHaveBeenCalled());
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("waits for the thread before anchoring (no consume while comments are null)", () => {
    const scrollIntoView = stubScroll();
    const onAnchorConsumed = vi.fn();
    render(
      <IssueDetail
        {...baseProps()}
        comments={null}
        commentsLoading
        anchorCommentId="c-2"
        onAnchorConsumed={onAnchorConsumed}
      />,
    );
    expect(onAnchorConsumed).not.toHaveBeenCalled();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});
