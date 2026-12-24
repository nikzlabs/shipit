import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { CopyButton } from "./copy-button.js";

function stubClipboard(impl: () => Promise<void> = () => Promise.resolve()) {
  const writeText = vi.fn(impl);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("CopyButton", () => {
  it("renders the idle label and a Copy affordance", () => {
    stubClipboard();
    render(<CopyButton text="hello" />);
    const btn = screen.getByRole("button");
    expect(btn).toHaveTextContent("Copy");
    expect(btn).toHaveAttribute("aria-label", "Copy");
  });

  it("writes the text to the clipboard and shows the copied state on click", async () => {
    const writeText = stubClipboard();
    render(<CopyButton text="payload-123" />);

    fireEvent.click(screen.getByRole("button"));
    await flush();

    expect(writeText).toHaveBeenCalledWith("payload-123");
    expect(screen.getByText("Copied")).toBeInTheDocument();
  });

  it("does not take focus on press, so a row that unfolds on focus cannot move it before the click", () => {
    stubClipboard();
    render(<CopyButton text="hello" />);
    expect(fireEvent.mouseDown(screen.getByRole("button"))).toBe(false);
  });

  it("computes the text lazily when passed a function", async () => {
    const writeText = stubClipboard();
    let counter = 0;
    render(<CopyButton text={() => `v${(counter += 1)}`} />);

    fireEvent.click(screen.getByRole("button"));
    await flush();

    expect(writeText).toHaveBeenCalledWith("v1");
  });

  it("reverts to the idle label after the timeout elapses", async () => {
    vi.useFakeTimers();
    stubClipboard();
    render(<CopyButton text="hello" timeout={1500} />);

    fireEvent.click(screen.getByRole("button"));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Copied")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.getByText("Copy")).toBeInTheDocument();
    expect(screen.queryByText("Copied")).not.toBeInTheDocument();
  });

  it("keeps the idle label when no copy path works", async () => {
    stubClipboard(() => Promise.reject(new Error("denied")));
    render(<CopyButton text="hello" />);

    fireEvent.click(screen.getByRole("button"));
    await flush();

    expect(screen.getByText("Copy")).toBeInTheDocument();
    expect(screen.queryByText("Copied")).not.toBeInTheDocument();
  });

  it("copies on a plain-HTTP origin, where the Clipboard API does not exist", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const selectedAtCopy: string[] = [];
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: () => {
        selectedAtCopy.push(document.getSelection()?.toString() ?? "");
        return true;
      },
    });

    try {
      render(<CopyButton text={"npm run dev\n"} />);
      fireEvent.click(screen.getByRole("button"));
      await flush();

      expect(selectedAtCopy).toEqual(["npm run dev\n"]);
      expect(screen.getByText("Copied")).toBeInTheDocument();
    } finally {
      Reflect.deleteProperty(document, "execCommand");
    }
  });
});
