import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, act, fireEvent } from "@testing-library/react";
import { TopPanelBanner } from "./TopPanelBanner.js";
import { useUiStore } from "../stores/ui-store.js";
import type { HttpsNotice, UpdateNotice } from "../../server/shared/types.js";

const AVAILABLE: UpdateNotice = {
  available: true,
  latestVersion: "v1.5.0",
  dismissed: false,
};

const HTTPS_FAILING: HttpsNotice = {
  problem: "certificate",
  name: "alice.yourteam.dedyn.io",
  endsAt: new Date(Date.now() + 12.5 * 24 * 60 * 60 * 1000).toISOString(),
  reason: "desec: 401 Invalid token.",
};

beforeEach(() => {
  useUiStore.getState().setHttpsNotice(null);
  useUiStore.getState().setUpdateNotice(null);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** The connection pill only appears once the socket has been open at least once. */
function renderAfterConnect(props: Parameters<typeof TopPanelBanner>[0]) {
  const result = render(<TopPanelBanner {...props} status="open" />);
  result.rerender(<TopPanelBanner {...props} />);
  act(() => { vi.advanceTimersByTime(1500); });
  return result;
}

describe("TopPanelBanner", () => {
  it("shows no pill when neither occupant has anything to say", () => {
    const { container } = render(
      <TopPanelBanner variant="desktop" showConnection status="open" />,
    );
    expect(container.querySelector("[role]")).toBeNull();
  });

  it("keeps the mobile row's space while a connection could be reported", () => {
    const { container } = render(
      <TopPanelBanner variant="mobile" showConnection status="open" />,
    );
    // Dropping the row, or its padding, shifts the chat under it (docs/304).
    expect(container.firstElementChild?.className).toContain("py-1.5");
  });

  it("adds no mobile row on a screen that never reserved one", () => {
    const { container } = render(
      <TopPanelBanner variant="mobile" showConnection={false} status="open" />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("shows the update banner while the connection is healthy", () => {
    useUiStore.getState().setUpdateNotice(AVAILABLE);
    render(<TopPanelBanner variant="desktop" showConnection status="open" />);
    expect(screen.getByTestId("update-available-banner")).toBeInTheDocument();
  });

  it("shows the update banner where the connection banner is not wanted — the home screen", () => {
    useUiStore.getState().setUpdateNotice(AVAILABLE);
    render(<TopPanelBanner variant="desktop" showConnection={false} status="closed" />);
    expect(screen.getByTestId("update-available-banner")).toBeInTheDocument();
  });

  it("shows a failing https renewal before an update, with what to do about it", () => {
    useUiStore.getState().setUpdateNotice(AVAILABLE);
    useUiStore.getState().setHttpsNotice(HTTPS_FAILING);
    render(<TopPanelBanner variant="desktop" showConnection={false} status="open" />);

    expect(screen.queryByTestId("update-available-banner")).not.toBeInTheDocument();
    const pill = screen.getByTestId("https-warning-banner");
    expect(pill).toHaveTextContent("The https certificate ends in 12 days");
    fireEvent.click(pill);
    expect(screen.getByText(/401 Invalid token/)).toBeInTheDocument();
    expect(screen.getByText(/tailnet-https\.sh/)).toBeInTheDocument();
  });

  it("gives the slot to the connection banner when both want it", () => {
    vi.useFakeTimers();
    useUiStore.getState().setUpdateNotice(AVAILABLE);
    renderAfterConnect({ variant: "desktop", showConnection: true, status: "closed" });

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByTestId("update-available-banner")).not.toBeInTheDocument();
  });

  it("hands the slot back to the update banner once the connection recovers", () => {
    vi.useFakeTimers();
    useUiStore.getState().setUpdateNotice(AVAILABLE);
    const props = { variant: "desktop", showConnection: true } as const;
    const { rerender } = renderAfterConnect({ ...props, status: "closed" });

    rerender(<TopPanelBanner {...props} status="open" />);
    act(() => { vi.advanceTimersByTime(3000); });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByTestId("update-available-banner")).toBeInTheDocument();
  });

  it("still announces a disconnect after the update banner held the slot", () => {
    vi.useFakeTimers();
    useUiStore.getState().setUpdateNotice(AVAILABLE);
    const props = { variant: "mobile", showConnection: true } as const;
    // Open first, so the update banner owns the slot, then drop the socket.
    const { rerender } = render(<TopPanelBanner {...props} status="open" />);
    expect(screen.getByTestId("update-available-banner")).toBeInTheDocument();

    rerender(<TopPanelBanner {...props} status="connecting" />);
    act(() => { vi.advanceTimersByTime(1500); });

    expect(screen.getByText("Reconnecting…")).toBeInTheDocument();
  });

  it("reports no reconnect for a session opened from a screen that has none", () => {
    vi.useFakeTimers();
    const { rerender } = renderAfterConnect({ variant: "desktop", showConnection: false, status: "closed" });
    rerender(<TopPanelBanner variant="desktop" showConnection status="connecting" />);
    expect(screen.queryByText("Reconnecting to server...")).toBeNull();
    rerender(<TopPanelBanner variant="desktop" showConnection status="open" />);
    expect(screen.queryByText("Reconnected")).toBeNull();
  });
});
