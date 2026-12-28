import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { PreviewSetupInvite } from "./PreviewSetupInvite.js";

afterEach(cleanup);

describe("PreviewSetupInvite", () => {
  it("names both app kinds the user might have, and what they get", () => {
    render(<PreviewSetupInvite />);
    expect(screen.getByText("web")).toBeInTheDocument();
    expect(screen.getByText("Android")).toBeInTheDocument();
    expect(screen.getByText(/runs in this panel while you build/)).toBeInTheDocument();
  });

  it("hides the decorative illustration from assistive tech", () => {
    const { container } = render(<PreviewSetupInvite />);
    expect(container.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  it("calls back when the user asks the agent", () => {
    const onSendToAgent = vi.fn();
    render(<PreviewSetupInvite onSendToAgent={onSendToAgent} />);
    fireEvent.click(screen.getByText("Ask the agent to set it up"));
    expect(onSendToAgent).toHaveBeenCalled();
  });

  it("omits the button when there is nothing to call", () => {
    render(<PreviewSetupInvite />);
    expect(screen.queryByText("Ask the agent to set it up")).not.toBeInTheDocument();
  });

  it("marks the animated parts with the classes index.css disables", () => {
    const { container } = render(<PreviewSetupInvite />);
    for (const cls of ["preview-art-float", "preview-art-dash", "preview-art-blink", "preview-art-sparkle"]) {
      expect(container.querySelector(`.${cls}`)).not.toBeNull();
    }
  });
});
