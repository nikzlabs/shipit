import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PrLifecycleCard, PrStateBadge } from "./PrLifecycleCard.js";
import { usePrStore } from "../stores/pr-store.js";
import type { PrCardState } from "../stores/pr-store.js";
import { AUTO_MERGE_ICON_CLASS } from "../design-tokens.js";
import { useGitStore } from "../stores/git-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useCommentStore } from "../stores/comment-store.js";
import { useIssuesStore } from "../stores/issues-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import type { PrMergeableState, PrReviewDecision, SessionInfo } from "../../server/shared/types.js";
import type { NotableFileChange } from "../../server/shared/types/github-types.js";
import { saveChangedDocsExpanded } from "../utils/local-storage.js";
import { CREATE_PR_PROMPT } from "../utils/create-pr.js";

function mockMatchMedia(isMobile: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 767px)" ? isMobile : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
}

function makeSession(overrides: Partial<SessionInfo> & { id: string }): SessionInfo {
  return {
    title: overrides.id,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: "2026-01-01T00:00:00.000Z",
    remoteUrl: "https://github.com/o/r.git",
    ...overrides,
  };
}

beforeEach(() => {

  mockMatchMedia(false);
  usePrStore.setState({
    statusBySession: {},
    cardBySession: {},
    autoMergeBySession: {},
  });

  useGitStore.getState().reset();
  useSessionStore.setState({ activeRunnerSessions: new Set<string>(), isLoading: false, activity: undefined, sessions: [], messages: [], queuedMessages: [], backgroundTaskSessions: new Map() });
  useCommentStore.setState({ commentsBySession: {} });
  useSettingsStore.setState({ autoFixCi: false });
});

afterEach(() => {
  vi.restoreAllMocks();

  vi.unstubAllGlobals();
  cleanup();
});

function setMergeable(
  sessionId: string,
  mergeable: PrMergeableState,
  reviewDecision: PrReviewDecision = "none",
) {
  usePrStore.setState((s) => ({
    statusBySession: {
      ...s.statusBySession,
      [sessionId]: {
        sessionId,
        prNumber: 1,
        prUrl: "https://github.com/o/r/pull/1",
        prTitle: "Test PR",
        prBody: "",
        prState: "open",
        baseBranch: "main",
        headBranch: "feature",
        insertions: 10,
        deletions: 5,
        checks: { state: "success", total: 1, passed: 1, failed: 0, pending: 0 },
        mergeable,
        reviewDecision,
        autoMergeEnabled: false,
      },
    },
  }));
}

function setCard(sessionId: string, card: PrCardState) {
  usePrStore.setState((s) => ({
    cardBySession: { ...s.cardBySession, [sessionId]: card },
  }));
}

function setNotableFiles(sessionId: string, files: NotableFileChange[]) {
  usePrStore.setState((s) => ({
    notableFilesBySession: { ...s.notableFilesBySession, [sessionId]: files },
  }));
}

function setStatus(sessionId: string, prState: "open" | "merged", checksState?: string) {
  usePrStore.setState({
    statusBySession: {
      ...usePrStore.getState().statusBySession,
      [sessionId]: {
        sessionId,
        prNumber: 1,
        prUrl: "https://github.com/o/r/pull/1",
        prTitle: "Test PR",
        prBody: "",
        prState,
        baseBranch: "main",
        headBranch: "feature",
        insertions: 10,
        deletions: 5,
        checks: {
          state: (checksState ?? "none") as "pending" | "success" | "failure" | "none",
          total: 0,
          passed: 0,
          failed: 0,
          pending: 0,
        },
        mergeable: "mergeable",
        reviewDecision: "none",
        autoMergeEnabled: false,
      },
    },
  });
}

const openPrCard: PrCardState = {
  cardId: "c1",
  phase: "open",
  pr: {
    number: 42,
    title: "Add feature",
    url: "https://github.com/o/r/pull/42",
    baseBranch: "main",
    headBranch: "feature-branch",
    insertions: 100,
    deletions: 20,
  },
};

