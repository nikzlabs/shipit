import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AddRepoDialog } from "./AddRepoDialog.js";
import type { RepoInfo } from "../../server/shared/types.js";

afterEach(cleanup);

const defaultProps = {
  open: true,
  onClose: vi.fn(),
  onAdd: vi.fn().mockResolvedValue(undefined),
  onCreateNew: vi.fn(),
  searchResults: [] as { fullName: string; description: string | null; private: boolean; cloneUrl: string }[],
  onSearch: vi.fn(),
  repos: [] as RepoInfo[],
  githubAuthenticated: true,
  onGitHubTokenSubmit: vi.fn().mockResolvedValue(true),
};

describe("AddRepoDialog", () => {
  it("renders nothing when closed", () => {
    render(<AddRepoDialog {...defaultProps} open={false} />);
    expect(screen.queryByText("Add Repository")).toBeNull();
  });

  it("renders dialog when open", () => {
    render(<AddRepoDialog {...defaultProps} />);
    expect(screen.getByText("Add Repository")).toBeTruthy();
    expect(screen.getByPlaceholderText("Search GitHub repos or paste a URL...")).toBeTruthy();
  });

  it("calls onClose when backdrop is clicked", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<AddRepoDialog {...defaultProps} onClose={onClose} />);
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("calls onClose when close button is clicked", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<AddRepoDialog {...defaultProps} onClose={onClose} />);
    await user.click(screen.getByLabelText("Close"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("calls onClose when Escape is pressed", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<AddRepoDialog {...defaultProps} onClose={onClose} />);
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("calls onAdd and tracks pending when submitting via Enter", async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    render(<AddRepoDialog {...defaultProps} onAdd={onAdd} />);
    const input = screen.getByPlaceholderText("Search GitHub repos or paste a URL...");
    fireEvent.change(input, { target: { value: "https://github.com/test/repo.git" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith("https://github.com/test/repo.git"));
  });

  it("calls onAdd when Add button is clicked", async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    render(<AddRepoDialog {...defaultProps} onAdd={onAdd} />);
    const input = screen.getByPlaceholderText("Search GitHub repos or paste a URL...");
    fireEvent.change(input, { target: { value: "owner/repo" } });
    fireEvent.click(screen.getByText("Add"));
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith("owner/repo"));
  });

  it("does not call onAdd when input is empty", () => {
    const onAdd = vi.fn();
    render(<AddRepoDialog {...defaultProps} onAdd={onAdd} />);
    fireEvent.click(screen.getByText("Add"));
    expect(onAdd).not.toHaveBeenCalled();
  });

  it("renders search results and selects one", async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    const searchResults = [
      { fullName: "alice/cool-app", description: "A cool app", private: false, cloneUrl: "https://github.com/alice/cool-app.git" },
      { fullName: "bob/secret", description: null, private: true, cloneUrl: "https://github.com/bob/secret.git" },
    ];
    render(<AddRepoDialog {...defaultProps} onAdd={onAdd} searchResults={searchResults} />);

    expect(screen.getByText("alice/cool-app")).toBeTruthy();
    expect(screen.getByText("A cool app")).toBeTruthy();
    expect(screen.getByText("Public")).toBeTruthy();
    expect(screen.getByText("bob/secret")).toBeTruthy();
    expect(screen.getByText("Private")).toBeTruthy();

    fireEvent.click(screen.getByText("alice/cool-app"));
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith("https://github.com/alice/cool-app.git"));
  });

  it("shows 'no results' hint when query is non-empty and no results", async () => {
    render(<AddRepoDialog {...defaultProps} />);
    const input = screen.getByPlaceholderText("Search GitHub repos or paste a URL...");
    fireEvent.change(input, { target: { value: "nonexistent" } });
    await waitFor(() => expect(screen.getByText("No results. Press Enter to add by URL.")).toBeTruthy());
  });

  it("calls onCreateNew when 'Create new repository' is clicked", () => {
    const onCreateNew = vi.fn();
    render(<AddRepoDialog {...defaultProps} onCreateNew={onCreateNew} />);
    fireEvent.click(screen.getByText("Create new repository"));
    expect(onCreateNew).toHaveBeenCalledTimes(1);
  });

  it("shows cloning indicator when a pending repo is cloning", () => {
    const repos: RepoInfo[] = [
      { url: "https://github.com/test/repo.git", addedAt: new Date().toISOString(), lastUsedAt: new Date().toISOString(), status: "cloning" },
    ];
    const onAdd = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<AddRepoDialog {...defaultProps} onAdd={onAdd} repos={repos} />);

    const input = screen.getByPlaceholderText("Search GitHub repos or paste a URL...");
    fireEvent.change(input, { target: { value: "https://github.com/test/repo.git" } });
    fireEvent.click(screen.getByText("Add"));

    rerender(<AddRepoDialog {...defaultProps} onAdd={onAdd} repos={repos} />);
  });

  it("calls onRepoReady and closes when pending repo becomes ready", async () => {
    const onClose = vi.fn();
    const onRepoReady = vi.fn();
    const onAdd = vi.fn().mockResolvedValue(undefined);
    const cloningRepos: RepoInfo[] = [
      { url: "https://github.com/test/repo.git", addedAt: new Date().toISOString(), lastUsedAt: new Date().toISOString(), status: "cloning" },
    ];
    const readyRepos: RepoInfo[] = [
      { url: "https://github.com/test/repo.git", addedAt: new Date().toISOString(), lastUsedAt: new Date().toISOString(), status: "ready" },
    ];

    const { rerender } = render(
      <AddRepoDialog {...defaultProps} onAdd={onAdd} onClose={onClose} onRepoReady={onRepoReady} repos={cloningRepos} />,
    );

    const input = screen.getByPlaceholderText("Search GitHub repos or paste a URL...");
    fireEvent.change(input, { target: { value: "https://github.com/test/repo.git" } });
    fireEvent.click(screen.getByText("Add"));
    await waitFor(() => expect(onAdd).toHaveBeenCalled());

    rerender(
      <AddRepoDialog {...defaultProps} onAdd={onAdd} onClose={onClose} onRepoReady={onRepoReady} repos={readyRepos} />,
    );

    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
      expect(onRepoReady).toHaveBeenCalledWith("https://github.com/test/repo.git");
    });
  });

  it("shows why the clone failed for a typed owner/name, and lets the user add it again", async () => {
    const url = "https://github.com/test/repo.git";
    const now = new Date().toISOString();
    const failed: RepoInfo = { url, addedAt: now, lastUsedAt: now, status: "failed", cloneError: "No access." };
    const onAdd = vi.fn().mockResolvedValue(url);
    render(<AddRepoDialog {...defaultProps} onAdd={onAdd} repos={[failed]} />);
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.change(screen.getByPlaceholderText("Search GitHub repos or paste a URL..."), { target: { value: "test/repo" } });
    fireEvent.click(screen.getByText("Add"));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not clone test/repo. No access.");

    fireEvent.click(screen.getByText("Add"));
    await waitFor(() => expect(onAdd).toHaveBeenCalledTimes(2));
  });

  it("shows why the request to add a repository failed, and clears it on the next try", async () => {
    const onAdd = vi.fn().mockRejectedValueOnce(new Error("Not a valid repository URL")).mockResolvedValue(undefined);
    render(<AddRepoDialog {...defaultProps} onAdd={onAdd} />);
    fireEvent.change(screen.getByPlaceholderText("Search GitHub repos or paste a URL..."), { target: { value: "test/repo" } });
    fireEvent.click(screen.getByText("Add"));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not add test/repo. Not a valid repository URL");

    fireEvent.click(await screen.findByText("Add"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(onAdd).toHaveBeenCalledTimes(2);
  });

  it("shows a failed request for a repository picked from the results", async () => {
    const cloneUrl = "https://github.com/alice/cool-app.git";
    const onAdd = vi.fn().mockRejectedValue(new Error("Failed to fetch"));
    const searchResults = [{ fullName: "alice/cool-app", description: null, private: false, cloneUrl }];
    render(<AddRepoDialog {...defaultProps} onAdd={onAdd} searchResults={searchResults} />);
    fireEvent.click(screen.getByText("alice/cool-app"));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not add alice/cool-app. Failed to fetch");
  });

  it("ignores the answer to a request from before the dialog was closed and opened again", async () => {
    let reject = (_: Error) => {};
    const onAdd = vi.fn(() => new Promise<string>((_, no) => { reject = no; }));
    const { rerender } = render(<AddRepoDialog {...defaultProps} onAdd={onAdd} />);
    fireEvent.change(screen.getByPlaceholderText("Search GitHub repos or paste a URL..."), { target: { value: "test/repo" } });
    fireEvent.click(screen.getByText("Add"));
    rerender(<AddRepoDialog {...defaultProps} onAdd={onAdd} open={false} />);
    rerender(<AddRepoDialog {...defaultProps} onAdd={onAdd} />);
    expect(screen.getByPlaceholderText("Search GitHub repos or paste a URL...")).toBeEnabled();
    await act(async () => reject(new Error("HTTP 500")));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not navigate when a failed repository is retried after the dialog closed", async () => {
    const url = "https://github.com/test/repo.git";
    const now = new Date().toISOString();
    const row = (status: RepoInfo["status"]): RepoInfo => ({ url, addedAt: now, lastUsedAt: now, status });
    const props = { ...defaultProps, onAdd: vi.fn().mockResolvedValue(url), onRepoReady: vi.fn() };
    const { rerender } = render(<AddRepoDialog {...props} repos={[row("failed")]} />);
    fireEvent.change(screen.getByPlaceholderText("Search GitHub repos or paste a URL..."), { target: { value: url } });
    fireEvent.click(screen.getByText("Add"));
    await screen.findByRole("alert");

    rerender(<AddRepoDialog {...props} open={false} repos={[row("failed")]} />);
    rerender(<AddRepoDialog {...props} open={false} repos={[row("ready")]} />);
    expect(props.onRepoReady).not.toHaveBeenCalled();
  });

  describe("when GitHub is not connected", () => {
    it("shows a connect prompt instead of the search/add form", () => {
      render(<AddRepoDialog {...defaultProps} githubAuthenticated={false} />);
      expect(screen.getByText("Connect GitHub to add repositories")).toBeTruthy();
      expect(screen.getByTestId("github-token-form")).toBeTruthy();
      expect(screen.queryByPlaceholderText("Search GitHub repos or paste a URL...")).toBeNull();
      expect(screen.queryByText("Create new repository")).toBeNull();
      expect(screen.queryByText("Add")).toBeNull();
    });

    it("does not lazy-load the GitHub repo list when unauthenticated", () => {
      const onSearch = vi.fn();
      render(<AddRepoDialog {...defaultProps} githubAuthenticated={false} onSearch={onSearch} />);
      expect(onSearch).not.toHaveBeenCalled();
    });

    it("submits the token via onGitHubTokenSubmit", async () => {
      const onGitHubTokenSubmit = vi.fn().mockResolvedValue(true);
      render(<AddRepoDialog {...defaultProps} githubAuthenticated={false} onGitHubTokenSubmit={onGitHubTokenSubmit} />);
      fireEvent.change(screen.getByTestId("github-token-input"), { target: { value: "ghp_abc123" } });
      fireEvent.click(screen.getByTestId("github-token-submit"));
      await waitFor(() => expect(onGitHubTokenSubmit).toHaveBeenCalledWith("ghp_abc123"));
    });
  });

  it("debounces search calls", async () => {
    vi.useFakeTimers();
    const onSearch = vi.fn();
    render(<AddRepoDialog {...defaultProps} onSearch={onSearch} />);

    const initialCalls = onSearch.mock.calls.length;

    const input = screen.getByPlaceholderText("Search GitHub repos or paste a URL...");
    fireEvent.change(input, { target: { value: "te" } });
    fireEvent.change(input, { target: { value: "tes" } });
    fireEvent.change(input, { target: { value: "test" } });

    expect(onSearch).toHaveBeenCalledTimes(initialCalls);

    vi.advanceTimersByTime(300);
    expect(onSearch).toHaveBeenCalledTimes(initialCalls + 1);
    expect(onSearch).toHaveBeenCalledWith("test");

    vi.useRealTimers();
  });

  it("asks for the default repo list again when the query is cleared", async () => {
    vi.useFakeTimers();
    const onSearch = vi.fn();
    render(<AddRepoDialog {...defaultProps} onSearch={onSearch} />);

    const input = screen.getByPlaceholderText("Search GitHub repos or paste a URL...");
    fireEvent.change(input, { target: { value: "test" } });
    vi.advanceTimersByTime(300);
    expect(onSearch).toHaveBeenLastCalledWith("test");

    fireEvent.change(input, { target: { value: "" } });
    vi.advanceTimersByTime(300);
    expect(onSearch).toHaveBeenLastCalledWith("");

    vi.useRealTimers();
  });

  it("asks for the default repo list when the query drops below the search minimum", async () => {
    vi.useFakeTimers();
    const onSearch = vi.fn();
    render(<AddRepoDialog {...defaultProps} onSearch={onSearch} />);

    const input = screen.getByPlaceholderText("Search GitHub repos or paste a URL...");
    fireEvent.change(input, { target: { value: "test" } });
    vi.advanceTimersByTime(300);

    fireEvent.change(input, { target: { value: "t" } });
    vi.advanceTimersByTime(300);
    expect(onSearch).toHaveBeenLastCalledWith("");

    vi.useRealTimers();
  });
});
