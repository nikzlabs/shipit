import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { PreviewFrame, type PreviewStatus } from "../PreviewFrame.js";
import { usePreviewStore } from "../../stores/preview-store.js";
import type { PreviewError } from "../../hooks/usePreviewErrors.js";
import { openShipitLinkHref } from "../../utils/open-shipit-link.js";

vi.mock("../../utils/open-shipit-link.js", () => ({ openShipitLinkHref: vi.fn() }));

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response()));
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  vi.mocked(openShipitLinkHref).mockClear();
  usePreviewStore.getState().reset();
  usePreviewStore.getState().clearPreviewPaths();
});

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
});

const defaultProps = {
  detectedPorts: [] as number[],
  selectedPort: null as number | null,
  onSelectPort: vi.fn(),
  errors: [] as PreviewError[],
  onSendErrors: vi.fn(),
  onClearErrors: vi.fn(),
};

/**
 * A click on a `shipit-preview://` link in the previewed page
 * (docs/258-agent-authored-links req 16). A page can post this without a
 * click, so the checks live on this side.
 */
describe("preview link clicks", () => {
  const preview: PreviewStatus = { running: true, port: 5173, url: "http://localhost:5173", source: "detected" };
  const ORIGIN = "http://localhost:5173";
  const HREF = "shipit-preview://game/dev/gallery.html?show=models";

  async function renderFrame(paneVisible = true) {
    render(<PreviewFrame preview={preview} sessionId="s1" paneVisible={paneVisible} {...defaultProps} />);
    return (await screen.findByTitle("Live Preview")) as HTMLIFrameElement;
  }

  const post = (init: MessageEventInit, href: unknown = HREF) =>
    window.dispatchEvent(new MessageEvent("message", {
      data: { source: "shipit-preview", type: "link_click", href },
      ...init,
    }));

  it("opens a preview link from the active slot's own window", async () => {
    const iframe = await renderFrame();

    post({ source: iframe.contentWindow, origin: ORIGIN });

    expect(openShipitLinkHref).toHaveBeenCalledWith(HREF);
  });

  it("ignores a click from a window that is not a slot", async () => {
    await renderFrame();

    post({ source: window, origin: ORIGIN });

    expect(openShipitLinkHref).not.toHaveBeenCalled();
  });

  it("ignores a click whose origin is not the slot's", async () => {
    const iframe = await renderFrame();

    post({ source: iframe.contentWindow, origin: "http://evil.example" });

    expect(openShipitLinkHref).not.toHaveBeenCalled();
  });

  it("ignores a click while the pane is not visible", async () => {
    const iframe = await renderFrame(false);

    post({ source: iframe.contentWindow, origin: ORIGIN });

    expect(openShipitLinkHref).not.toHaveBeenCalled();
  });

  it("ignores a present link", async () => {
    const iframe = await renderFrame();

    post({ source: iframe.contentWindow, origin: ORIGIN }, "shipit-present:/persist/plan.md");

    expect(openShipitLinkHref).not.toHaveBeenCalled();
  });
});
