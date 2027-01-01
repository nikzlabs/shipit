import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AutoMergeToggle, ClosePrDropdownItem, MergeButton, MergeCheckStatus, useClosePr } from "./PrStatusControls.js";
import { OverflowMenu } from "./ui/overflow-menu.js";
import { usePrStore } from "../stores/pr-store.js";
import type { PrCardState } from "../stores/pr-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";

const openCard: PrCardState = {
  cardId: "c1",
  phase: "open",
  pr: {
    number: 42,
    title: "Add feature",
    url: "https://github.com/o/r/pull/42",
    baseBranch: "main",
    headBranch: "feature",
    insertions: 10,
    deletions: 5,
  },
};

function OverflowCloseHarness({ sessionId }: { sessionId: string }) {
  const state = useClosePr(sessionId);
  return (
    <OverflowMenu
      label="More pull request actions"
      onOpenChange={(open) => { if (!open) state.reset(); }}
    >
      <ClosePrDropdownItem state={state} />
    </OverflowMenu>
  );
}

beforeEach(() => {
  usePrStore.setState({ statusBySession: {}, cardBySession: { s1: openCard }, autoMergeBySession: {} });
  useSessionStore.setState({ activeRunnerSessions: new Set<string>() });
  useUiStore.setState({ toast: null });
});

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

const surfaces = [
  {
    name: "MergeButton dropdown",
    render: () => render(<MergeButton sessionId="s1" />),
    open: (user: ReturnType<typeof userEvent.setup>) =>
      user.click(screen.getByLabelText("Select merge method")),

    close: (user: ReturnType<typeof userEvent.setup>) =>
      user.click(screen.getByLabelText("Select merge method")),
  },
  {
    name: "overflow menu",
    render: () => render(<OverflowCloseHarness sessionId="s1" />),
    open: (user: ReturnType<typeof userEvent.setup>) =>
      user.click(screen.getByLabelText("More pull request actions")),

    close: (user: ReturnType<typeof userEvent.setup>) => user.keyboard("{Escape}"),
  },
] as const;

describe.each(surfaces)("close pull request via $name", ({ render: renderSurface, open, close }) => {
  it("requires a second click to confirm before closing", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ number: 42, url: "u" }),
    });
    globalThis.fetch = fetchMock as typeof fetch;

    renderSurface();

    await open(user);
    await user.click(screen.getByText("Close pull request"));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText("Click again to confirm")).toBeInTheDocument();

    await user.click(screen.getByText("Click again to confirm"));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/sessions/s1/pr/42/close",
      expect.objectContaining({ method: "POST" }),
    );
    expect(usePrStore.getState().cardBySession.s1?.phase).toBe("closed");
  });

  it("re-arms (does not stay confirmed) after the menu is reopened", async () => {
    const user = userEvent.setup();
    renderSurface();

    await open(user);
    await user.click(screen.getByText("Close pull request"));
    expect(screen.getByText("Click again to confirm")).toBeInTheDocument();

    await close(user);
    await open(user);
    expect(screen.getByText("Close pull request")).toBeInTheDocument();
    expect(screen.queryByText("Click again to confirm")).not.toBeInTheDocument();
  });

  it("surfaces a toast and keeps the PR open when the close request fails", async () => {
    const user = userEvent.setup();
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: "GitHub said no" }),
    }) as typeof fetch;

    renderSurface();

    await open(user);
    await user.click(screen.getByText("Close pull request"));
    await user.click(screen.getByText("Click again to confirm"));

    expect(useUiStore.getState().toast?.message).toContain("GitHub said no");
    expect(usePrStore.getState().cardBySession.s1?.phase).toBe("open");
  });
});

describe("MergeCheckStatus (docs/362-merge-check-command)", () => {
  it("names the command while it runs, with no way to merge past it", () => {
    render(<MergeCheckStatus sessionId="s1" canMerge autoMerge={{ enabled: true, mergeMethod: "squash", mergeCheck: { state: "running", command: "npm run check" } }} />);
    expect(screen.getByText("npm run check")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows the output of a failure, and merges anyway on a press", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true, message: "merged" }), { status: 200 }),
    );
    render(<MergeCheckStatus sessionId="s1" canMerge autoMerge={{ enabled: false, mergeMethod: "rebase", mergeCheck: { state: "failed", id: "f1", summary: "It failed.", output: "2 tests failed" } }} />);
    expect(screen.getByText("2 tests failed")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Merge anyway" }));
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ method: "rebase", despiteFailedCheck: "f1" });
    expect(usePrStore.getState().cardBySession.s1.phase).toBe("merged");
  });
});

/**
 * docs/266 — two states share the `managed` flag and they must not look alike.
 * `native-unavailable` is a repo misconfiguration the user is asked to fix;
 * `session-live` is ShipIt deliberately holding the merge until the session
 * stops working. Showing the first for the second sends the user to a settings
 * page to fix a repository that is configured correctly.
 */
