import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { PrDetailPanel } from "./PrDetailPanel.js";
import { usePrStore } from "../stores/pr-store.js";
import { useUiStore } from "../stores/ui-store.js";
import type { PrCardState } from "../stores/pr-store.js";

beforeEach(() => {
  usePrStore.setState({ statusBySession: {}, cardBySession: {}, autoMergeBySession: {} });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useUiStore.getState().setToast(null);
});

function setCard(sessionId: string, card: PrCardState) {
  usePrStore.setState((s) => ({
    cardBySession: { ...s.cardBySession, [sessionId]: card },
  }));
}

const openPrCard: PrCardState = {
  cardId: "c1",
  phase: "open",
  pr: {
    number: 42,
    title: "Add inline PR detail panel",
    body: "## Summary\n\nThis PR adds the panel.",
    createdAt: "2026-05-20T10:00:00Z",
    author: { login: "alice", avatarUrl: "https://avatars.example/alice.png" },
    url: "https://github.com/o/r/pull/42",
    baseBranch: "main",
    headBranch: "feature-branch",
    insertions: 100,
    deletions: 20,
    files: [
      { path: "src/client/App.tsx", status: "M", insertions: 80, deletions: 10 },
      { path: "src/client/components/PrDetailPanel.tsx", status: "A", insertions: 20, deletions: 0 },
    ],
  },
  checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
};

