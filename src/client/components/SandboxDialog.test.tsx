import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SandboxDialog } from "./SandboxDialog.js";
import { DEFAULT_SANDBOX_CAPABILITIES } from "../../server/shared/types.js";

afterEach(cleanup);

describe("SandboxDialog", () => {
  const props = () => ({ onOpenChange: vi.fn(), onCreate: vi.fn(), creating: false });
  const docker = () => screen.getByRole("switch", { name: /docker/i });

  it("starts from the default grants each time it opens", () => {
    const p = props();
    const { rerender } = render(<SandboxDialog open {...p} />);
    fireEvent.click(docker());
    expect(docker()).toBeChecked();

    rerender(<SandboxDialog open={false} {...p} />);
    rerender(<SandboxDialog open {...p} />);

    expect(docker()).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Create sandbox" }));
    expect(p.onCreate).toHaveBeenCalledWith(DEFAULT_SANDBOX_CAPABILITIES);
  });

  it("offers the sessions grant, off until the user turns it on (docs/359)", () => {
    const p = props();
    render(<SandboxDialog open {...p} />);
    const sessions = screen.getByRole("switch", { name: "Start sessions in your repositories" });
    expect(sessions).not.toBeChecked();
    fireEvent.click(sessions);
    fireEvent.click(screen.getByRole("button", { name: "Create sandbox" }));
    expect(p.onCreate).toHaveBeenCalledWith({ ...DEFAULT_SANDBOX_CAPABILITIES, sessions: true });
  });

  it("keeps the picked grants while it stays open, so a failed create can be tried again", () => {
    const p = props();
    const { rerender } = render(<SandboxDialog open {...p} />);
    fireEvent.click(docker());
    rerender(<SandboxDialog open {...p} creating />);
    rerender(<SandboxDialog open {...p} />);
    expect(docker()).toBeChecked();
  });
});
