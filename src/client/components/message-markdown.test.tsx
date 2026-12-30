import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act, render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MarkdownContent, MarkdownDocumentPathProvider } from "./message-markdown.js";
import { useFileStore } from "../stores/file-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useIssuesStore } from "../stores/issues-store.js";
import { useUiStore } from "../stores/ui-store.js";
import type { TrackerInfo } from "../../server/shared/types.js";
import { highlightCode } from "../syntax-highlight.js";
import { asRendered } from "./highlight.testing.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const LINEAR_CONNECTED: TrackerInfo = {
  id: "linear:SHI",
  kind: "linear",
  label: "roadmap",
  name: "roadmap",
  configured: true,
  binding: { key: "SHI", name: "SHI" },
};
const LINEAR_DISCONNECTED: TrackerInfo = { ...LINEAR_CONNECTED, configured: false };

const GITHUB_PLANNING: TrackerInfo = {
  id: "github:acme/planning",
  kind: "github",
  label: "planning",
  name: "planning",
  configured: true,
  binding: { key: "acme/planning", name: "acme/planning" },
};

describe("in-page anchors", () => {
  const scrolled: Element[] = [];
  beforeEach(() => {
    scrolled.length = 0;
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
    useUiStore.setState({ toast: null });
  });

  it("scrolls to the heading of its own document and has no navigable href", async () => {
    render(<>
      <MarkdownContent text={"## Risks\n\nother document"} />
      <MarkdownContent text={"[jump](#risks)\n\n## Risks"} />
    </>);
    const link = screen.getByText("jump");
    expect(link).not.toHaveAttribute("href");
    expect(link).not.toHaveAttribute("target");
    await userEvent.click(link);
    const own = screen.getAllByRole("heading", { name: "Risks" })[1];
    expect(scrolled).toHaveLength(1);
    expect(scrolled[0]).toBe(own);
    expect(own).toHaveFocus();
  });

  it("works from the keyboard", async () => {
    render(<MarkdownContent text={"[jump](#risks)\n\n## Risks"} />);
    screen.getByText("jump").focus();
    await userEvent.keyboard("{Enter}");
    expect(scrolled).toEqual([screen.getByRole("heading", { name: "Risks" })]);
  });

  it("goes to a footnote and back", async () => {
    render(<MarkdownContent text={"Claim[^é]\n\n[^é]: The proof"} />);
    await userEvent.click(screen.getByText("1"));
    await userEvent.click(screen.getByText("↩"));
    expect(scrolled).toEqual([screen.getByText(/The proof/).closest("li"), screen.getByText("1")]);
  });

  it("says so when no section matches", async () => {
    render(<MarkdownContent text="[jump](#nope)" />);
    await userEvent.click(screen.getByText("jump"));
    expect(scrolled).toEqual([]);
    expect(useUiStore.getState().toast?.message).toContain("#nope");
  });
});

