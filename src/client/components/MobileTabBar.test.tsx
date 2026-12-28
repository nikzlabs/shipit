import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import type { ComponentProps } from "react";
import { MobileTabBar } from "./MobileTabBar.js";

afterEach(cleanup);

function renderMobileTabBar(
  props: Partial<ComponentProps<typeof MobileTabBar>> = {},
) {
  return render(
    <MobileTabBar
      activePanel="chat"
      sidebarOpen={false}
      onChangePanel={() => {}}
      onOpenSessions={() => {}}
      onNewSession={() => {}}
      onQuickSession={() => {}}
      onVoiceSession={() => {}}
      {...props}
    />,
  );
}

describe("MobileTabBar", () => {
  it("highlights the active Chat tab", () => {
    renderMobileTabBar({ activePanel: "chat" });
    const chatButton = screen.getByText("Chat").closest("button")!;
    expect(chatButton.className).toContain("text-(--color-text-link)");
    expect(chatButton).toHaveAttribute("aria-current", "page");

    const workspaceButton = screen.getByText("Workspace").closest("button")!;
    expect(workspaceButton.className).not.toContain("text-(--color-text-link)");
    expect(workspaceButton).not.toHaveAttribute("aria-current");
  });

  it("highlights the active Workspace tab", () => {
    renderMobileTabBar({ activePanel: "preview" });
    const workspaceButton = screen.getByText("Workspace").closest("button")!;
    expect(workspaceButton.className).toContain("text-(--color-text-link)");
    expect(workspaceButton).toHaveAttribute("aria-current", "page");

    const chatButton = screen.getByText("Chat").closest("button")!;
    expect(chatButton.className).not.toContain("text-(--color-text-link)");
  });

  it("highlights the Sessions tab and de-highlights content tabs when the sidebar is open", () => {
    renderMobileTabBar({ activePanel: "chat", sidebarOpen: true });

    const sessionsButton = screen.getByText("Sessions").closest("button")!;
    expect(sessionsButton.className).toContain("text-(--color-text-link)");
    expect(sessionsButton).toHaveAttribute("aria-current", "page");

    const chatButton = screen.getByText("Chat").closest("button")!;
    expect(chatButton.className).not.toContain("text-(--color-text-link)");
    expect(chatButton).not.toHaveAttribute("aria-current");
  });

  it("calls onChangePanel with 'chat' when Chat is clicked", () => {
    const onChange = vi.fn();
    renderMobileTabBar({ activePanel: "preview", onChangePanel: onChange });
    fireEvent.click(screen.getByText("Chat"));
    expect(onChange).toHaveBeenCalledWith("chat");
  });

  it("calls onChangePanel with 'preview' when Workspace is clicked", () => {
    const onChange = vi.fn();
    renderMobileTabBar({ activePanel: "chat", onChangePanel: onChange });
    fireEvent.click(screen.getByText("Workspace"));
    expect(onChange).toHaveBeenCalledWith("preview");
  });

  it("calls action handlers from the center dock", () => {
    const onOpenSessions = vi.fn();
    const onNewSession = vi.fn();
    const onQuickSession = vi.fn();
    const onVoiceSession = vi.fn();
    renderMobileTabBar({ onOpenSessions, onNewSession, onQuickSession, onVoiceSession });

    fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
    fireEvent.click(screen.getByRole("button", { name: "New Session" }));
    fireEvent.click(screen.getByRole("button", { name: "Quick session" }));
    fireEvent.click(screen.getByRole("button", { name: "Voice quick session" }));

    expect(onOpenSessions).toHaveBeenCalledTimes(1);
    expect(onNewSession).toHaveBeenCalledTimes(1);
    expect(onQuickSession).toHaveBeenCalledTimes(1);
    expect(onVoiceSession).toHaveBeenCalledTimes(1);
  });

  it("disables new-session actions when there are no repos", () => {
    renderMobileTabBar({ newSessionDisabled: true });

    expect(screen.getByRole("button", { name: "New Session" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Quick session" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Voice quick session" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Sessions" })).not.toBeDisabled();
  });

  it("disables the content tabs but keeps Sessions and creation actions live when contentTabsDisabled", () => {
    renderMobileTabBar({ contentTabsDisabled: true });

    expect(screen.getByText("Chat").closest("button")!).toBeDisabled();
    expect(screen.getByText("Workspace").closest("button")!).toBeDisabled();

    expect(screen.getByRole("button", { name: "Sessions" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "New Session" })).not.toBeDisabled();
  });

  it("does not highlight a disabled content tab even when it is the active panel", () => {
    renderMobileTabBar({ activePanel: "chat", contentTabsDisabled: true });
    const chatButton = screen.getByText("Chat").closest("button")!;
    expect(chatButton.className).not.toContain("text-(--color-text-link)");
    expect(chatButton).not.toHaveAttribute("aria-current");
  });

  it("has an accessible nav landmark", () => {
    renderMobileTabBar();
    expect(screen.getByRole("navigation")).toBeInTheDocument();
    expect(screen.getByLabelText("Mobile navigation")).toBeInTheDocument();
  });

  it("gives every button an icon", () => {
    renderMobileTabBar();
    for (const button of screen.getAllByRole("button")) {
      expect(button.querySelector("svg"), button.textContent).not.toBeNull();
    }
    // The bolt of a quick session, and the microphone that tells it apart.
    expect(screen.getByRole("button", { name: "Voice quick session" }).querySelectorAll("svg")).toHaveLength(2);
  });
});
