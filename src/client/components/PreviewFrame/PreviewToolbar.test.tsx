import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/react";
import { PreviewToolbar } from "./PreviewToolbar.js";

vi.stubGlobal("ResizeObserver", class {
  observe() {}
  unobserve() {}
  disconnect() {}
});

afterEach(cleanup);

const baseProps = {
  isRunning: true,
  showSelector: true,
  portSelectorOpen: false,
  setPortSelectorOpen: vi.fn(),
  activeStatus: "running",
  portLabel: "requirements",
  allPorts: [{ port: 5173, label: "requirements", status: "running" as const }],
  activePort: 5173,
  onSelectPort: vi.fn(),
  hostedPreviews: [],
  activeHosted: null,
  canLeaveHosted: false,
  onSelectHosted: vi.fn(),
  deviceFrameActive: false,
  deviceWidth: 390,
  deviceHeight: 844,
  deviceScale: 1,
  deviceScalePercent: 100,
  freeformPanelSize: null,
  hasErrors: false,
  errorCount: 0,
  errorPanelOpen: false,
  setErrorPanelOpen: vi.fn(),
  onRefresh: vi.fn(),
  onBack: vi.fn(),
  onHome: vi.fn(),
  activeSlotUrl: "http://a--5173.localhost/requirements",
  previewPath: "/requirements?focus=7",
  previewFullUrl: "http://a--5173.localhost/requirements?focus=7",
  cookieSafeUrl: null,
  maximized: false,
  onToggleMaximized: vi.fn(),
};

function toolbar(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>(".group\\/ptb");
  if (!el) throw new Error("toolbar root (group/ptb) not found");
  return el;
}

function classOf(el: Element): string {

  return el.getAttribute("class") ?? "";
}

/** Text labels that no hide class covers; such a label keeps the bar overflowing after every collapse stage. */
function unladderedLabels(root: HTMLElement): string[] {
  const orphans: string[] = [];
  const walk = (node: Node, covered: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent?.trim() ?? "";

      if (text && text !== "|" && !/^\d+$/.test(text) && !covered) orphans.push(text);
      return;
    }
    if (!(node instanceof Element)) return;

    if (node.hasAttribute("data-preview-address")) return;
    const hides = classOf(node).includes("group-data-[hide-");
    node.childNodes.forEach((child) => walk(child, covered || hides));
  };
  walk(root, false);
  return orphans;
}

describe("PreviewToolbar collapse wiring", () => {
  it("starts fully expanded", () => {
    const { container } = render(<PreviewToolbar {...baseProps} />);
    const bar = toolbar(container);
    expect(bar.dataset.hideViewport).toBe("false");
    expect(bar.dataset.hideAutofix).toBe("false");
    expect(bar.dataset.hideService).toBe("false");
  });

  it("leaves no label outside the collapse ladder", () => {
    const { container } = render(<PreviewToolbar {...baseProps} />);
    expect(unladderedLabels(toolbar(container))).toEqual([]);
  });

  it("leaves no label outside the ladder without the port dropdown either", () => {

    const { container } = render(<PreviewToolbar {...baseProps} showSelector={false} />);
    expect(unladderedLabels(toolbar(container))).toEqual([]);
  });

  it("leaves no label outside the ladder while errors are showing", () => {
    const { container } = render(
      <PreviewToolbar {...baseProps} hasErrors errorCount={3} />,
    );
    expect(unladderedLabels(toolbar(container))).toEqual([]);
  });

  it("hides each label at its own stage, cumulatively", () => {
    const { container } = render(<PreviewToolbar {...baseProps} />);
    const bar = toolbar(container);
    const hidden = () =>
      Array.from(bar.querySelectorAll("*"))
        .filter((el) => {
          const flag = /group-data-\[(hide-[a-z]+)=true\]/.exec(classOf(el))?.[1];
          if (!flag) return false;
          const key = flag.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
          return bar.dataset[key] === "true";
        })
        .map((el) => el.textContent?.trim())
        .filter(Boolean);

    expect(hidden()).toEqual([]);
    bar.dataset.hideViewport = "true";
    expect(hidden()).toContain("Responsive");
    bar.dataset.hideAutofix = "true";
    expect(hidden()).toContain("Auto-fix");
    bar.dataset.hideService = "true";
    expect(hidden()).toContain("requirements");
  });

  it("keeps the auto-fix checkbox named once its label is hidden", () => {
    const { container } = render(<PreviewToolbar {...baseProps} />);
    toolbar(container).dataset.hideAutofix = "true";
    expect(screen.getByRole("checkbox", { name: "Auto-fix" })).toBeInTheDocument();
  });

  it("keeps the service name reachable from the trigger's tooltip", () => {
    const { container } = render(<PreviewToolbar {...baseProps} />);
    toolbar(container).dataset.hideService = "true";
    const trigger = screen.getByLabelText("Select preview port");
    expect(trigger).toHaveAttribute("title", "Preview: requirements");
  });

  it("keeps the copy button inside the address region", () => {
    const { container } = render(<PreviewToolbar {...baseProps} />);
    const address = container.querySelector("[data-preview-address]");
    expect(address).toBeInTheDocument();
    const region = address!.closest("button")!.parentElement!;
    expect(region.className).toContain("min-w-7");
    expect(within(region).getByRole("button")).toHaveAccessibleName(/Copy preview URL/);
  });
});

describe("PreviewToolbar maximize button", () => {
  it("toggles through the callback", () => {
    const onToggleMaximized = vi.fn();
    render(<PreviewToolbar {...baseProps} onToggleMaximized={onToggleMaximized} />);
    fireEvent.click(screen.getByRole("button", { name: "Maximize preview" }));
    expect(onToggleMaximized).toHaveBeenCalledTimes(1);
  });

  it("offers restore while maximized", () => {
    render(<PreviewToolbar {...baseProps} maximized />);
    expect(screen.getByRole("button", { name: "Restore preview" })).toHaveAttribute("title", "Restore preview (Esc)");
    expect(screen.queryByRole("button", { name: "Maximize preview" })).not.toBeInTheDocument();
  });
});

describe("PreviewToolbar cookie notice", () => {
  it("is absent when the pane keeps cookies", () => {
    render(<PreviewToolbar {...baseProps} />);
    expect(screen.queryByRole("button", { name: "Cookies do not work in this pane" })).toBeNull();
  });

  it("offers the new tab and ShipIt's same-site address", () => {
    render(<PreviewToolbar {...baseProps} cookieSafeUrl="http://100-64-1-2.sslip.io/session/abc" />);
    fireEvent.click(screen.getByRole("button", { name: "Cookies do not work in this pane" }));
    expect(screen.getByRole("link", { name: "open the preview in a new tab" }))
      .toHaveAttribute("href", baseProps.previewFullUrl);
    expect(screen.getByRole("link", { name: "open ShipIt at 100-64-1-2.sslip.io" }))
      .toHaveAttribute("href", "http://100-64-1-2.sslip.io/session/abc");
  });

  it("takes the new-tab button's place only in a fully collapsed bar", () => {
    const hidden = "group-data-[hide-service=true]/ptb:hidden";
    const { rerender } = render(<PreviewToolbar {...baseProps} />);
    expect(classOf(screen.getByRole("link", { name: "Open preview in new tab" }))).not.toContain(hidden);
    rerender(<PreviewToolbar {...baseProps} cookieSafeUrl="http://100-64-1-2.sslip.io/" />);
    expect(classOf(screen.getByRole("link", { name: "Open preview in new tab" }))).toContain(hidden);
  });
});