describe("MarkdownContent links", () => {
  it("opens the file preview when a repo-path link is clicked", async () => {
    useSessionStore.setState({ sessionId: "sess-1" });
    const openPreview = vi.fn().mockResolvedValue(undefined);
    useFileStore.setState({ openPreview });

    render(<MarkdownContent text="See [the file](src/server/foo.ts:42) here." />);
    await userEvent.click(screen.getByText("the file"));

    expect(openPreview).toHaveBeenCalledWith("sess-1", "src/server/foo.ts", { line: 42 });
  });

  it("passes the section of a markdown link on to the preview", async () => {
    useSessionStore.setState({ sessionId: "sess-1" });
    const openPreview = vi.fn().mockResolvedValue(undefined);
    useFileStore.setState({ openPreview });

    render(
      <MarkdownDocumentPathProvider value="docs/001-foo/plan.md">
        <MarkdownContent text="[probe](../002-bar/plan.md#probe)" />
      </MarkdownDocumentPathProvider>,
    );
    await userEvent.click(screen.getByText("probe"));

    expect(openPreview).toHaveBeenCalledWith("sess-1", "docs/002-bar/plan.md", { line: undefined, fragment: "probe" });
  });

  it("opens at the top (no line) for a repo path without a line suffix", async () => {
    useSessionStore.setState({ sessionId: "sess-1" });
    const openPreview = vi.fn().mockResolvedValue(undefined);
    useFileStore.setState({ openPreview });

    render(<MarkdownContent text="[plan](docs/001-foo/plan.md)" />);
    await userEvent.click(screen.getByText("plan"));

    expect(openPreview).toHaveBeenCalledWith("sess-1", "docs/001-foo/plan.md", { line: undefined });
  });

  it("gives a repo-path link no navigable href", async () => {
    useSessionStore.setState({ sessionId: "sess-1" });
    useFileStore.setState({ openPreview: vi.fn().mockResolvedValue(undefined) });

    render(<MarkdownContent text="See [the file](src/server/foo.ts:42) here." />);
    const link = screen.getByText("the file").closest("a")!;

    expect(link).not.toHaveAttribute("href");
    expect(link).not.toHaveAttribute("target");

    expect(link).toHaveAttribute("role", "button");
    expect(link).toHaveAttribute("tabindex", "0");
    expect(link).toHaveAttribute("title", "Open src/server/foo.ts:42");
  });

  it("opens the file preview when a bare path in prose is activated by keyboard", async () => {
    useSessionStore.setState({ sessionId: "sess-1" });
    const openPreview = vi.fn().mockResolvedValue(undefined);
    useFileStore.setState({ openPreview });

    render(<MarkdownContent text="One edit to verdicts/flagging_policy.ts" />);
    const link = screen.getByText("verdicts/flagging_policy.ts").closest("a")!;
    expect(link).not.toHaveAttribute("href");

    link.focus();
    await userEvent.keyboard("{Enter}");

    expect(openPreview).toHaveBeenCalledWith("sess-1", "verdicts/flagging_policy.ts", {
      line: undefined,
    });
  });

  it.each([
    ["b.md", "docs/some-folder/b.md"],
    ["./b.md", "docs/some-folder/b.md"],
    ["../other/c.md", "docs/other/c.md"],
    ["/docs/some-folder/b.md", "/docs/some-folder/b.md"],
  ])("inside a document, resolves %s against that document's folder", async (href, expected) => {
    useSessionStore.setState({ sessionId: "sess-1" });
    const openPreview = vi.fn().mockResolvedValue(undefined);
    useFileStore.setState({ openPreview });

    render(
      <MarkdownDocumentPathProvider value="docs/some-folder/a.md">
        <MarkdownContent text={`[B](${href})`} />
      </MarkdownDocumentPathProvider>,
    );
    await userEvent.click(screen.getByText("B"));

    expect(openPreview).toHaveBeenCalledWith("sess-1", expected, { line: undefined });
  });

  it("does not intercept external links", async () => {
    useSessionStore.setState({ sessionId: "sess-1" });
    const openPreview = vi.fn().mockResolvedValue(undefined);
    useFileStore.setState({ openPreview });

    render(<MarkdownContent text="[docs](https://example.com/docs)" />);
    const link = screen.getByText("docs").closest("a")!;

    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("href", "https://example.com/docs");
    await userEvent.click(link);
    expect(openPreview).not.toHaveBeenCalled();
  });
});

