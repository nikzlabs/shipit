import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup, act, fireEvent } from "@testing-library/react";
import { Toast } from "./Toast.js";
import type { ToastData } from "./Toast.js";
import { useUiStore } from "../stores/ui-store.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function makeToast(overrides: Partial<ToastData> = {}): ToastData {
  return {
    message: "Pushed to origin/my-branch",
    duration: 8000,
    ...overrides,
  };
}

describe("Toast", () => {
  beforeEach(() => {
    useUiStore.getState().setToast(null);
  });

  it("renders the message", () => {
    render(<Toast toast={makeToast()} />);
    expect(screen.getByText("Pushed to origin/my-branch")).toBeInTheDocument();
  });

  it("does not render action button when no action provided", () => {
    render(<Toast toast={makeToast()} />);
    expect(screen.queryByText("Create PR")).not.toBeInTheDocument();
  });

  it("calls action onClick and clears the store toast when action is clicked", () => {
    vi.useFakeTimers();
    const onClick = vi.fn();
    useUiStore.getState().setToast(makeToast({ action: { label: "Create PR", onClick } }));
    render(<Toast toast={useUiStore.getState().toast!} />);
    fireEvent.click(screen.getByText("Create PR"));
    expect(onClick).toHaveBeenCalledOnce();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(useUiStore.getState().toast).toBeNull();
  });

  it("keeps an Infinity-duration toast until it is dismissed", () => {
    vi.useFakeTimers();
    useUiStore.getState().setToast(makeToast({ duration: Infinity }));
    render(<Toast toast={useUiStore.getState().toast!} />);
    act(() => { vi.advanceTimersByTime(48 * 60 * 60 * 1000); });
    expect(useUiStore.getState().toast).not.toBeNull();
  });

  it("does not bring back a dismissed toast that stays until dismissed when another toast arrives during its fade-out", () => {
    vi.useFakeTimers();
    const sticky = makeToast({ message: "Recovery", duration: Infinity });
    useUiStore.getState().setToast(sticky);
    const { rerender } = render(<Toast toast={sticky} />);
    fireEvent.click(screen.getByLabelText("Dismiss"));
    const passing = makeToast({ message: "Passing", duration: 1000 });
    act(() => { useUiStore.getState().setToast(passing); });
    rerender(<Toast toast={passing} />);
    act(() => { useUiStore.getState().setToast(null); });
    expect(useUiStore.getState().toast).toBeNull();
  });

  it("does not clear a newer toast set while the dismissed one fades out", () => {
    vi.useFakeTimers();
    useUiStore.getState().setToast(makeToast());
    const { rerender } = render(<Toast toast={useUiStore.getState().toast!} />);
    fireEvent.click(screen.getByLabelText("Dismiss"));
    const newer = makeToast({ message: "Newer" });
    act(() => { useUiStore.getState().setToast(newer); });
    rerender(<Toast toast={newer} />);
    act(() => { vi.advanceTimersByTime(300); });
    expect(useUiStore.getState().toast).toBe(newer);
    expect(screen.getByTestId("toast").className).toContain("opacity-100");
  });

  it("auto-dismisses after the specified duration", () => {
    vi.useFakeTimers();
    useUiStore.getState().setToast(makeToast({ duration: 3000 }));
    render(<Toast toast={useUiStore.getState().toast!} />);
    act(() => {
      vi.advanceTimersByTime(2900);
    });
    expect(useUiStore.getState().toast).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(100);
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(useUiStore.getState().toast).toBeNull();
  });

  it("uses default 8s duration when not specified", () => {
    vi.useFakeTimers();
    useUiStore.getState().setToast(makeToast({ duration: undefined }));
    render(<Toast toast={useUiStore.getState().toast!} />);
    act(() => {
      vi.advanceTimersByTime(7500);
    });
    expect(useUiStore.getState().toast).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(useUiStore.getState().toast).toBeNull();
  });

  it("dismisses when the close button is clicked", () => {
    vi.useFakeTimers();
    useUiStore.getState().setToast(makeToast());
    render(<Toast toast={useUiStore.getState().toast!} />);
    fireEvent.click(screen.getByLabelText("Dismiss"));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(useUiStore.getState().toast).toBeNull();
  });

  it.each([
    [undefined, "text-(--color-success)"],
    ["error" as const, "text-(--color-error)"],
  ])("colors the icon for the %s variant", (variant, color) => {
    render(<Toast toast={makeToast({ variant })} />);
    expect(screen.getByTestId("toast").querySelector("svg")).toHaveClass(color);
  });
});
