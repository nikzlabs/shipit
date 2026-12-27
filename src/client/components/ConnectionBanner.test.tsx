import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, act, fireEvent } from "@testing-library/react";
import { ConnectionBannerPill, useConnectionBannerState } from "./ConnectionBanner.js";
import type { WsStatus } from "../hooks/useWebSocket.js";

/**
 * The hook and the pill, composed as `TopPanelBanner` composes them. Production
 * has no standalone ConnectionBanner component: the slot is shared with the
 * update banner, so the composition lives there (docs/304).
 */
function ConnectionBanner({
  status,
  reconnectAttempt = 0,
  onReconnect,
  compact = false,
}: {
  status: WsStatus;
  reconnectAttempt?: number;
  onReconnect?: () => void;
  compact?: boolean;
}) {
  const state = useConnectionBannerState(status);
  if (!state) return null;
  return (
    <ConnectionBannerPill
      state={state}
      reconnectAttempt={reconnectAttempt}
      compact={compact}
      {...(onReconnect ? { onReconnect } : {})}
    />
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderAfterConnect(
  props: Parameters<typeof ConnectionBanner>[0],
) {
  const result = render(<ConnectionBanner status="open" />);
  result.rerender(<ConnectionBanner {...props} />);
  return result;
}

function renderAfterGrace(
  props: Parameters<typeof ConnectionBanner>[0],
) {
  vi.useFakeTimers();
  const result = renderAfterConnect(props);
  act(() => {
    vi.advanceTimersByTime(1500);
  });
  return result;
}

describe("ConnectionBanner", () => {
  it("renders nothing when status is open", () => {
    const { container } = render(<ConnectionBanner status="open" />);
    expect(container.innerHTML).toBe("");
  });

  it("renders nothing on initial connecting (before ever connected)", () => {
    const { container } = render(<ConnectionBanner status="connecting" />);
    expect(container.innerHTML).toBe("");
  });

  it("renders nothing on initial closed (before ever connected)", () => {
    const { container } = render(<ConnectionBanner status="closed" />);
    expect(container.innerHTML).toBe("");
  });

  it("does NOT show 'Reconnected' on initial connecting → open (first load)", () => {
    const { rerender } = render(<ConnectionBanner status="connecting" />);
    rerender(<ConnectionBanner status="open" />);
    expect(screen.queryByText("Reconnected")).not.toBeInTheDocument();
  });

  it("does not show disconnect banner immediately after drop", () => {
    vi.useFakeTimers();
    const { rerender } = renderAfterConnect({ status: "closed" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    rerender(<ConnectionBanner status="closed" />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows disconnect banner after grace period", () => {
    vi.useFakeTimers();
    renderAfterConnect({ status: "closed" });
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText(/Connection lost/)).toBeInTheDocument();
  });

  it("shows reconnecting banner after grace period", () => {
    vi.useFakeTimers();
    renderAfterConnect({ status: "connecting" });
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.getByText("Reconnecting to server...")).toBeInTheDocument();
  });

  it("cancels disconnect banner if reconnected within grace period", () => {
    vi.useFakeTimers();
    const { rerender } = renderAfterConnect({ status: "closed" });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    rerender(<ConnectionBanner status="open" />);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("uses yellow styling for connecting state", () => {
    renderAfterGrace({ status: "connecting" });
    const banner = screen.getByRole("alert");
    expect(banner.className).toContain("warning");
  });

  it("uses red styling for closed state", () => {
    renderAfterGrace({ status: "closed" });
    const banner = screen.getByRole("alert");
    expect(banner.className).toContain("error");
  });

  it("shows attempt number when reconnectAttempt > 1", () => {
    renderAfterGrace({ status: "closed", reconnectAttempt: 3 });
    expect(screen.getByText(/attempt 3/)).toBeInTheDocument();
  });

  it("does not show attempt number on first attempt", () => {
    renderAfterGrace({ status: "closed", reconnectAttempt: 1 });
    expect(screen.queryByText(/attempt/)).not.toBeInTheDocument();
  });

  it("renders Reconnect now button when closed and onReconnect provided", () => {
    renderAfterGrace({ status: "closed", onReconnect: vi.fn() });
    expect(screen.getByText("Reconnect now")).toBeInTheDocument();
  });

  it("calls onReconnect when button is clicked", () => {
    const onReconnect = vi.fn();
    renderAfterGrace({ status: "closed", onReconnect });
    fireEvent.click(screen.getByText("Reconnect now"));
    expect(onReconnect).toHaveBeenCalledOnce();
  });

  it("does not show Reconnect button when connecting", () => {
    renderAfterGrace({ status: "connecting" });
    expect(screen.queryByText("Reconnect now")).not.toBeInTheDocument();
  });

  it("does not show Reconnect button when onReconnect is not provided", () => {
    renderAfterGrace({ status: "closed" });
    expect(screen.queryByText("Reconnect now")).not.toBeInTheDocument();
  });

  it("shows 'Reconnected' when transitioning from closed to open", () => {
    const { rerender } = renderAfterGrace({ status: "closed" });
    rerender(<ConnectionBanner status="open" />);
    expect(screen.getByText("Reconnected")).toBeInTheDocument();
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("hides 'Reconnected' banner after timeout", () => {
    vi.useFakeTimers();
    const { rerender } = renderAfterConnect({ status: "closed" });
    rerender(<ConnectionBanner status="open" />);
    expect(screen.getByText("Reconnected")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.queryByText("Reconnected")).not.toBeInTheDocument();
  });

  it("uses green styling for reconnected state", () => {
    const { rerender } = renderAfterConnect({ status: "closed" });
    rerender(<ConnectionBanner status="open" />);
    const banner = screen.getByRole("status");
    expect(banner.className).toContain("success");
  });

  it("uses short copy and label in compact mode", () => {
    renderAfterGrace({ status: "closed", reconnectAttempt: 3, onReconnect: vi.fn(), compact: true });
    expect(screen.getByText("Connection lost (3)")).toBeInTheDocument();
    expect(screen.getByText("Reconnect")).toBeInTheDocument();
    expect(screen.queryByText("Reconnect now")).not.toBeInTheDocument();
  });

  it("shows compact connecting copy", () => {
    renderAfterGrace({ status: "connecting", compact: true });
    expect(screen.getByText("Reconnecting…")).toBeInTheDocument();
  });
});