describe("MarkdownContent tracker-issue links", () => {
  it("opens the in-app viewer when an issue URL's tracker is connected", async () => {
    const openIssue = vi.fn().mockResolvedValue(undefined);
    const setRightTab = vi.fn();
    const setMobilePanel = vi.fn();
    useIssuesStore.setState({ trackers: [LINEAR_CONNECTED], openIssue });
    useUiStore.setState({ setRightTab, setMobilePanel });

    render(
      <MarkdownContent text="See [SHI-137](https://linear.app/shipit-ai/issue/SHI-137) for details." />,
    );
    const link = screen.getByText("SHI-137").closest("a")!;

    expect(link).toHaveAttribute("href", "https://linear.app/shipit-ai/issue/SHI-137");
    expect(link).toHaveAttribute("target", "_blank");

    await userEvent.click(link);

    expect(openIssue).toHaveBeenCalledWith({
      tracker: "linear:SHI",
      id: "SHI-137",

      identifier: "roadmap#SHI-137",
      url: "https://linear.app/shipit-ai/issue/SHI-137",
    });
    expect(setRightTab).toHaveBeenCalledWith("issues");
    expect(setMobilePanel).toHaveBeenCalledWith("preview");
  });

  it("opens an issue URL in the app when its tracker loads after the message rendered", async () => {
    const openIssue = vi.fn().mockResolvedValue(undefined);
    useIssuesStore.setState({ trackers: [], openIssue });
    render(<MarkdownContent text="[SHI-137](https://linear.app/shipit-ai/issue/SHI-137)" />);
    act(() => { useIssuesStore.setState({ trackers: [LINEAR_CONNECTED] }); });

    await userEvent.click(screen.getByText("SHI-137"));
    expect(openIssue).toHaveBeenCalledWith(expect.objectContaining({ tracker: "linear:SHI", id: "SHI-137" }));
  });

  it("links out (no in-app open) when the tracker is NOT connected", async () => {
    const openIssue = vi.fn().mockResolvedValue(undefined);
    const setRightTab = vi.fn();
    useIssuesStore.setState({ trackers: [LINEAR_DISCONNECTED], openIssue });
    useUiStore.setState({ setRightTab });

    render(<MarkdownContent text="[SHI-137](https://linear.app/shipit-ai/issue/SHI-137)" />);
    const link = screen.getByText("SHI-137").closest("a")!;
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("href", "https://linear.app/shipit-ai/issue/SHI-137");

    await userEvent.click(link);

    expect(openIssue).not.toHaveBeenCalled();
    expect(setRightTab).not.toHaveBeenCalled();
  });

  it("renders a bare key as plain text when two declarations bind the same team", async () => {
    const openIssue = vi.fn().mockResolvedValue(undefined);
    useIssuesStore.setState({
      trackers: [LINEAR_CONNECTED, { ...LINEAR_CONNECTED, id: "linear:SHI", name: "backlog", label: "backlog" }],
      openIssue,
    });

    render(<MarkdownContent text="Fixed in SHI-137 today." />);

    expect(screen.queryByRole("button", { name: "SHI-137" })).toBeNull();
    expect(screen.getByText(/Fixed in/).textContent).toContain("SHI-137");
  });

  it("still badges a bare key when exactly one declaration binds the team", async () => {
    const openIssue = vi.fn().mockResolvedValue(undefined);
    useIssuesStore.setState({ trackers: [LINEAR_CONNECTED], openIssue });
    useUiStore.setState({ setRightTab: vi.fn(), setMobilePanel: vi.fn() });

    render(<MarkdownContent text="Fixed in SHI-137 today." />);
    await userEvent.click(screen.getByRole("button", { name: "SHI-137" }));

    expect(openIssue).toHaveBeenCalledWith(
      expect.objectContaining({ tracker: "linear:SHI", id: "SHI-137", identifier: "roadmap#SHI-137" }),
    );
  });

  it("badges a whole name form carrying a Linear key", async () => {
    const openIssue = vi.fn().mockResolvedValue(undefined);
    useIssuesStore.setState({ trackers: [LINEAR_CONNECTED], openIssue });
    useUiStore.setState({ setRightTab: vi.fn(), setMobilePanel: vi.fn() });

    render(<MarkdownContent text="Fixed in roadmap#SHI-319 today." />);

    const badge = screen.getByRole("button", { name: "roadmap#SHI-319" });
    await userEvent.click(badge);

    expect(openIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        tracker: "linear:SHI",
        id: "SHI-319",
        identifier: "roadmap#SHI-319",
      }),
    );
  });

  it("badges a name form carrying a bare number (a GitHub destination)", async () => {
    const openIssue = vi.fn().mockResolvedValue(undefined);
    useIssuesStore.setState({ trackers: [GITHUB_PLANNING], openIssue });
    useUiStore.setState({ setRightTab: vi.fn(), setMobilePanel: vi.fn() });

    render(<MarkdownContent text="Tracked as planning#57." />);
    await userEvent.click(screen.getByRole("button", { name: "planning#57" }));

    expect(openIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        tracker: "github:acme/planning",
        id: "57",
        identifier: "planning#57",
      }),
    );
  });

  it("renders an undeclared name form as plain text", () => {
    useIssuesStore.setState({ trackers: [LINEAR_CONNECTED], openIssue: vi.fn() });

    render(<MarkdownContent text="Tracked as planning#57." />);

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText(/Tracked as/).textContent).toContain("planning#57");
  });

  it("renders an ambiguous name form as plain text", () => {

    useIssuesStore.setState({
      trackers: [GITHUB_PLANNING, { ...GITHUB_PLANNING, id: "github:acme/other" }],
      openIssue: vi.fn(),
    });

    render(<MarkdownContent text="Tracked as planning#57." />);

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText(/Tracked as/).textContent).toContain("planning#57");
  });

  it("renders name-shaped prose noise as plain text", () => {
    useIssuesStore.setState({ trackers: [GITHUB_PLANNING], openIssue: vi.fn() });

    render(<MarkdownContent text="Reverted in PR#3 and discussed in channel#2." />);

    expect(screen.queryByRole("button")).toBeNull();
    const rendered = screen.getByText(/Reverted in/).textContent;
    expect(rendered).toContain("PR#3");
    expect(rendered).toContain("channel#2");
  });

  it("renders a declared-but-disconnected tracker's reference as plain text", () => {

    useIssuesStore.setState({ trackers: [LINEAR_DISCONNECTED], openIssue: vi.fn() });

    render(<MarkdownContent text="Fixed in roadmap#SHI-319 today." />);

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText(/Fixed in/).textContent).toContain("roadmap#SHI-319");
  });

  it("leaves a key inside an autolinked tracker URL alone", async () => {
    const openIssue = vi.fn().mockResolvedValue(undefined);
    useIssuesStore.setState({ trackers: [LINEAR_CONNECTED], openIssue });
    useUiStore.setState({ setRightTab: vi.fn(), setMobilePanel: vi.fn() });

    render(<MarkdownContent text="See https://linear.app/shipit-ai/issue/SHI-137 for details." />);

    expect(screen.queryByRole("button")).toBeNull();
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", "https://linear.app/shipit-ai/issue/SHI-137");
    expect(link.textContent).toBe("https://linear.app/shipit-ai/issue/SHI-137");
  });

  it("never intercepts a GitHub PR URL, even with the tracker connected", async () => {
    const openIssue = vi.fn().mockResolvedValue(undefined);
    useIssuesStore.setState({
      trackers: [{ id: "github", kind: "github" as const, label: "GitHub", configured: true }],
      openIssue,
    });

    render(<MarkdownContent text="[PR](https://github.com/owner/repo/pull/42)" />);
    const link = screen.getByText("PR").closest("a")!;
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("href", "https://github.com/owner/repo/pull/42");

    await userEvent.click(link);
    expect(openIssue).not.toHaveBeenCalled();
  });
});

describe("MarkdownContent code blocks", () => {
  const codeIn = (container: HTMLElement) => container.querySelector("pre code.hljs");

  it("highlights a labeled fence with the language the fence names", () => {
    const { container } = render(<MarkdownContent text={"```python\nx = 1\n```"} />);
    expect(codeIn(container)?.innerHTML).toBe(asRendered(highlightCode("x = 1", "python")));
  });

  it("falls back to bounded auto-detection for an unlabeled fence", () => {
    const code = "SELECT id FROM sessions;";
    const { container } = render(<MarkdownContent text={`\`\`\`\n${code}\n\`\`\``} />);
    expect(codeIn(container)?.innerHTML).toBe(asRendered(highlightCode(code, null)));
  });

  it("renders a fence whose language is outside the subset as plain text", () => {

    const code = 'main = putStrLn "hi"';
    const { container } = render(<MarkdownContent text={`\`\`\`haskell\n${code}\n\`\`\``} />);
    const el = codeIn(container);
    expect(el?.textContent).toBe(code);
    expect(el?.querySelector("span")).toBeNull();
  });
});
