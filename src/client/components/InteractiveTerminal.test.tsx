import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { render, cleanup } from "@testing-library/react";
import { createRef, type ComponentProps } from "react";

const terminalInstances: {
  write: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  loadAddon: ReturnType<typeof vi.fn>;
  open: ReturnType<typeof vi.fn>;
  onData: ReturnType<typeof vi.fn>;
  cols: number;
  rows: number;
}[] = [];

const fitInstances: {
  fit: ReturnType<typeof vi.fn>;
}[] = [];

vi.mock("@xterm/xterm", () => {
  class MockTerminal {
    write = vi.fn();
    dispose = vi.fn();
    loadAddon = vi.fn();
    open = vi.fn();
    onData = vi.fn();
    cols = 80;
    rows = 24;
    constructor() {
      terminalInstances.push(this);
    }
  }
  return { Terminal: MockTerminal };
});

vi.mock("@xterm/addon-fit", () => {
  class MockFitAddon {
    fit = vi.fn();
    constructor() {
      fitInstances.push(this);
    }
  }
  return { FitAddon: MockFitAddon };
});

vi.mock("@xterm/addon-web-links", () => {
  class MockWebLinksAddon {
    activate = vi.fn();
  }
  return { WebLinksAddon: MockWebLinksAddon };
});

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

const observerInstances: {
  observe: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  callback: () => void;
}[] = [];

vi.stubGlobal("ResizeObserver", class MockResizeObserver {
  observe = vi.fn();
  disconnect = vi.fn();
  unobserve = vi.fn();
  callback: () => void;
  constructor(cb: () => void) {
    this.callback = cb;
    observerInstances.push(this);
  }
});

beforeEach(() => {
  terminalInstances.length = 0;
  fitInstances.length = 0;
  observerInstances.length = 0;
});

afterEach(cleanup);

import { InteractiveTerminal, type InteractiveTerminalHandle } from "./InteractiveTerminal.js";

function renderTerminal(props: Pick<ComponentProps<typeof InteractiveTerminal>, "ref"> = {}) {
  const onStart = vi.fn();
  const onInput = vi.fn();
  const onResize = vi.fn();
  const { unmount } = render(
    <InteractiveTerminal onStart={onStart} onInput={onInput} onResize={onResize} {...props} />,
  );
  return { onStart, onInput, onResize, unmount };
}

describe("InteractiveTerminal", () => {
  it("mounts and calls onStart", () => {
    const { onStart } = renderTerminal();

    expect(onStart).toHaveBeenCalledOnce();
  });

  it("creates an xterm Terminal and opens it", () => {
    renderTerminal();

    expect(terminalInstances).toHaveLength(1);
    expect(terminalInstances[0].open).toHaveBeenCalledOnce();
    expect(terminalInstances[0].loadAddon).toHaveBeenCalledTimes(2);
  });

  it("writes received data to terminal instance via ref", () => {
    const ref = createRef<InteractiveTerminalHandle>();

    renderTerminal({ ref });

    ref.current?.write("hello from server");
    expect(terminalInstances[0].write).toHaveBeenCalledWith("hello from server");
  });

  it("user input triggers onInput callback", () => {
    const { onInput } = renderTerminal();

    const term = terminalInstances[0];
    expect(term.onData).toHaveBeenCalledOnce();
    const dataHandler = term.onData.mock.calls[0][0];
    dataHandler("user typed this");

    expect(onInput).toHaveBeenCalledWith("user typed this");
  });

  it("sets up ResizeObserver on the container", () => {
    renderTerminal();

    expect(observerInstances).toHaveLength(1);
    expect(observerInstances[0].observe).toHaveBeenCalledOnce();
  });

  it("cleans up terminal and observer on unmount", () => {
    const { unmount } = renderTerminal();

    const term = terminalInstances[0];
    const observer = observerInstances[0];

    unmount();

    expect(term.dispose).toHaveBeenCalledOnce();
    expect(observer.disconnect).toHaveBeenCalledOnce();
  });

  it("calls onStart with initial cols and rows", () => {
    const { onStart } = renderTerminal();

    expect(onStart).toHaveBeenCalledWith(80, 24);
  });

  it("debounces resize observer callbacks", async () => {
    vi.useFakeTimers();

    const { onResize } = renderTerminal();

    const observer = observerInstances[0];

    observer.callback();
    observer.callback();
    observer.callback();

    expect(onResize).not.toHaveBeenCalled();

    vi.advanceTimersByTime(150);

    expect(onResize).toHaveBeenCalledOnce();

    vi.useRealTimers();
  });
});