it("offers no way past the check command while something else holds the merge", () => {
  render(<MergeCheckStatus sessionId="s1" canMerge={false} autoMerge={{ enabled: false, mergeMethod: "squash", mergeCheck: { state: "failed", id: "f1", summary: "It failed.", output: "" } }} />);
  expect(screen.queryByRole("button")).toBeNull();
});

describe("AutoMergeToggle — managed-merge explanation", () => {
  it("explains the live session, without the misconfiguration affordance", async () => {
    const user = userEvent.setup();
    render(
      <AutoMergeToggle
        sessionId="s1"
        autoMerge={{ enabled: true, mergeMethod: "squash", managed: true, managedReason: "session-live" }}
      />,
    );

    const info = screen.getByLabelText("Auto-merge is waiting for this session");
    expect(screen.queryByLabelText("Auto-merge requirements")).toBeNull();

    await user.hover(info);

    expect((await screen.findAllByText(/This session is still working/)).length).toBeGreaterThan(0);
    expect(screen.queryByText("Configure in GitHub settings")).toBeNull();
  });

  it("explains an unsynced branch as a wait, not a misconfiguration", async () => {
    const user = userEvent.setup();
    render(
      <AutoMergeToggle
        sessionId="s1"
        autoMerge={{ enabled: true, mergeMethod: "squash", managed: true, managedReason: "branch-unsynced" }}
      />,
    );

    const info = screen.getByLabelText("Auto-merge is waiting for this branch to reach GitHub");
    expect(screen.queryByLabelText("Auto-merge requirements")).toBeNull();

    await user.hover(info);
    expect((await screen.findAllByText(/commits GitHub has not got yet/)).length).toBeGreaterThan(0);

    expect(screen.queryByText("Configure in GitHub settings")).toBeNull();
  });

  it("still explains the GitHub-refused fallback and links to settings", async () => {
    const user = userEvent.setup();
    render(
      <AutoMergeToggle
        sessionId="s1"
        autoMerge={{
          enabled: true,
          mergeMethod: "squash",
          managed: true,
          managedReason: "native-unavailable",
          reason: "Allow auto-merge is turned off",
          settingsUrl: "https://github.com/o/r/settings",
        }}
      />,
    );

    const info = screen.getByLabelText("Auto-merge requirements");
    await user.hover(info);

    expect((await screen.findAllByText(/Allow auto-merge is turned off/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Configure in GitHub settings").length).toBeGreaterThan(0);
  });
});

/**
 * The merge button merges what is on GitHub. When the session holds commits
 * that never got there, every other gate on this button — CI green, mergeable,
 * approved — describes a commit the session has already moved past, and the
 * click ships the branch without that work.
 */
describe("MergeButton — unsynced local work", () => {
  const withSync = (branchSync: unknown) => {
    usePrStore.setState({
      statusBySession: { s1: { branchSync } as never },
      cardBySession: { s1: openCard },
    });
  };

  it("disables the merge, and says what is missing, while local commits are unpushed", () => {
    withSync({ state: "ahead", ahead: 2, behind: 0 });
    render(<MergeButton sessionId="s1" />);

    const merge = screen.getByText("Squash and merge");
    expect(merge).toBeDisabled();
    expect(merge.getAttribute("title")).toContain("2 local commits");
  });

  it("disables the merge when the branch has diverged from its remote", () => {
    withSync({ state: "diverged", ahead: 1, behind: 1 });
    render(<MergeButton sessionId="s1" />);

    const merge = screen.getByText("Squash and merge");
    expect(merge).toBeDisabled();
    expect(merge.getAttribute("title")).toContain("diverged");
  });

  it("keeps the dropdown reachable while the merge is held", async () => {

    const user = userEvent.setup();
    withSync({ state: "ahead", ahead: 1, behind: 0 });
    render(<MergeButton sessionId="s1" />);

    await user.click(screen.getByLabelText("Select merge method"));
    expect(screen.getByText("Close pull request")).toBeTruthy();
  });

  it.each([
    ["in sync", { state: "in-sync", ahead: 0, behind: 0 }],

    ["behind the remote", { state: "behind", ahead: 0, behind: 3 }],
    // "Cannot tell" is never a reason to block.
    ["unknown", undefined],
  ])("leaves the merge enabled when the branch is %s", (_case, branchSync) => {
    withSync(branchSync);
    render(<MergeButton sessionId="s1" />);

    expect(screen.getByText("Squash and merge")).not.toBeDisabled();
  });
});

describe("MergeButton — draft pull request", () => {
  beforeEach(() => {
    usePrStore.setState({ cardBySession: { s1: { ...openCard, pr: { ...openCard.pr!, isDraft: true } } } });
  });

  it("is disabled and says a draft can't be merged", () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    render(<MergeButton sessionId="s1" />);

    const merge = screen.getByText("Draft can't be merged");
    expect(merge).toBeDisabled();
    expect(merge.getAttribute("title")).toContain("ready for review");
    merge.click();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the dropdown reachable", async () => {
    const user = userEvent.setup();
    render(<MergeButton sessionId="s1" />);

    await user.click(screen.getByLabelText("Select merge method"));
    expect(screen.getByText("Close pull request")).toBeTruthy();
  });
});
