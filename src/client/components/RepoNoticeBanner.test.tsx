import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { RepoNoticeBanner } from "./RepoNoticeBanner.js";
import { useRepoStore } from "../stores/repo-store.js";
import { useUiStore } from "../stores/ui-store.js";
import type { RepoInfo, RepoNotice } from "../../server/shared/types.js";

const NOTICE: RepoNotice = {
  source: "lfs-cache",
  problem: "missing:lfs.example.com:LFS_CREDENTIAL",
  title: "ShipIt can't download some Git LFS files",
  detail: "The secret `LFS_CREDENTIAL` is not set.",
  fix: "Save it.",
  snippet: "lfs:\n  host: lfs.example.com\n",
  action: "project-secrets",
};

const repo = (name: string, over: Partial<RepoInfo> = {}): RepoInfo => ({
  url: `https://github.com/example/${name}.git`, addedAt: "", lastUsedAt: "", status: "ready", ...over,
});

beforeEach(() => useRepoStore.setState({ repos: [] }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useUiStore.setState({ projectSettingsRepoUrl: null, toast: null });
});

describe("RepoNoticeBanner", () => {
  it("shows nothing without a notice, or for a hidden repository", () => {
    useRepoStore.setState({ repos: [repo("game"), repo("old", { hidden: true, notices: [NOTICE] })] });
    const { container } = render(<RepoNoticeBanner />);
    expect(container.innerHTML).toBe("");
  });

  it("names the repository, and opens the fix and its settings", () => {
    useRepoStore.setState({ repos: [repo("game", { notices: [NOTICE] })] });
    render(<RepoNoticeBanner />);
    expect(screen.getByRole("status")).toHaveTextContent("game: ShipIt can't download some Git LFS files");

    fireEvent.click(screen.getByRole("button", { name: "How to fix" }));
    expect(screen.getByText("LFS_CREDENTIAL").tagName).toBe("CODE");
    expect(screen.getByText(/host: lfs\.example\.com/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open Project Settings → Secrets" }));
    expect(useUiStore.getState().projectSettingsRepoUrl).toBe("https://github.com/example/game.git");
  });

  it("keeps one row for several repositories, with every notice behind it", () => {
    useRepoStore.setState({ repos: [repo("game", { notices: [NOTICE] }), repo("site", { notices: [NOTICE] })] });
    render(<RepoNoticeBanner />);
    expect(screen.getByRole("status")).toHaveTextContent("2 repository problems need your attention");
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(screen.getByText("example/game")).toBeInTheDocument();
    expect(screen.getByText("example/site")).toBeInTheDocument();
  });

  it("dismisses the problem on the screen", async () => {
    useRepoStore.setState({ repos: [repo("game", { notices: [NOTICE] }), repo("site", { trusted: true })] });
    const fetchMock = vi.fn(async () => Response.json({ success: true }));
    vi.stubGlobal("fetch", fetchMock);
    render(<RepoNoticeBanner />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(useRepoStore.getState().repos[1].trusted).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith("/api/repos/notices/dismiss", expect.objectContaining({
      body: JSON.stringify({ url: "https://github.com/example/game.git", source: "lfs-cache", problem: NOTICE.problem }),
    }));
  });

  it("keeps the notice and says so when the dismissal fails", async () => {
    useRepoStore.setState({ repos: [repo("game", { notices: [NOTICE] })] });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 500 })));
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<RepoNoticeBanner />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    await waitFor(() => expect(useUiStore.getState().toast?.message).toBe("Failed to dismiss the notice"));
    expect(screen.getByRole("status")).toBeInTheDocument();
  });
});