describe("PrLifecycleCard", () => {
  it("renders the right cluster (search + overflow) even when no PR card exists", () => {

    render(<PrLifecycleCard sessionId="no-card" onSearch={vi.fn()} />);
    expect(screen.getByLabelText("Search conversation")).toBeInTheDocument();
    expect(screen.getByLabelText("Pull request actions")).toBeInTheDocument();
  });

  it("renders ready phase with diff stats and create button", () => {
    setCard("s1", {
      cardId: "c1",
      phase: "ready",
      totalInsertions: 30,
      totalDeletions: 2,
    });

    render(<PrLifecycleCard sessionId="s1" onCreatePr={vi.fn()} />);

    expect(screen.getByText("+30")).toBeInTheDocument();
    expect(screen.getByText("-2")).toBeInTheDocument();
    expect(screen.getByText("Create PR")).toBeInTheDocument();
  });

  it("renders the 'Previously merged #N' breadcrumb on a re-armed ready card (docs/202)", () => {
    setCard("s1", {
      cardId: "c1",
      phase: "ready",
      totalInsertions: 5,
      totalDeletions: 1,
      previousMergedPr: { number: 42, url: "https://github.com/o/r/pull/42", title: "Old PR", baseBranch: "main" },
    });

    render(<PrLifecycleCard sessionId="s1" onCreatePr={vi.fn()} />);

    expect(screen.getByText(/Previously merged #42/)).toBeInTheDocument();

    const breadcrumb = screen.getByRole("link", { name: /Previously merged #42/ });
    expect(breadcrumb).toHaveAttribute("href", "https://github.com/o/r/pull/42");

    expect(breadcrumb.querySelector("svg")).toBeNull();
  });

  it("breadcrumb yields width instead of crushing the session title", () => {
    setCard("s1", {
      cardId: "c1",
      phase: "ready",
      totalInsertions: 5,
      totalDeletions: 1,
      previousMergedPr: { number: 42, url: "https://github.com/o/r/pull/42", title: "Old PR", baseBranch: "main" },
    });

    render(<PrLifecycleCard sessionId="s1" onCreatePr={vi.fn()} />);

    const breadcrumb = screen.getByRole("link", { name: /Previously merged #42/ });
    expect(breadcrumb.className).not.toContain("shrink-0");

    expect(breadcrumb.className).toContain("min-w-0");
    expect(breadcrumb.className).toContain("shrink-[3]");
    expect(breadcrumb.querySelector(".truncate")).not.toBeNull();

    expect(breadcrumb).toHaveAttribute("title", "Previously merged: Old PR");
  });

  it("renders the breadcrumb on a re-armed open card too (docs/202)", () => {
    setCard("s1", {
      cardId: "c1",
      phase: "open",
      pr: {
        number: 7,
        title: "New PR",
        url: "https://github.com/o/r/pull/7",
        baseBranch: "main",
        headBranch: "feature",
        insertions: 3,
        deletions: 0,
      },
      previousMergedPr: { number: 42, url: "https://github.com/o/r/pull/42", title: "Old PR", baseBranch: "main" },
    });

    render(<PrLifecycleCard sessionId="s1" onCreatePr={vi.fn()} />);
    expect(screen.getByText(/Previously merged #42/)).toBeInTheDocument();
  });

  it("ready phase no longer hosts the Auto-merge toggle (moved to top-bar overflow)", async () => {
    const user = userEvent.setup();
    setCard("s1", {
      cardId: "c1",
      phase: "ready",
      totalInsertions: 30,
      totalDeletions: 2,
    });

    render(<PrLifecycleCard sessionId="s1" onCreatePr={vi.fn()} />);
    await user.click(screen.getByLabelText("Pull request actions"));
    expect(screen.queryByText("Auto-merge")).toBeNull();
    expect(screen.queryByText("Auto-fix")).toBeNull();
  });

  it("renders the create button in the ready phase even without diff stats only when stats exist", async () => {
    setCard("s1", {
      cardId: "c1",
      phase: "ready",
      headBranch: "shipit/new-work",
    });

    render(<PrLifecycleCard sessionId="s1" onCreatePr={vi.fn()} />);

    expect(screen.queryByText("Create PR")).toBeNull();
  });

  it("shows the session title (not the branch slug) in the ready phase", () => {
    useSessionStore.setState({
      sessions: [makeSession({ id: "s1", title: "Add user authentication" })],
    });
    setCard("s1", {
      cardId: "c1",
      phase: "ready",
      headBranch: "shipit/pr-panel-pf_7ol",
      totalInsertions: 12,
      totalDeletions: 3,
    });

    render(<PrLifecycleCard sessionId="s1" onCreatePr={vi.fn()} />);

    expect(screen.getByText("Add user authentication")).toBeInTheDocument();
    expect(screen.queryByText("shipit/pr-panel-pf_7ol")).not.toBeInTheDocument();
  });

  it("falls back to the first user message when the title is still the pre-graduation placeholder", () => {
    useSessionStore.setState({
      sessions: [makeSession({ id: "s1", title: "New session" })],
      messages: [{ role: "user", text: "wire up dark mode toggle in the header" }],
    });
    setCard("s1", {
      cardId: "c1",
      phase: "ready",
      headBranch: "shipit/new-work",
      totalInsertions: 1,
      totalDeletions: 0,
    });

    render(<PrLifecycleCard sessionId="s1" onCreatePr={vi.fn()} />);

    expect(screen.getByText("wire up dark mode toggle in the header")).toBeInTheDocument();
    // Never fall back to the branch slug — that would be noise.
    expect(screen.queryByText("shipit/new-work")).not.toBeInTheDocument();
  });

  it("never shows the branch slug as the pre-PR label, even when title and messages are both empty", () => {
    setCard("s1", {
      cardId: "c1",
      phase: "ready",
      headBranch: "shipit/new-work",
      totalInsertions: 1,
      totalDeletions: 0,
    });

    render(<PrLifecycleCard sessionId="s1" onCreatePr={vi.fn()} />);

    expect(screen.queryByText("shipit/new-work")).not.toBeInTheDocument();
  });

  it("exposes Copy branch name in the overflow menu with a tooltip showing the actual branch", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    setCard("s1", {
      cardId: "c1",
      phase: "ready",
      headBranch: "shipit/copy-target",
      totalInsertions: 1,
      totalDeletions: 0,
    });

    render(<PrLifecycleCard sessionId="s1" onCreatePr={vi.fn()} />);
    await user.click(screen.getByLabelText("Pull request actions"));

    const item = screen.getByRole("menuitem", { name: "Copy branch name" });
    expect(item).toBeInTheDocument();
    expect(item).toHaveAttribute("title", "Copy shipit/copy-target");

    await user.click(item);
    expect(writeText).toHaveBeenCalledWith("shipit/copy-target");
  });

  it("hides the Copy branch name menu item when no branch is known", async () => {
    const user = userEvent.setup();
    render(<PrLifecycleCard sessionId="no-card" onSearch={vi.fn()} />);
    await user.click(screen.getByLabelText("Pull request actions"));
    expect(screen.queryByRole("menuitem", { name: "Copy branch name" })).toBeNull();
  });

  describe("Sync with base overflow item", () => {
    it("rebases onto the PR's base branch when clicked", async () => {
      const user = userEvent.setup();
      useSessionStore.setState({ sessions: [makeSession({ id: "s1" })] });
      setCard("s1", {
        ...openPrCard,
        pr: { ...openPrCard.pr!, baseBranch: "develop" },
      });
      const startRebase = vi.fn().mockResolvedValue(undefined);
      useGitStore.setState({ startRebase });

      render(<PrLifecycleCard sessionId="s1" canAutoMerge />);
      await user.click(screen.getByLabelText("Pull request actions"));

      const item = screen.getByRole("menuitem", { name: "Sync with develop" });
      expect(item).toHaveAttribute("title", "Rebase onto develop and push");

      await act(async () => {
        await user.click(item);
      });
      expect(startRebase).toHaveBeenCalledWith("s1", "develop");
    });

    it("hides the item when the session has no remote", async () => {
      const user = userEvent.setup();
      setCard("s1", openPrCard);

      render(<PrLifecycleCard sessionId="s1" />);
      await user.click(screen.getByLabelText("Pull request actions"));
      expect(screen.queryByRole("menuitem", { name: /^Sync with/ })).toBeNull();
    });

    it("disables the item and does not rebase while the agent is in a turn", async () => {
      const user = userEvent.setup();
      setCard("s1", openPrCard);
      useSessionStore.setState({ sessions: [makeSession({ id: "s1" })], activeRunnerSessions: new Set(["s1"]) });
      const startRebase = vi.fn().mockResolvedValue(undefined);
      useGitStore.setState({ startRebase });

      render(<PrLifecycleCard sessionId="s1" canAutoMerge />);
      await user.click(screen.getByLabelText("Pull request actions"));

      const item = screen.getByRole("menuitem", { name: "Sync with main" });
      expect(item).toHaveAttribute("data-disabled");

      await act(async () => {
        await user.click(item);
      });
      expect(startRebase).not.toHaveBeenCalled();
    });
  });

  describe("overflow menu clicks do not open PR details", () => {
    // The overflow menu is portalled, so its clicks used to bubble to the card and navigate
    // before the user could confirm.
    it("clicking the Close PR confirm item never fires onOpenDetails", async () => {
      const user = userEvent.setup();
      mockMatchMedia(true);                                          
      useSessionStore.setState({ sessions: [makeSession({ id: "s1" })] });
      setCard("s1", openPrCard);
      const onOpenDetails = vi.fn();

      render(<PrLifecycleCard sessionId="s1" canAutoMerge onOpenDetails={onOpenDetails} />);
      await user.click(screen.getByLabelText("Pull request actions"));

      await act(async () => {
        await user.click(screen.getByRole("menuitem", { name: /Close (pull request|PR)/i }));
      });

      expect(onOpenDetails).not.toHaveBeenCalled();
    });

    it("clicking Copy branch name does not fire onOpenDetails", async () => {
      const user = userEvent.setup();
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: vi.fn().mockResolvedValue(undefined) },
      });
      setCard("s1", openPrCard);
      const onOpenDetails = vi.fn();

      render(<PrLifecycleCard sessionId="s1" onOpenDetails={onOpenDetails} />);
      await user.click(screen.getByLabelText("Pull request actions"));
      await act(async () => {
        await user.click(screen.getByRole("menuitem", { name: "Copy branch name" }));
      });
      expect(onOpenDetails).not.toHaveBeenCalled();
    });
  });

  it("keeps ready phase create button idle while a normal agent turn is running", () => {
    useSessionStore.setState({ isLoading: true, activity: { label: "Thinking..." } });
    setCard("s1", {
      cardId: "c1",
      phase: "ready",
      totalInsertions: 30,
      totalDeletions: 2,
    });

    render(<PrLifecycleCard sessionId="s1" onCreatePr={vi.fn()} />);

    const button = screen.getByRole("button", { name: "Create PR" });
    expect(button).toBeInTheDocument();
    expect(button).not.toBeDisabled();
    expect(screen.queryByText("Creating PR...")).not.toBeInTheDocument();
  });

  describe("Create PR while its request is with the agent", () => {
    const request = { role: "user" as const, text: CREATE_PR_PROMPT };
    const working = { isLoading: true, activeRunnerSessions: new Set(["s1"]), activity: { label: "Running command" } };

    it.each([
      ["runs, whatever the activity label says", { ...working, messages: [request, { role: "assistant" as const, text: "On it" }] }, true],
      ["runs and another dispatch failed", { ...working, isLoading: false, messages: [request] }, true],
      ["runs and another message is on its way", { ...working, messages: [request, { role: "user" as const, text: "Fix errors", pendingDispatch: true as const }] }, true],
      ["was just sent", { isLoading: true, messages: [request] }, true],
      ["was steered into another turn", { ...working, messages: [{ role: "user" as const, text: "Fix it" }, { ...request, steered: true as const }] }, true],
      ["waits in the queue", { ...working, messages: [], queuedMessages: [{ id: "q", text: CREATE_PR_PROMPT, position: 1 }] }, true],
      ["ended", { isLoading: false, messages: [request] }, false],
      ["ended and a background task still runs", { isLoading: true, backgroundTaskSessions: new Map([["s1", ["watch"]]]), messages: [request] }, false],
      ["belongs to an earlier turn", { ...working, messages: [request, { role: "user" as const, text: "Next" }] }, false],
    ])("when the request %s", (_name, state, creating) => {
      useSessionStore.setState(state);
      setCard("s1", { cardId: "c1", phase: "ready", totalInsertions: 30, totalDeletions: 2 });
      render(<PrLifecycleCard sessionId="s1" onCreatePr={vi.fn()} />);
      if (creating) expect(screen.getByRole("button", { name: /Creating PR/ })).toBeDisabled();
      else expect(screen.getByRole("button", { name: "Create PR" })).toBeEnabled();
    });
  });

  it("renders creating phase with spinner inside button", () => {
    setCard("s1", {
      cardId: "c1",
      phase: "creating",
      totalInsertions: 10,
      totalDeletions: 2,
    });

    render(<PrLifecycleCard sessionId="s1" />);

    const button = screen.getByRole("button", { name: /Creating PR/i });
    expect(button).toBeInTheDocument();
    expect(button).toBeDisabled();
  });

  it("renders open phase with PR title (not branch name) and diff stats", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.getByText("Add feature")).toBeInTheDocument();
    expect(screen.queryByText("feature-branch")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Copy branch name feature-branch/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByTitle("PR #42")).toBeInTheDocument();
    expect(screen.getByText(/CI/)).toBeInTheDocument();
  });

  it("shows pending review button when local line comments exist", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "pending", total: 1, passed: 0, failed: 0, pending: 1 },
    });

    const { rerender } = render(<PrLifecycleCard sessionId="s1" />);
    expect(screen.queryByRole("button", { name: /Send review/i })).not.toBeInTheDocument();

    useCommentStore.getState().addLineComment("s1", "src/a.ts", 10, "Needs a guard");
    rerender(<PrLifecycleCard sessionId="s1" />);
    expect(screen.getByRole("button", { name: /Send review \(1\)/i })).toBeInTheDocument();
  });

  it("submits pending review comments and clears them on success", async () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "pending", total: 1, passed: 0, failed: 0, pending: 1 },
    });
    useCommentStore.getState().addLineComment("s1", "src/a.ts", 10, "Needs a guard");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, count: 1 }),
    } as Response);

    render(<PrLifecycleCard sessionId="s1" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Send review \(1\)/i }));
    });

    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/s1/pr/review", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({
        comments: [{ path: "src/a.ts", line: 10, body: "Needs a guard" }],
      }),
    }));
    expect(useCommentStore.getState().getCommentCount("s1")).toBe(0);
  });

  it("renders open phase with failing checks", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "failure", total: 3, passed: 1, failed: 2, pending: 0 },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.getByTitle(/CI failed/)).toBeInTheDocument();
  });

  it("renders failed checks list when CI fails with failedChecks details", () => {
    setCard("s1", {
      ...openPrCard,
      checks: {
        state: "failure",
        total: 3,
        passed: 1,
        failed: 2,
        pending: 0,
        failedChecks: [
          { name: "lint", summary: "ESLint errors" },
          { name: "test", summary: "3 tests failed" },
        ],
      },
    });

    const { container } = render(<PrLifecycleCard sessionId="s1" />);

    expect(container.textContent).toContain("lint");
    expect(container.textContent).toContain("ESLint errors");
    expect(container.textContent).toContain("test");
    expect(container.textContent).toContain("3 tests failed");
  });

  it("shows Fix CI Issues button when CI fails and auto-fix is off", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "failure", total: 3, passed: 1, failed: 2, pending: 0 },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.getByRole("button", { name: "Fix CI" })).toHaveAttribute("title", "Fix CI");
  });

  it("disables the Fix CI button while the agent is running (no redundant fix turn)", () => {

    setCard("s1", {
      ...openPrCard,
      checks: { state: "failure", total: 3, passed: 1, failed: 2, pending: 0 },
    });
    useSessionStore.setState({ activeRunnerSessions: new Set(["s1"]) });

    render(<PrLifecycleCard sessionId="s1" />);

    const btn = screen.getByRole("button", { name: "Wait for the agent to finish" });
    expect(btn).toBeDisabled();
  });

  it("does NOT show a per-card auto-fix toggle (docs/169 — it moved to global settings)", async () => {
    const user = userEvent.setup();
    setCard("s1", {
      ...openPrCard,
      checks: { state: "failure", total: 3, passed: 1, failed: 2, pending: 0 },
    });

    render(<PrLifecycleCard sessionId="s1" canAutoMerge />);

    await user.click(screen.getByLabelText("Pull request actions"));

    expect((await screen.findAllByText("Auto-merge")).length).toBeGreaterThan(0);
    expect(screen.queryByText("Auto-fix")).toBeNull();
  });

  it("shows auto-fix running state with the attempt counter as sent", () => {
    useSettingsStore.setState({ autoFixCi: true });
    setCard("s1", {
      ...openPrCard,
      checks: { state: "failure", total: 3, passed: 1, failed: 2, pending: 0 },
      autoFix: { status: "running", attemptCount: 2, maxAttempts: 3 },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.getByText(/Auto-fixing \(attempt 2\/3\)/)).toBeInTheDocument();
  });

  it("renders the FIRST in-flight attempt as 1/3, never 0/3", () => {
    useSettingsStore.setState({ autoFixCi: true });
    setCard("s1", {
      ...openPrCard,
      checks: { state: "failure", total: 3, passed: 1, failed: 2, pending: 0 },

      autoFix: { status: "running", attemptCount: 1, maxAttempts: 3 },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.getByText(/Auto-fixing \(attempt 1\/3\)/)).toBeInTheDocument();
    expect(screen.queryByText(/attempt 0\/3/)).toBeNull();
  });

  it("shows auto-fix exhausted state", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "failure", total: 3, passed: 1, failed: 2, pending: 0 },
      autoFix: { status: "exhausted", attemptCount: 3, maxAttempts: 3 },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.getByText(/Auto-fix exhausted/)).toBeInTheDocument();

    expect(screen.getByText("Fix CI")).toBeInTheDocument();
  });

  it("hides Fix CI button when auto-fix is enabled and running", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "failure", total: 3, passed: 1, failed: 2, pending: 0 },
      autoFix: { status: "running", attemptCount: 1, maxAttempts: 3 },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.queryByText("Fix CI Issues")).toBeNull();
  });

  describe("auto-fix paused for this session", () => {
    beforeEach(() => {
      useSettingsStore.setState({ autoFixCi: true });
      useSessionStore.setState({ sessions: [makeSession({ id: "s1", autoFixCiPaused: true })] });
    });

    it("says the running fix turn will finish, not that it is auto-fixing", () => {
      setCard("s1", {
        ...openPrCard,
        checks: { state: "failure", total: 3, passed: 1, failed: 2, pending: 0 },
        autoFix: { status: "running", attemptCount: 1, maxAttempts: 3 },
      });

      render(<PrLifecycleCard sessionId="s1" />);

      expect(screen.getByText("Auto-fix paused — the current fix turn will finish")).toBeInTheDocument();
      expect(screen.queryByText(/Auto-fixing/)).toBeNull();
    });

    it("says auto-fix is off when the workspace setting went off during the fix turn", () => {
      useSettingsStore.setState({ autoFixCi: false });
      useSessionStore.setState({ sessions: [makeSession({ id: "s1" })] });
      setCard("s1", {
        ...openPrCard,
        checks: { state: "failure", total: 3, passed: 1, failed: 2, pending: 0 },
        autoFix: { status: "running", attemptCount: 1, maxAttempts: 3 },
      });

      render(<PrLifecycleCard sessionId="s1" />);

      expect(screen.getByText("Auto-fix off — the current fix turn will finish")).toBeInTheDocument();
      expect(screen.queryByText(/Auto-fixing/)).toBeNull();
    });

    it("offers Fix CI once no fix turn runs, though the workspace setting is on", () => {
      setCard("s1", {
        ...openPrCard,
        checks: { state: "failure", total: 3, passed: 1, failed: 2, pending: 0 },
        autoFix: { status: "deferred", attemptCount: 0, maxAttempts: 3 },
      });

      render(<PrLifecycleCard sessionId="s1" />);

      expect(screen.getByRole("button", { name: "Fix CI" })).toBeInTheDocument();
    });
  });

  it("does not show failure list or fix button when CI passes", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.queryByText("Fix CI")).toBeNull();
    fireEvent.click(screen.getByLabelText("Pull request actions"));
    expect(screen.queryByText("Auto-fix")).toBeNull();
    expect(screen.queryByText("Auto-merge")).toBeNull();
  });

  describe("auto-resolve failure banner", () => {
    const exhausted = (lastError: string): PrCardState => ({
      ...openPrCard,
      autoResolve: { status: "exhausted", attemptCount: 3, maxAttempts: 3, lastError },
    });

    beforeEach(() => {
      useSettingsStore.setState({ autoResolveConflicts: true });
    });

    afterEach(() => {
      useSettingsStore.setState({ autoResolveConflicts: false });
    });

    it("docs/338 — is hidden while auto-resolve is paused for this session, where Retry would do nothing", () => {
      useSessionStore.setState({ sessions: [makeSession({ id: "s1", autoResolveConflictsPaused: true })] });
      setCard("s1", exhausted("timeout"));

      render(<PrLifecycleCard sessionId="s1" />);
      expect(screen.queryByTestId("auto-resolve-last-error")).toBeNull();
    });

    it("caps the error message height and scrolls the overflow", () => {
      setCard("s1", exhausted("error: could not apply abc1234\n".repeat(200)));

      render(<PrLifecycleCard sessionId="s1" />);

      const box = screen.getByTestId("auto-resolve-last-error");
      expect(box.className).toContain("max-h-20");
      expect(box.className).toContain("overflow-y-auto");
    });

    it("closes on dismiss and stays closed while the failure is the same", () => {
      setCard("s1", exhausted("timeout"));

      render(<PrLifecycleCard sessionId="s1" />);
      expect(screen.getByTestId("auto-resolve-last-error")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("auto-resolve-dismiss"));
      expect(screen.queryByTestId("auto-resolve-last-error")).toBeNull();

      // A repeat snapshot of the SAME exhausted state must not re-open it.
      act(() => setCard("s1", exhausted("timeout")));
      expect(screen.queryByTestId("auto-resolve-last-error")).toBeNull();
    });

    it("re-opens when a different failure replaces the dismissed one directly", () => {
      setCard("s1", exhausted("timeout"));

      render(<PrLifecycleCard sessionId="s1" />);
      fireEvent.click(screen.getByTestId("auto-resolve-dismiss"));
      expect(screen.queryByTestId("auto-resolve-last-error")).toBeNull();

      act(() => setCard("s1", exhausted("error: could not apply abc1234")));
      expect(screen.getByTestId("auto-resolve-last-error")).toHaveTextContent(
        /could not apply abc1234/,
      );
    });

    it("keeps the error scrollable by keyboard and names both controls", () => {
      setCard("s1", exhausted("error: could not apply abc1234\n".repeat(200)));

      render(<PrLifecycleCard sessionId="s1" />);

      // Without a tab stop, a keyboard-only user cannot scroll the clipped text.
      expect(screen.getByTestId("auto-resolve-last-error")).toHaveAttribute("tabindex", "0");
      expect(screen.getByRole("button", { name: "Dismiss auto-resolve failure" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    });

    it("re-opens for a later failure, because the status leaves exhausted first", () => {
      setCard("s1", exhausted("timeout"));

      render(<PrLifecycleCard sessionId="s1" />);
      fireEvent.click(screen.getByTestId("auto-resolve-dismiss"));
      expect(screen.queryByTestId("auto-resolve-last-error")).toBeNull();

      act(() =>
        setCard("s1", {
          ...openPrCard,
          autoResolve: { status: "idle", attemptCount: 0, maxAttempts: 3 },
        }),
      );

      act(() => setCard("s1", exhausted("timeout")));
      expect(screen.getByTestId("auto-resolve-last-error")).toBeInTheDocument();
    });
  });

  it("shows the no-CI-checks warning line only when auto-merge is armed AND checks.state is none (docs/175)", () => {

    setCard("s1", {
      ...openPrCard,
      checks: { state: "none", total: 0, passed: 0, failed: 0, pending: 0 },
      autoMerge: { enabled: true, mergeMethod: "squash" },
    });
    render(<PrLifecycleCard sessionId="s1" canAutoMerge />);
    expect(screen.getByText(/no CI checks/i)).toBeInTheDocument();
  });

  it("does not show the no-CI-checks line when auto-merge is armed but CI checks exist (docs/175)", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 2, passed: 2, failed: 0, pending: 0 },
      autoMerge: { enabled: true, mergeMethod: "squash" },
    });
    render(<PrLifecycleCard sessionId="s1" canAutoMerge />);
    expect(screen.queryByText(/no CI checks/i)).toBeNull();
  });

  it("does not show the no-CI-checks line when checks are none but auto-merge is off (docs/175)", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "none", total: 0, passed: 0, failed: 0, pending: 0 },
      autoMerge: { enabled: false, mergeMethod: "squash" },
    });
    render(<PrLifecycleCard sessionId="s1" canAutoMerge />);
    expect(screen.queryByText(/no CI checks/i)).toBeNull();
  });

  it("renders the Auto-merge toggle in the top-bar overflow when the session has a remote (regardless of PR/CI state)", async () => {

    const user = userEvent.setup();

    useSessionStore.setState({ sessions: [makeSession({ id: "no-card" })] });
    render(<PrLifecycleCard sessionId="no-card" canAutoMerge />);
    await user.click(screen.getByLabelText("Pull request actions"));
    expect(await screen.findByText("Auto-merge")).toBeInTheDocument();
    expect(screen.queryByText("Auto-fix")).toBeNull();
  });

  it("renders neither Auto-fix nor Auto-merge in the top-bar overflow when the session has no remote", async () => {
    const user = userEvent.setup();
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    await user.click(screen.getByLabelText("Pull request actions"));
    expect(screen.queryByText("Auto-fix")).toBeNull();
    expect(screen.queryByText("Auto-merge")).toBeNull();
  });

  it("renders merge button when CI passed", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.getByText("Squash and merge")).toBeInTheDocument();
  });

  it("puts the merge controls on a row of their own, apart from the diff/CI chips", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    const mergeRow = screen.getByText("Squash and merge").closest("div.basis-full");
    expect(mergeRow).not.toBeNull();

    expect(mergeRow).not.toContainElement(screen.getByText("+100"));
  });

  it("does not render merge button when CI is pending", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "pending", total: 3, passed: 1, failed: 0, pending: 2 },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.queryByText("Squash and merge")).toBeNull();
  });

  it("does not render merge button when checks status is undefined (poller hasn't run yet)", () => {

    setCard("s1", {
      ...openPrCard,

    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.queryByText("Squash and merge")).toBeNull();
  });

  it("does not render merge button when CI has failed", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "failure", total: 3, passed: 1, failed: 2, pending: 0 },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.queryByText("Squash and merge")).toBeNull();
  });

  it("disables merge button when the agent is mid-turn", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
    });
    useSessionStore.setState({ activeRunnerSessions: new Set(["s1"]) });

    render(<PrLifecycleCard sessionId="s1" />);

    const button = screen.getByText("Squash and merge");
    expect(button).toBeDisabled();

    expect(button.getAttribute("title")).toContain("Agent is still working");
  });

  it("re-enables merge button when the agent finishes mid-render", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
    });
    useSessionStore.setState({ activeRunnerSessions: new Set(["s1"]) });
    const { rerender } = render(<PrLifecycleCard sessionId="s1" />);
    expect(screen.getByText("Squash and merge")).toBeDisabled();

    useSessionStore.setState({ activeRunnerSessions: new Set<string>() });
    rerender(<PrLifecycleCard sessionId="s1" />);
    expect(screen.getByText("Squash and merge")).not.toBeDisabled();
  });

  it("renders merge button with selected method label", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
      autoMerge: { enabled: false, mergeMethod: "rebase" },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.getByText("Rebase and merge")).toBeInTheDocument();
  });

  it("renders the auto-merge toggle exactly once (inline) for an open PR, not duplicated in the overflow", async () => {
    const user = userEvent.setup();
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
    });

    render(<PrLifecycleCard sessionId="s1" canAutoMerge />);

    expect(screen.getAllByText("Auto-merge")).toHaveLength(1);

    await user.click(screen.getByLabelText("Pull request actions"));
    expect(await screen.findAllByText("Auto-merge")).toHaveLength(1);
  });

  it("renders the inline auto-merge toggle beside the CI indicator on all breakpoints", async () => {
    const user = userEvent.setup();
    const toggleAutoMerge = vi.fn();
    usePrStore.setState({ toggleAutoMerge });
    setCard("s1", {
      ...openPrCard,
      checks: { state: "pending", total: 3, passed: 1, failed: 0, pending: 2 },
      autoMerge: { enabled: false, mergeMethod: "squash" },
    });

    render(<PrLifecycleCard sessionId="s1" canAutoMerge />);

    const inlineToggle = screen.getByRole("button", { name: /Auto-merge/ });
    expect(inlineToggle.closest(".md\\:hidden")).toBeNull();

    const group = inlineToggle.closest("span.flex.items-center")?.parentElement;
    expect(group).toContainElement(inlineToggle);
    expect(group?.previousElementSibling).toHaveTextContent("CI 1/3");
    expect(inlineToggle).toHaveTextContent("Auto-merge");

    await user.click(inlineToggle);
    expect(toggleAutoMerge).toHaveBeenCalledWith("s1", true);
  });

  it("moves the status/action cluster to a full-width row below the header on mobile", () => {

    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("767"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
      autoMerge: { enabled: false, mergeMethod: "squash" },
    });

    const { container } = render(<PrLifecycleCard sessionId="s1" canAutoMerge />);

    const toggle = screen.getByRole("button", { name: /Auto-merge/ });
    const mergeButton = screen.getByText("Squash and merge");

    const header = container.firstElementChild;
    expect(header).not.toContainElement(toggle);
    expect(header).not.toContainElement(mergeButton);
    const actionsRow = header?.nextElementSibling;
    expect(actionsRow).toContainElement(toggle);
    expect(actionsRow).toContainElement(mergeButton);

    const group = toggle.closest("span.flex.items-center")?.parentElement;
    expect(group).toContainElement(mergeButton);
  });

  it("starts the merge row's auto-merge toggle on the PR title's text edge, not its button padding", () => {

    // edge. Asserted on the class because the offset is pure CSS: jsdom does no

    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
      autoMerge: { enabled: false, mergeMethod: "squash" },
    });

    render(<PrLifecycleCard sessionId="s1" canAutoMerge />);

    const toggle = screen.getByRole("button", { name: /Auto-merge/ });
    expect(toggle.className).toContain("pl-0");

    expect(toggle.className).toContain("px-2");
  });

  it("indents the mobile actions row to the PR title's offset, tracking the header's sm padding", () => {

    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("767"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
      autoMerge: { enabled: false, mergeMethod: "squash" },
    });

    const { container } = render(<PrLifecycleCard sessionId="s1" canAutoMerge />);

    const actionsRow = container.firstElementChild?.nextElementSibling;
    expect(actionsRow).toContainElement(screen.getByRole("button", { name: /Auto-merge/ }));
    expect(actionsRow?.className).toContain("pl-11");
    expect(actionsRow?.className).toContain("sm:pl-12");
  });

  it("uses the shared neutral auto-merge icon color in the top-bar overflow", async () => {
    const user = userEvent.setup();

    useSessionStore.setState({ sessions: [makeSession({ id: "no-card" })] });
    render(<PrLifecycleCard sessionId="no-card" canAutoMerge />);

    await user.click(screen.getByLabelText("Pull request actions"));
    const label = await screen.findByText("Auto-merge");
    const icon = label.closest("span")?.querySelector("svg");
    expect(icon).toHaveClass(AUTO_MERGE_ICON_CLASS);
  });

  it("resets the 'Merging...' state when the sessionId prop changes", async () => {

    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
    });
    setCard("s2", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
    });

    // Mock fetch with a never-resolving promise so the merge stays "in flight".
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as unknown as typeof fetch;

    try {
      const { rerender } = render(<PrLifecycleCard sessionId="s1" />);

      await act(async () => {
        fireEvent.click(screen.getByText("Squash and merge"));
      });
      expect(screen.getByText("Merging...")).toBeInTheDocument();

      // Switch sessions — the merging state for s1 must not bleed into s2.
      rerender(<PrLifecycleCard sessionId="s2" />);

      expect(screen.queryByText("Merging...")).toBeNull();
      expect(screen.getByText("Squash and merge")).toBeInTheDocument();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("resets the 'Merging...' state on a session switch on mobile too", async () => {

    mockMatchMedia(true);
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
    });
    setCard("s2", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as unknown as typeof fetch;

    try {
      const { rerender, container } = render(<PrLifecycleCard sessionId="s1" />);

      const button = screen.getByText("Squash and merge");
      expect(container.firstElementChild).not.toContainElement(button);

      await act(async () => {
        fireEvent.click(button);
      });
      expect(screen.getByText("Merging...")).toBeInTheDocument();

      rerender(<PrLifecycleCard sessionId="s2" />);

      expect(screen.queryByText("Merging...")).toBeNull();
      expect(screen.getByText("Squash and merge")).toBeInTheDocument();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("renders exactly one header row after repeated session switches on mobile", () => {

    // The same session key on the header and the actions row left stale headers after a switch.
    mockMatchMedia(true);
    const withTitle = (title: string): PrCardState => ({
      ...openPrCard,
      pr: {
        number: 42,
        url: "https://github.com/o/r/pull/42",
        baseBranch: "main",
        headBranch: "feature-branch",
        insertions: 100,
        deletions: 20,
        title,
      },
    });
    setCard("s1", withTitle("PR one"));
    setCard("s2", withTitle("PR two"));
    setCard("s3", withTitle("PR three"));

    const onOpenDetails = vi.fn();
    const { rerender, container } = render(
      <PrLifecycleCard sessionId="s1" onOpenDetails={onOpenDetails} />,
    );
    rerender(<PrLifecycleCard sessionId="s2" onOpenDetails={onOpenDetails} />);
    rerender(<PrLifecycleCard sessionId="s3" onOpenDetails={onOpenDetails} />);

    expect(screen.getByText("PR three")).toBeInTheDocument();
    expect(screen.queryByText("PR one")).toBeNull();
    expect(screen.queryByText("PR two")).toBeNull();

    expect(container.querySelectorAll('[aria-label="Open PR details"]')).toHaveLength(1);
  });

  it("hides merge button when auto-merge is enabled", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
      autoMerge: { enabled: true, mergeMethod: "squash" },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.queryByText("Squash and merge")).toBeNull();
  });

  it("keeps the inline auto-merge toggle on an open card while auto-merge is armed", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "pending", total: 3, passed: 1, failed: 0, pending: 2 },
      autoMerge: { enabled: true, mergeMethod: "squash" },
    });

    render(<PrLifecycleCard sessionId="s1" canAutoMerge />);

    expect(screen.getByRole("button", { name: /Auto-merge/ })).toBeInTheDocument();
  });

  it("renders auto-merge error with settings link", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
      autoMerge: {
        enabled: false,
        mergeMethod: "squash",
        error: {
          code: "auto_merge_not_enabled",
          message: "Auto-merge is not enabled for this repository.",
          settingsUrl: "https://github.com/owner/repo/settings",
        },
      },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.getByText(/Auto-merge is not enabled/)).toBeInTheDocument();
    expect(screen.getByText("Enable in repository settings")).toBeInTheDocument();
  });

  it("renders auto-merge error for missing branch protection", () => {
    setCard("s1", {
      ...openPrCard,
      checks: { state: "success", total: 3, passed: 3, failed: 0, pending: 0 },
      autoMerge: {
        enabled: false,
        mergeMethod: "squash",
        error: {
          code: "no_branch_protection",
          message: "Auto-merge requires branch protection rules.",
          settingsUrl: "https://github.com/owner/repo/settings/branches",
        },
      },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.getByText(/Auto-merge requires branch protection/)).toBeInTheDocument();
    expect(screen.getByText("Configure branch protection")).toBeInTheDocument();
  });

  it("renders merged phase", () => {
    setCard("s1", {
      cardId: "c1",
      phase: "merged",
      pr: {
        number: 42,
        title: "Add feature",
        url: "https://github.com/o/r/pull/42",
        baseBranch: "main",
        headBranch: "feature-branch",
        insertions: 100,
        deletions: 20,
      },
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.getByText(/Merged: Add feature/)).toBeInTheDocument();
    expect(screen.getByTitle("PR #42 merged")).toBeInTheDocument();
  });

  it("renders error phase with message and retry button", () => {
    setCard("s1", {
      cardId: "c1",
      phase: "error",
      errorMessage: "Branch has no commits",
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.getByText(/Failed to create PR/)).toBeInTheDocument();
    expect(screen.getByText(/Branch has no commits/)).toBeInTheDocument();
    expect(screen.getByText("Retry")).toBeInTheDocument();
    expect(screen.queryByText("Sign in to GitHub")).toBeNull();
  });

  it("surfaces a Sign in to GitHub action when the error is auth-classified", () => {
    setCard("s1", {
      cardId: "c1",
      phase: "error",
      errorMessage: "Not authenticated with GitHub",
      errorKind: "auth",
    });

    render(<PrLifecycleCard sessionId="s1" />);

    expect(screen.getByText(/Not authenticated with GitHub/)).toBeInTheDocument();
    expect(screen.getByText(/reconnect to keep pushing/)).toBeInTheDocument();
    expect(screen.getByText("Sign in to GitHub")).toBeInTheDocument();
  });

  describe("review approval gating", () => {
    const greenCard = {
      ...openPrCard,
      checks: { state: "success" as const, total: 1, passed: 1, failed: 0, pending: 0 },
    };

    it.each(["review_required", "changes_requested"] as const)(
      "hides the merge button when reviewDecision is %s",
      (reviewDecision) => {
        setCard("s1", greenCard);
        setMergeable("s1", "mergeable", reviewDecision);

        render(<PrLifecycleCard sessionId="s1" />);

        expect(screen.queryByText("Squash and merge")).toBeNull();
      },
    );

    it.each(["approved", "none"] as const)(
      "shows the merge button when reviewDecision is %s",
      (reviewDecision) => {
        setCard("s1", greenCard);
        setMergeable("s1", "mergeable", reviewDecision);

        render(<PrLifecycleCard sessionId="s1" />);

        expect(screen.getByText("Squash and merge")).toBeInTheDocument();
      },
    );

    it("renders the review indicator label for each non-none state", () => {
      setCard("s1", greenCard);

      setMergeable("s1", "mergeable", "approved");
      const approved = render(<PrLifecycleCard sessionId="s1" />);
      expect(screen.getByText("Approved")).toBeInTheDocument();
      approved.unmount();

      setMergeable("s1", "mergeable", "changes_requested");
      const changes = render(<PrLifecycleCard sessionId="s1" />);
      expect(screen.getByText("Changes requested")).toBeInTheDocument();
      changes.unmount();

      setMergeable("s1", "mergeable", "review_required");
      render(<PrLifecycleCard sessionId="s1" />);
      expect(screen.getByText("Review required")).toBeInTheDocument();
    });

    it("renders no review indicator when reviewDecision is none", () => {
      setCard("s1", greenCard);
      setMergeable("s1", "mergeable", "none");

      render(<PrLifecycleCard sessionId="s1" />);

      expect(screen.queryByText("Approved")).toBeNull();
      expect(screen.queryByText("Changes requested")).toBeNull();
      expect(screen.queryByText("Review required")).toBeNull();
    });
  });

  describe("merge-conflict UI", () => {
    it("hides the merge button when GitHub reports the PR as conflicting", () => {
      setCard("s1", {
        ...openPrCard,
        checks: { state: "success", total: 1, passed: 1, failed: 0, pending: 0 },
      });
      setMergeable("s1", "conflicting");

      render(<PrLifecycleCard sessionId="s1" />);

      expect(screen.queryByText("Squash and merge")).toBeNull();
    });

    it("keeps the merge button visible when mergeability is unknown (avoid post-push flicker)", () => {

      setCard("s1", {
        ...openPrCard,
        checks: { state: "success", total: 1, passed: 1, failed: 0, pending: 0 },
      });
      setMergeable("s1", "unknown");

      render(<PrLifecycleCard sessionId="s1" />);

      expect(screen.getByText("Squash and merge")).toBeInTheDocument();
    });

    it("renders the conflict indicator and Resolve conflicts button when conflicting", () => {
      setCard("s1", {
        ...openPrCard,
        checks: { state: "success", total: 1, passed: 1, failed: 0, pending: 0 },
      });
      setMergeable("s1", "conflicting");

      render(<PrLifecycleCard sessionId="s1" />);

      expect(screen.getByText("Merge conflicts")).toBeInTheDocument();
      expect(screen.getByText("Resolve conflicts")).toBeInTheDocument();
    });

    it("hides the conflict UI when a rebase is already in progress", () => {

      setCard("s1", {
        ...openPrCard,
        checks: { state: "success", total: 1, passed: 1, failed: 0, pending: 0 },
      });
      setMergeable("s1", "conflicting");
      useGitStore.setState({ rebaseStatus: "in_progress" });

      render(<PrLifecycleCard sessionId="s1" />);

      expect(screen.queryByText("Merge conflicts")).toBeNull();
      expect(screen.queryByText("Resolve conflicts")).toBeNull();
    });

    it("disables the Resolve conflicts button while the agent is in a turn", () => {
      setCard("s1", {
        ...openPrCard,
        checks: { state: "success", total: 1, passed: 1, failed: 0, pending: 0 },
      });
      setMergeable("s1", "conflicting");
      useSessionStore.setState({ activeRunnerSessions: new Set(["s1"]) });

      render(<PrLifecycleCard sessionId="s1" />);

      const button = screen.getByText("Resolve conflicts").closest("button");
      expect(button).toBeDisabled();
    });

    it("calls startRebase with the PR's base branch on click — no confirmation, no chat prefill", async () => {

      setCard("s1", {
        ...openPrCard,
        pr: {
          number: 42,
          title: "Add feature",
          url: "https://github.com/o/r/pull/42",
          baseBranch: "develop",
          headBranch: "feature-branch",
          insertions: 100,
          deletions: 20,
        },
        checks: { state: "success", total: 1, passed: 1, failed: 0, pending: 0 },
      });
      setMergeable("s1", "conflicting");

      const startRebase = vi.fn().mockResolvedValue(undefined);
      useGitStore.setState({ startRebase });

      render(<PrLifecycleCard sessionId="s1" />);

      await act(async () => {
        fireEvent.click(screen.getByText("Resolve conflicts"));
      });

      expect(startRebase).toHaveBeenCalledTimes(1);
      expect(startRebase).toHaveBeenCalledWith("s1", "develop");
    });

    it("does not call startRebase if the agent is running when clicked", async () => {

      setCard("s1", {
        ...openPrCard,
        checks: { state: "success", total: 1, passed: 1, failed: 0, pending: 0 },
      });
      setMergeable("s1", "conflicting");
      useSessionStore.setState({ activeRunnerSessions: new Set(["s1"]) });

      const startRebase = vi.fn().mockResolvedValue(undefined);
      useGitStore.setState({ startRebase });

      render(<PrLifecycleCard sessionId="s1" />);

      await act(async () => {
        fireEvent.click(screen.getByText("Resolve conflicts"));
      });

      expect(startRebase).not.toHaveBeenCalled();
    });
  });
});

describe("PrStateBadge", () => {
  it("renders branch badge when no status or card exists", () => {
    render(<PrStateBadge sessionId="empty" />);
    expect(screen.getByTitle("Branch")).toBeInTheDocument();
  });

  it("renders merged badge from poller status", () => {
    setStatus("s1", "merged");

    render(<PrStateBadge sessionId="s1" />);

    expect(screen.getByTitle("PR merged")).toBeInTheDocument();
  });

  it("renders open badge for open PR", () => {
    setStatus("s1", "open", "success");

    render(<PrStateBadge sessionId="s1" />);

    expect(screen.getByTitle("PR open")).toBeInTheDocument();
  });

  it("renders open badge regardless of CI state", () => {
    setStatus("s1", "open", "failure");

    render(<PrStateBadge sessionId="s1" />);

    expect(screen.getByTitle("PR open")).toBeInTheDocument();
  });

  it("falls back to the gray branch badge once a re-armed card retires the merged status", () => {
    setStatus("s1", "merged");
    usePrStore.getState().updateCard("s1", {
      cardId: "pr-card-s1",
      phase: "merged",
      pr: {
        number: 1,
        title: "Test PR",
        url: "https://github.com/o/r/pull/1",
        baseBranch: "main",
        headBranch: "feature",
        insertions: 10,
        deletions: 5,
      },
    });

    usePrStore.getState().updateCard("s1", {
      cardId: "pr-card-s1",
      phase: "ready",
      headBranch: "feature",
      totalInsertions: 3,
      totalDeletions: 1,
      previousMergedPr: {
        number: 1,
        url: "https://github.com/o/r/pull/1",
        title: "Old PR",
        baseBranch: "main",
      },
    });

    render(<PrStateBadge sessionId="s1" />);

    expect(screen.getByTitle("Branch")).toBeInTheDocument();
    expect(screen.queryByTitle("PR merged")).not.toBeInTheDocument();
  });

  it("renders a distinct red closed badge for a closed PR (not the gray branch badge)", () => {
    usePrStore.setState({
      statusBySession: {
        s1: {
          sessionId: "s1",
          prNumber: 1,
          prUrl: "https://github.com/o/r/pull/1",
          prTitle: "Test PR",
          prBody: "",
          prState: "closed",
          baseBranch: "main",
          headBranch: "feature",
          insertions: 10,
          deletions: 5,
          checks: { state: "none", total: 0, passed: 0, failed: 0, pending: 0 },
          mergeable: "unknown",
          reviewDecision: "none",
          autoMergeEnabled: false,
        },
      },
    });

    render(<PrStateBadge sessionId="s1" />);

    const badge = screen.getByTitle("PR closed");
    expect(badge).toBeInTheDocument();

    expect(badge.className).toContain("text-(--color-error)");
    expect(badge.className).not.toContain("text-(--color-text-tertiary)");
  });
});

describe("PrLifecycleCard — open PR details", () => {
  it("calls onOpenDetails when the card body is clicked (open PR)", () => {
    setCard("s1", openPrCard);
    const onOpenDetails = vi.fn();
    const { container } = render(
      <PrLifecycleCard sessionId="s1" onOpenDetails={onOpenDetails} />,
    );
    const card = container.firstChild as HTMLElement;
    expect(card).not.toHaveAttribute("title", "Open PR details");
    fireEvent.click(card);
    expect(onOpenDetails).toHaveBeenCalledTimes(1);
  });

  it("does NOT call onOpenDetails when an interactive control is clicked", async () => {
    const user = userEvent.setup();
    setCard("s1", {
      ...openPrCard,
      checks: { state: "failure", total: 3, passed: 2, failed: 1, pending: 0 },
      autoFix: { status: "idle", attemptCount: 0, maxAttempts: 3 },
    });
    const onOpenDetails = vi.fn();
    render(<PrLifecycleCard sessionId="s1" canAutoMerge onOpenDetails={onOpenDetails} />);

    // Opening the overflow menu (a button) must not switch the tab.
    await user.click(screen.getByLabelText("Pull request actions"));
    expect(onOpenDetails).not.toHaveBeenCalled();

    const mergeButtons = await screen.findAllByTitle("Enable auto-merge");
    fireEvent.click(mergeButtons[mergeButtons.length - 1]);
    expect(onOpenDetails).not.toHaveBeenCalled();
  });

  it("is not clickable in the ready phase (no PR yet)", () => {
    setCard("s1", { cardId: "c1", phase: "ready", totalInsertions: 5, totalDeletions: 1 });
    const onOpenDetails = vi.fn();
    const { container } = render(
      <PrLifecycleCard sessionId="s1" onOpenDetails={onOpenDetails} />,
    );
    fireEvent.click(container.firstChild as HTMLElement);
    expect(onOpenDetails).not.toHaveBeenCalled();
  });
});

describe("PrLifecycleCard — changed-docs strip", () => {
  beforeEach(() => {
    localStorage.clear();

    mockMatchMedia(false);
  });

  const docFiles: NotableFileChange[] = [
    { path: "docs/205-pr-changed-docs/plan.md", label: "205/plan.md", kind: "doc", status: "A" },
    { path: "shipit.yaml", label: "shipit.yaml", kind: "config", status: "M" },
  ];

  const seedDocs = (sessionId: string) => {
    setCard(sessionId, openPrCard);
    setNotableFiles(sessionId, docFiles);
  };

  it("hides the toggle when the PR changed no notable file", () => {
    setCard("s1", openPrCard);
    render(<PrLifecycleCard sessionId="s1" />);
    expect(screen.queryByLabelText("Related issues and changed docs in this PR")).not.toBeInTheDocument();
  });

  it("does not render a floating strip when notable files exist but no card does", () => {

    setNotableFiles("s1", docFiles);
    render(<PrLifecycleCard sessionId="s1" />);
    expect(screen.queryByLabelText("Related issues and changed docs in this PR")).not.toBeInTheDocument();
  });

  it("shows the toggle when notable files are present, expanded by default on desktop", () => {
    seedDocs("s1");
    render(<PrLifecycleCard sessionId="s1" />);
    const toggle = screen.getByLabelText("Related issues and changed docs in this PR");
    expect(toggle).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    expect(screen.getByText("205/plan.md")).toBeInTheDocument();
  });

  it("defaults to collapsed on mobile, where header height is precious", () => {
    mockMatchMedia(true);
    seedDocs("s1");
    render(<PrLifecycleCard sessionId="s1" />);
    const toggle = screen.getByLabelText("Related issues and changed docs in this PR");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("205/plan.md")).not.toBeInTheDocument();
  });

  it("lets a stored collapse preference win over the desktop default", () => {
    saveChangedDocsExpanded("s1", false);
    seedDocs("s1");
    render(<PrLifecycleCard sessionId="s1" />);
    expect(
      screen.getByLabelText("Related issues and changed docs in this PR"),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("toggles the strip and persists the state per session", () => {

    saveChangedDocsExpanded("s1", false);
    seedDocs("s1");
    const { unmount } = render(<PrLifecycleCard sessionId="s1" />);
    fireEvent.click(screen.getByLabelText("Related issues and changed docs in this PR"));
    expect(screen.getByText("205/plan.md")).toBeInTheDocument();
    expect(screen.getByLabelText("Related issues and changed docs in this PR")).toHaveAttribute("aria-expanded", "true");

    unmount();
    seedDocs("s1");
    render(<PrLifecycleCard sessionId="s1" />);
    expect(screen.getByLabelText("Related issues and changed docs in this PR")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("205/plan.md")).toBeInTheDocument();
  });

  it("keeps collapse state independent across sessions", () => {
    saveChangedDocsExpanded("s1", true);
    saveChangedDocsExpanded("s2", false);
    seedDocs("s1");
    seedDocs("s2");

    const { rerender } = render(<PrLifecycleCard sessionId="s1" />);
    expect(screen.getByLabelText("Related issues and changed docs in this PR")).toHaveAttribute("aria-expanded", "true");

    rerender(<PrLifecycleCard sessionId="s2" />);
    expect(screen.getByLabelText("Related issues and changed docs in this PR")).toHaveAttribute("aria-expanded", "false");
  });
});

describe("PrLifecycleCard — related-issue chips", () => {
  beforeEach(() => {
    localStorage.clear();
    saveChangedDocsExpanded("s1", true);                                    
    useSessionStore.setState({ messages: [] });
    useIssuesStore.setState({ openIssue: vi.fn() });
  });

  it("surfaces a Closes pointer from the PR body as an intent-led chip", () => {
    setCard("s1", { ...openPrCard, pr: { ...openPrCard.pr!, body: "## Summary\n\nCloses SHI-90" } });
    render(<PrLifecycleCard sessionId="s1" />);
    expect(screen.getByText("Closes")).toBeInTheDocument();
    expect(screen.getByText("SHI-90")).toBeInTheDocument();
  });

  it("shows the panel toggle for an issues-only PR (no notable files)", () => {
    setCard("s1", { ...openPrCard, pr: { ...openPrCard.pr!, body: "Closes SHI-7" } });
    render(<PrLifecycleCard sessionId="s1" />);
    expect(screen.getByLabelText("Related issues and changed docs in this PR")).toBeInTheDocument();
    expect(screen.getByText("SHI-7")).toBeInTheDocument();
  });

  it("recovers the session-origin issue from the first user message", () => {
    setCard("s1", openPrCard);                          
    useSessionStore.setState({
      messages: [{ role: "user", text: "You are working on issue SHI-201: ship it" }],
    });
    render(<PrLifecycleCard sessionId="s1" />);
    expect(screen.getByText("From session")).toBeInTheDocument();
    expect(screen.getByText("SHI-201")).toBeInTheDocument();
  });

  it("opens the inline issue detail when a chip is clicked", () => {
    const openIssue = vi.fn();
    useIssuesStore.setState({
      openIssue,
      trackers: [
        {
          id: "linear:SHI",
          kind: "linear",
          label: "roadmap",
          name: "roadmap",
          configured: true,
          binding: { key: "SHI", name: "SHI" },
        },
      ],
    });
    setCard("s1", { ...openPrCard, pr: { ...openPrCard.pr!, body: "Closes SHI-90" } });
    render(<PrLifecycleCard sessionId="s1" />);
    fireEvent.click(screen.getByText("roadmap#SHI-90"));
    expect(openIssue).toHaveBeenCalledWith(
      expect.objectContaining({ tracker: "linear:SHI", identifier: "roadmap#SHI-90", id: "SHI-90" }),
    );
  });

  it("renders a chip for an undeclared reference without making it clickable", () => {
    const openIssue = vi.fn();
    useIssuesStore.setState({ openIssue, trackers: [] });
    setCard("s1", { ...openPrCard, pr: { ...openPrCard.pr!, body: "Closes SHI-90" } });
    render(<PrLifecycleCard sessionId="s1" />);
    const chip = screen.getByText("SHI-90");
    expect(chip.closest("button")).toBeNull();
    expect(openIssue).not.toHaveBeenCalled();
  });
});
