import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { useResizablePanel } from "./useResizablePanel.js";

const KEY = "panel-fraction";

function Panel() {
  const { fraction, isDragging, onMouseDown, onTouchStart, containerRef } = useResizablePanel({ storageKey: KEY });
  return (
    <div ref={containerRef}>
      <div data-testid="handle" onMouseDown={onMouseDown} onTouchStart={onTouchStart} />
      <output>{`${fraction} ${isDragging}`}</output>
    </div>
  );
}

const state = () => screen.getByRole("status").textContent;

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 100, width: 1000 } as DOMRect);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useResizablePanel", () => {
  it("follows the mouse within the limits, and stores the fraction on release", () => {
    render(<Panel />);
    fireEvent.mouseDown(screen.getByTestId("handle"));
    fireEvent.mouseMove(document, { clientX: 700 });
    expect(state()).toBe("0.6 true");
    fireEvent.mouseMove(document, { clientX: 1090 });
    expect(state()).toBe("0.75 true");
    expect(localStorage.getItem(KEY)).toBeNull();

    fireEvent.mouseUp(document);
    fireEvent.mouseMove(document, { clientX: 700 });
    expect(state()).toBe("0.75 false");
    expect(localStorage.getItem(KEY)).toBe("0.75");
  });

  it.each(["touchEnd", "touchCancel"] as const)("follows one finger and stores the fraction on %s", (end) => {
    render(<Panel />);
    fireEvent.touchStart(screen.getByTestId("handle"), { touches: [{ clientX: 600 }] });
    fireEvent.touchMove(document, { touches: [{ clientX: 500 }] });
    expect(state()).toBe("0.4 true");
    fireEvent.touchMove(document, { touches: [{ clientX: 700 }, { clientX: 800 }] });
    expect(state()).toBe("0.4 true");

    fireEvent(document, createEvent[end](document));
    fireEvent.touchMove(document, { touches: [{ clientX: 700 }] });
    expect(state()).toBe("0.4 false");
    expect(localStorage.getItem(KEY)).toBe("0.4");
  });

  it("ignores a drag that starts with two fingers", () => {
    render(<Panel />);
    fireEvent.touchStart(screen.getByTestId("handle"), { touches: [{ clientX: 600 }, { clientX: 700 }] });
    fireEvent.touchMove(document, { touches: [{ clientX: 500 }] });
    expect(state()).toBe("0.5 false");
  });
});
