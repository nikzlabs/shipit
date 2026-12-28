import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReleaseLifecycleCard } from "./ReleaseLifecycleCard.js";
import { useFileStore } from "../stores/file-store.js";
import { useSessionStore } from "../stores/session-store.js";
import type { ReleaseStatusSummary } from "../../server/shared/types.js";

function card(over: Partial<ReleaseStatusSummary> = {}): ReleaseStatusSummary {
  return {
    sessionId: "s1",
    cardId: "release:s1:v0.3.0",
    phase: "proposed",
    version: "0.3.0",
    tag: "v0.3.0",
    prerelease: false,
    bumpType: "minor",
    ...over,
  };
}

function withStubbedEditor(act: () => void): ReturnType<typeof vi.fn> {
  const realOpenEditor = useFileStore.getState().openEditor;
  const realSessionId = useSessionStore.getState().sessionId;
  const openEditor = vi.fn();
  useFileStore.setState({ openEditor } as never);
  useSessionStore.setState({ sessionId: "active-session" } as never);
  try {
    act();
  } finally {
    useFileStore.setState({ openEditor: realOpenEditor });
    useSessionStore.setState({ sessionId: realSessionId } as never);
  }
  return openEditor;
}

afterEach(() => cleanup());

describe("ReleaseLifecycleCard — proposed", () => {
  it("renders Confirm & Cancel and the proposed label", () => {
    render(<ReleaseLifecycleCard card={card()} />);
    expect(screen.getByText("Release proposed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Confirm & publish/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Cancel$/ })).toBeInTheDocument();
  });

  it("confirms exactly once even on repeated clicks (double-send guard)", () => {
    const onConfirm = vi.fn();
    render(<ReleaseLifecycleCard card={card()} onConfirm={onConfirm} />);
    const btn = screen.getByRole("button", { name: /Confirm & publish/ });
    fireEvent.click(btn);
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    expect(onConfirm).toHaveBeenCalledWith("0.3.0", "tag-triggered");
  });

  it("passes the card's mechanism to onConfirm (release-branch, docs/214)", () => {
    const onConfirm = vi.fn();
    render(<ReleaseLifecycleCard card={card({ mechanism: "release-branch" })} onConfirm={onConfirm} />);
    fireEvent.click(screen.getByRole("button", { name: /Confirm & publish/ }));
    expect(onConfirm).toHaveBeenCalledWith("0.3.0", "release-branch");
  });

  // docs/309 req 11 — the card points at the notes. That it carries no copy of
  // them is enforced server-side (release-flow.test.ts); here the link works.
  it("opens the notes draft in the editor", () => {
    const openEditor = withStubbedEditor(() => {
      render(<ReleaseLifecycleCard card={card({ notesDraftPath: "RELEASE_NOTES.draft.md" })} />);
      fireEvent.click(screen.getByRole("button", { name: /RELEASE_NOTES\.draft\.md/ }));
    });
    expect(openEditor).toHaveBeenCalledWith("active-session", "RELEASE_NOTES.draft.md");
  });

  /*
    Forking at a chat gap copies the card into the child's history with the
    PARENT's sessionId, while the editor saves to the active session — so a
    card-sourced id would read one workspace and write another.
  */
  it("opens the ACTIVE session's draft, not the one the card was raised in", () => {
    const openEditor = withStubbedEditor(() => {
      render(
        <ReleaseLifecycleCard
          card={card({ sessionId: "parent-session", notesDraftPath: "RELEASE_NOTES.draft.md" })}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /RELEASE_NOTES\.draft\.md/ }));
    });
    expect(openEditor).toHaveBeenCalledWith("active-session", "RELEASE_NOTES.draft.md");
  });

  it("offers no notes link when the release publishes none (req 10a)", () => {
    render(<ReleaseLifecycleCard card={card()} />);
    expect(screen.queryByRole("button", { name: /draft/i })).not.toBeInTheDocument();
  });

  it("cancel fires once and passes the version", () => {
    const onCancel = vi.fn();
    render(<ReleaseLifecycleCard card={card()} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/ }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledWith("0.3.0");
  });
});

describe("ReleaseLifecycleCard — collapsed", () => {
  it("collapses (no Confirm button) once cancelled", () => {
    render(<ReleaseLifecycleCard card={card({ phase: "cancelled" })} />);
    expect(screen.getByText("Release cancelled")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Confirm & publish/ })).not.toBeInTheDocument();
  });

  it("collapses to a released row with the published-release link", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(
      <ReleaseLifecycleCard
        card={card({
          phase: "released",
          release: {
            name: "v0.3.0",
            body: "notes",
            htmlUrl: "https://github.com/o/r/releases/tag/v0.3.0",
            prerelease: false,
            publishedAt: null,
            tagName: "v0.3.0",
          },
        })}
      />,
    );
    expect(screen.getByText("Released")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Confirm & publish/ })).not.toBeInTheDocument();

    await userEvent.click(screen.getByLabelText("Release actions"));
    await userEvent.click(screen.getByText("View release on GitHub"));
    expect(open).toHaveBeenCalledExactlyOnceWith("https://github.com/o/r/releases/tag/v0.3.0", "_blank", "noopener,noreferrer");
    open.mockRestore();
  });

  it("shows the error message on a failed release", () => {
    render(<ReleaseLifecycleCard card={card({ phase: "failed", errorMessage: "Release gate failed (1 of 2 checks failed)." })} />);
    expect(screen.getByText("Release failed")).toBeInTheDocument();
    expect(screen.getByText(/Release gate failed/)).toBeInTheDocument();
  });
});