describe("PrDetailPanel", () => {
  it("shows an empty state when the session has no PR", () => {
    render(<PrDetailPanel sessionId="none" />);
    expect(screen.getByText(/No pull request for this session/i)).toBeInTheDocument();
  });

  it("renders header, number, branches, and diff stats", () => {
    setCard("s1", openPrCard);
    render(<PrDetailPanel sessionId="s1" />);

    expect(screen.getByText("Add inline PR detail panel")).toBeInTheDocument();
    expect(screen.getByText("#42")).toBeInTheDocument();
    expect(screen.getByText("main")).toBeInTheDocument();
    expect(screen.getByText("feature-branch")).toBeInTheDocument();
    expect(screen.getByText("@alice")).toBeInTheDocument();
    expect(screen.getByText("+100")).toBeInTheDocument();
    expect(screen.getByText("-20")).toBeInTheDocument();
  });

  it("renders the markdown description body", () => {
    setCard("s1", openPrCard);
    render(<PrDetailPanel sessionId="s1" />);
    expect(screen.getByText("Summary")).toBeInTheDocument();
    expect(screen.getByText("This PR adds the panel.")).toBeInTheDocument();
  });

  it("shows a placeholder when there is no description", () => {
    setCard("s1", { ...openPrCard, pr: { ...openPrCard.pr!, body: undefined } });
    render(<PrDetailPanel sessionId="s1" />);
    expect(screen.getByText(/No description provided/i)).toBeInTheDocument();
  });

  it("renders a passing checks summary in the Status section", () => {
    setCard("s1", openPrCard);
    render(<PrDetailPanel sessionId="s1" />);
    expect(screen.getByText("3/3 checks passed")).toBeInTheDocument();
  });

  it("renders PR status actions in the Status section", () => {
    setCard("s1", {
      ...openPrCard,
      autoMerge: { enabled: false, mergeMethod: "squash" },
    });
    render(<PrDetailPanel sessionId="s1" />);
    expect(screen.getByText("Squash and merge")).toBeInTheDocument();
    expect(screen.getByText("Auto-merge")).toBeInTheDocument();
  });

  it("shows no auto-merge state on a merged PR", () => {
    setCard("s1", {
      ...openPrCard,
      phase: "merged",
      checks: { state: "pending", total: 3, passed: 2, failed: 0, pending: 1 },
    });
    usePrStore.setState({ autoMergeBySession: { s1: { enabled: true, mergeMethod: "squash" } } });
    render(<PrDetailPanel sessionId="s1" />);

    expect(screen.queryByText("Auto-merge")).toBeNull();
    expect(screen.queryByText("Will merge when CI passes.")).toBeNull();
  });

  it("lists failed checks when CI is failing", () => {
    setCard("s1", {
      ...openPrCard,
      checks: {
        state: "failure",
        total: 3,
        passed: 2,
        failed: 1,
        pending: 0,
        failedChecks: [{ name: "lint", summary: "2 errors" }],
      },
    });
    render(<PrDetailPanel sessionId="s1" />);
    expect(screen.getByText(/1 of 3 checks failing/i)).toBeInTheDocument();
    expect(screen.getByText("lint")).toBeInTheDocument();
  });

  it("names a workflow that did not start and still offers the merge", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { ...openPrCard.checks!, startupFailures: [{ name: "Labeler", summary: "workflow did not start" }] },
      autoMerge: { enabled: false, mergeMethod: "squash" },
    });
    render(<PrDetailPanel sessionId="s1" />);
    expect(screen.getByText("1 of 4 checks failing")).toBeInTheDocument();
    expect(screen.getByText("Labeler")).toBeInTheDocument();
    expect(screen.getByText("Squash and merge")).toBeInTheDocument();
    expect(screen.queryByText("Fix CI")).toBeNull();
  });

  it("shows a Draft badge and marks a draft PR ready for review", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ number: 42 }), { status: 200 }));
    setCard("s1", { ...openPrCard, pr: { ...openPrCard.pr!, isDraft: true } });
    render(<PrDetailPanel sessionId="s1" />);

    expect(screen.getByText("Draft")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ready for review" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Convert to draft" })).toBeInTheDocument();
    });
    expect(screen.queryByText("Draft")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/s1/pr/42/ready", expect.objectContaining({ method: "POST" }));
  });

  it("converts an open PR to draft", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ number: 42 }), { status: 200 }));
    setCard("s1", openPrCard);
    render(<PrDetailPanel sessionId="s1" />);

    fireEvent.click(screen.getByRole("button", { name: "Convert to draft" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Ready for review" })).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/s1/pr/42/draft", expect.objectContaining({ method: "POST" }));
  });

  it("offers no draft toggle on a merged PR", () => {
    setCard("s1", { ...openPrCard, phase: "merged" });
    render(<PrDetailPanel sessionId="s1" />);
    expect(screen.queryByRole("button", { name: "Convert to draft" })).not.toBeInTheDocument();
  });

  it("links the Open state badge to the PR on GitHub", () => {
    setCard("s1", openPrCard);
    render(<PrDetailPanel sessionId="s1" />);

    const link = screen.getByTitle("View on GitHub");
    expect(link.tagName).toBe("A");
    expect(link).toHaveAttribute("href", "https://github.com/o/r/pull/42");
    expect(link).toHaveTextContent("Open");
  });

  it("offers a View full diff button in the Files section", () => {
    setCard("s1", openPrCard);
    render(<PrDetailPanel sessionId="s1" />);
    expect(screen.getByText("View full diff")).toBeInTheDocument();
  });

  it("says so when the diff cannot be loaded", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 500 }));
    setCard("s1", openPrCard);
    render(<PrDetailPanel sessionId="s1" />);
    fireEvent.click(screen.getByText("View full diff"));
    await waitFor(() => expect(useUiStore.getState().toast).toMatchObject({
      message: "Failed to fetch diff: 500", variant: "error",
    }));
  });

  it("renders per-file rows in the Files section", () => {
    setCard("s1", openPrCard);
    render(<PrDetailPanel sessionId="s1" />);
    expect(screen.getByText("src/client/App.tsx")).toBeInTheDocument();
    expect(screen.getByText("src/client/components/PrDetailPanel.tsx")).toBeInTheDocument();
    expect(screen.getByTitle("Added")).toHaveTextContent("A");
  });

  describe("Phase 2 — editing", () => {
    it("edits the title via PATCH and optimistically updates", async () => {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(JSON.stringify({ number: 42 }), { status: 200 }));
      setCard("s1", openPrCard);
      render(<PrDetailPanel sessionId="s1" />);

      fireEvent.click(screen.getByLabelText("Edit title"));
      const input = screen.getByLabelText("PR title") as HTMLInputElement;
      fireEvent.change(input, { target: { value: "A better title" } });
      fireEvent.click(screen.getByLabelText("Save title"));

      await waitFor(() => {
        expect(screen.getByText("A better title")).toBeInTheDocument();
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sessions/s1/pr/42",
        expect.objectContaining({ method: "PATCH" }),
      );

      expect(usePrStore.getState().cardBySession.s1.pr?.title).toBe("A better title");
    });

    it("reverts the title and shows an error banner when the PATCH fails", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ error: "nope" }), { status: 500 }),
      );
      setCard("s1", openPrCard);
      render(<PrDetailPanel sessionId="s1" />);

      fireEvent.click(screen.getByLabelText("Edit title"));
      fireEvent.change(screen.getByLabelText("PR title"), {
        target: { value: "Broken title" },
      });
      fireEvent.click(screen.getByLabelText("Save title"));

      await waitFor(() => {
        expect(screen.getByText("nope")).toBeInTheDocument();
      });

      expect(usePrStore.getState().cardBySession.s1.pr?.title).toBe("Add inline PR detail panel");
    });

    it("edits the description body via PATCH", async () => {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(JSON.stringify({ number: 42 }), { status: 200 }));
      setCard("s1", openPrCard);
      render(<PrDetailPanel sessionId="s1" />);

      fireEvent.click(screen.getByLabelText("Edit description"));
      const textarea = screen.getByPlaceholderText(/Describe this pull request/i);
      fireEvent.change(textarea, { target: { value: "Updated body text" } });
      fireEvent.click(screen.getByText("Save"));

      await waitFor(() => {
        expect(screen.getByText("Updated body text")).toBeInTheDocument();
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sessions/s1/pr/42",
        expect.objectContaining({ method: "PATCH" }),
      );
    });

    it("does not offer editing affordances for a merged PR", () => {
      setCard("s1", { ...openPrCard, phase: "merged" });
      render(<PrDetailPanel sessionId="s1" />);
      expect(screen.queryByLabelText("Edit title")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("Edit description")).not.toBeInTheDocument();
    });
  });
});
