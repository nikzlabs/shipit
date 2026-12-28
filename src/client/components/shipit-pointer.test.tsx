/**
 * Rendering half of docs/258 — how an agent-authored pointer appears in chat,
 * and (the security-critical part) where the schemes are live at all.
 */
import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MarkdownContent, ShipitPointerSessionProvider } from "./message-markdown.js";
import { useFileStore } from "../stores/file-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { usePresentStore } from "../stores/present-store.js";
import { usePreviewStore } from "../stores/preview-store.js";
import { useUiStore } from "../stores/ui-store.js";

beforeEach(() => {
  useSessionStore.setState({ sessionId: "sess-1" });
  usePreviewStore.setState({ services: [], previewLinkIntent: null, selectedPort: null });
  usePresentStore.getState().reset();
  useUiStore.setState({ toast: null });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("agent-authored pointers — rendering", () => {
  it("renders a preview pointer as a prose link by default", () => {
    render(<MarkdownContent text="Look at [the run](shipit-preview://web/runs/1)." shipitLinks />);
    const el = screen.getByRole("button", { name: "the run" });
    // A custom-protocol `href` would reach the OS protocol handler.
    expect(el.getAttribute("href")).toBeNull();
    expect(el.tagName).toBe("A");
  });

  it("renders the badge and button forms the agent asked for", () => {
    render(
      <MarkdownContent
        text={
          "[REQ-7](shipit-present:/persist/r.html?shipit-render=badge#req-7)\n\n"
          + "[Open it](shipit-present:/persist/r.html?shipit-render=button#req-7)"
        }
        shipitLinks
      />,
    );
    // A plain pointer is an `<a>`. Only the button form is padded as a block of its own.
    const badge = screen.getByRole("button", { name: "REQ-7" });
    const button = screen.getByRole("button", { name: "Open it" });
    expect([badge.tagName, button.tagName]).toEqual(["SPAN", "SPAN"]);
    expect(badge).not.toHaveClass("py-1.5");
    expect(button).toHaveClass("py-1.5");
  });

  it("keeps a pointer clickable when it cannot be opened, and says why (req 10)", async () => {
    const user = userEvent.setup();
    render(<MarkdownContent text="[bad](shipit-preview://web:3000/x)" shipitLinks />);
    await user.click(screen.getByRole("button", { name: "bad" }));
    expect(useUiStore.getState().toast?.variant).toBe("error");
    expect(useUiStore.getState().toast?.message).toContain("not a valid service name");
  });

  it("is keyboard-operable, since it carries no href", async () => {
    usePreviewStore.setState({
      services: [{ name: "web", status: "running", port: 5173, preview: "auto" }],
    });
    const user = userEvent.setup();
    render(<MarkdownContent text="[go](shipit-preview://web/x)" shipitLinks />);
    screen.getByRole("button", { name: "go" }).focus();
    await user.keyboard("{Enter}");
    expect(usePreviewStore.getState().previewLinkIntent?.targetPath).toBe("/x");
  });
});

describe("agent-authored pointers — where the schemes are live", () => {
  // Security boundary: other surfaces render text ShipIt did not author.
  it("is inert without the opt-in, rendering only the label", async () => {
    usePreviewStore.setState({
      services: [{ name: "web", status: "stopped", port: 5173, preview: "auto" }],
    });
    const user = userEvent.setup();
    render(<MarkdownContent text="[start it](shipit-preview://web/x)" />);

    expect(screen.queryByRole("button", { name: "start it" })).toBeNull();
    expect(screen.queryByRole("link", { name: "start it" })).toBeNull();
    expect(screen.getByText("start it")).toBeTruthy();

    await user.click(screen.getByText("start it"));
    expect(usePreviewStore.getState().previewLinkIntent).toBeNull();
    expect(useUiStore.getState().toast).toBeNull();
  });

  it("does not leak the scheme into an href on a non-opted-in surface", () => {
    const { container } = render(
      <MarkdownContent text="[x](shipit-present:/persist/r.html)" />,
    );
    expect(container.innerHTML).not.toContain("shipit-present");
  });

  it("does not let image syntax put the scheme in the DOM either", () => {

    for (const shipitLinks of [false, true]) {
      cleanup();
      const { container } = render(
        <MarkdownContent text="![x](shipit-present:/persist/r.html)" shipitLinks={shipitLinks} />,
      );
      expect(container.innerHTML, `shipitLinks=${shipitLinks}`).not.toContain("shipit-present");
    }
  });
});

describe("agent-authored pointers — a session (docs/258-agent-authored-links req 17)", () => {
  beforeEach(() => {
    useSessionStore.setState({ sessions: [{ id: "child", title: "Child" }] as never });
    useUiStore.setState({ sessionLinkTarget: null });
  });

  it("opens the session on click", async () => {
    render(<MarkdownContent text="See [the child](shipit-session:child)." shipitLinks />);
    await userEvent.setup().click(screen.getByRole("button", { name: "the child" }));
    expect(useUiStore.getState().sessionLinkTarget).toBe("child");
  });

  it("is inert text without the opt-in", () => {
    const { container } = render(<MarkdownContent text="[the child](shipit-session:child)" />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.innerHTML).not.toContain("shipit-session");
  });
});

describe("agent-authored pointers — transcript session scoping", () => {
  it("ignores a click on a transcript belonging to another session", () => {

    usePreviewStore.setState({
      services: [{ name: "web", status: "stopped", port: 5173, preview: "auto" }],
    });
    render(
      <ShipitPointerSessionProvider value="sess-OLD">
        <MarkdownContent text="[go](shipit-preview://web/x)" shipitLinks />
      </ShipitPointerSessionProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "go" }));

    expect(usePreviewStore.getState().previewLinkIntent).toBeNull();

    expect(useUiStore.getState().toast).toBeNull();
  });

  it("acts when the transcript is the session on screen", () => {
    usePreviewStore.setState({
      services: [{ name: "web", status: "running", port: 5173, preview: "auto" }],
    });
    render(
      <ShipitPointerSessionProvider value="sess-1">
        <MarkdownContent text="[go](shipit-preview://web/x)" shipitLinks />
      </ShipitPointerSessionProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "go" }));
    expect(usePreviewStore.getState().previewLinkIntent?.targetPath).toBe("/x");
  });
});

describe("agent-authored pointers — branch order", () => {
  it("wins over the repo-file branch, which would read it as a path", async () => {

    const openPreview = vi.fn();
    useFileStore.setState({ openPreview } as never);
    const user = userEvent.setup();
    render(<MarkdownContent text="[art](shipit-present:/persist/x.html)" shipitLinks />);

    await user.click(screen.getByRole("button", { name: "art" }));
    expect(openPreview).not.toHaveBeenCalled();

    expect(useUiStore.getState().toast?.message).toContain("/persist/x.html");
  });

  it("leaves ordinary repo-file and external links alone", () => {
    render(
      <MarkdownContent
        text={"[file](src/foo.ts:12)\n\n[out](https://example.com/x)"}
        shipitLinks
      />,
    );
    expect(screen.getByRole("button", { name: "file" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "out" }).getAttribute("href"))
      .toBe("https://example.com/x");
  });
});
