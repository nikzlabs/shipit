

import { afterEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PresentInlineCard } from "./PresentInlineCard.js";
import { usePresentStore } from "../stores/present-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { usePreviewStore } from "../stores/preview-store.js";
import { ShipitPointerSessionProvider } from "./message-markdown.js";
import type { PresentInlineCard as PresentInlineCardData } from "../../server/shared/types.js";

const PRESENT_ID = "pres_abc";

function card(over: Partial<PresentInlineCardData> = {}): PresentInlineCardData {
  return {
    presentId: PRESENT_ID,
    filePath: "/persist/chart.html",
    mimeType: "text/html",
    title: "Latency chart",
    createdAt: "2026-08-22T00:00:00.000Z",
    ...over,
  };
}

function seedArtifact(over: Partial<PresentInlineCardData> = {}, content?: string) {
  const c = card(over);
  usePresentStore.setState({
    presentations: [
      {
        presentId: c.presentId,
        mimeType: c.mimeType,
        filePath: c.filePath,
        createdAt: c.createdAt,
        inline: true,
        ...(c.title !== undefined ? { title: c.title } : {}),
        ...(content !== undefined ? { content } : {}),
      },
    ],
    activePresentIndex: 0,
  });
  return c;
}

afterEach(() => {
  cleanup();
  usePresentStore.getState().reset();
  usePreviewStore.setState({ services: [], previewLinkIntent: null, selectedPort: null });
  useUiStore.setState({ toast: null });
  vi.restoreAllMocks();
});

describe("PresentInlineCard", () => {
  it("shows the title and the presented path in its header", () => {
    render(<PresentInlineCard card={seedArtifact({}, "<h1>hi</h1>")} />);
    expect(screen.getByText("Latency chart")).toBeTruthy();
    expect(screen.getByText("/persist/chart.html")).toBeTruthy();
  });

  it("falls back to the file's name when the artifact has no title", () => {
    const c = seedArtifact({ title: undefined, filePath: "/persist/deep/graph.html" }, "<p/>");
    render(<PresentInlineCard card={c} />);
    expect(screen.getByText("graph.html")).toBeTruthy();
  });

  it("renders HTML in a sandboxed frame with no same-origin access", () => {
    render(<PresentInlineCard card={seedArtifact({}, "<h1>chart</h1>")} />);
    const frame = document.querySelector("iframe");
    expect(frame).toBeTruthy();
    // The whole security posture of a rendered artifact: scripts run, nothing else.
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame?.getAttribute("srcdoc")).toContain("chart");
  });

  it("renders an image artifact as an img, not a frame", () => {
    const c = seedArtifact(
      { mimeType: "image/png", filePath: "/persist/shot.png" },
      "data:image/png;base64,AAAA",
    );
    render(<PresentInlineCard card={c} />);
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("img").getAttribute("src")).toBe("data:image/png;base64,AAAA");
  });

  it("renders markdown as text in ShipIt's own DOM", () => {
    const c = seedArtifact({ mimeType: "text/markdown", filePath: "/persist/notes.md" }, "# Findings");
    render(<PresentInlineCard card={c} />);
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.getByText("Findings")).toBeTruthy();
  });

  it("says so when the artifact is no longer available", () => {

    render(<PresentInlineCard card={card()} />);
    expect(screen.getByText(/no longer available/i)).toBeTruthy();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("waits on the bytes rather than rendering an empty frame", () => {
    render(<PresentInlineCard card={seedArtifact()} />);
    expect(screen.getByText(/loading artifact/i)).toBeTruthy();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("re-renders when the artifact is re-presented under it", () => {
    render(<PresentInlineCard card={seedArtifact({}, "<h1>v1</h1>")} />);
    expect(document.querySelector("iframe")?.getAttribute("srcdoc")).toContain("v1");

    act(() => usePresentStore.getState().setContent(PRESENT_ID, "<h1>v2</h1>"));
    expect(document.querySelector("iframe")?.getAttribute("srcdoc")).toContain("v2");
  });

  it("fetches the bytes for an artifact that has none cached", async () => {
    useSessionStore.setState({ sessionId: "s1" });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ content: "<h1>fetched</h1>" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<PresentInlineCard card={seedArtifact()} />);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/sessions/s1/present/${PRESENT_ID}/content`);
    await vi.waitFor(() =>
      expect(document.querySelector("iframe")?.getAttribute("srcdoc")).toContain("fetched"),
    );
  });

  describe("when the file cannot be read", () => {
    function answerContent(status: number, body: object) {
      useSessionStore.setState({ sessionId: "s1" });
      const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify(body), { status }));
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }
    const gone = { error: "Presentation file is no longer on disk", code: "artifact_gone" };
    const settle = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });

    it("says that the artifact is no longer available, and asks once", async () => {
      const fetchMock = answerContent(404, gone);
      render(<PresentInlineCard card={seedArtifact()} />);
      expect(await screen.findByText(/no longer available/i)).toBeTruthy();
      expect(screen.queryByText(/loading artifact/i)).toBeNull();
      await settle();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("tells every card of the same artifact that shares the request", async () => {
      const fetchMock = answerContent(404, gone);
      const c = seedArtifact();
      render(<><PresentInlineCard card={c} /><PresentInlineCard card={c} /></>);
      await settle();
      expect(screen.getAllByText(/no longer available/i)).toHaveLength(2);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("shows a re-presented file again", async () => {
      answerContent(404, gone);
      render(<PresentInlineCard card={seedArtifact()} />);
      await screen.findByText(/no longer available/i);

      answerContent(200, { content: "<h1>back</h1>" });
      const { content: _content, ...entry } = usePresentStore.getState().presentations[0]!;
      act(() => usePresentStore.getState().addOrReplace({ ...entry, createdAt: "2026-08-23T00:00:00.000Z" }));
      await vi.waitFor(() =>
        expect(document.querySelector("iframe")?.getAttribute("srcdoc")).toContain("back"));
    });

    it("ignores a late answer for an older revision", async () => {
      useSessionStore.setState({ sessionId: "s1" });
      const answers: ((res: Response) => void)[] = [];
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answers.push(resolve); })));
      render(<PresentInlineCard card={seedArtifact()} />);
      const { content: _content, ...entry } = usePresentStore.getState().presentations[0]!;
      act(() => usePresentStore.getState().addOrReplace({ ...entry, createdAt: "2026-08-23T00:00:00.000Z" }));
      expect(answers).toHaveLength(2);

      answers[1]!(new Response(JSON.stringify(gone), { status: 404 }));
      await screen.findByText(/no longer available/i);
      answers[0]!(new Response(JSON.stringify({ content: "<h1>old</h1>" })));
      await settle();
      expect(screen.getByText(/no longer available/i)).toBeTruthy();
      expect(document.querySelector("iframe")).toBeNull();
    });

    it("does not replace what the Present tab refreshed during the request", async () => {
      useSessionStore.setState({ sessionId: "s1" });
      let respond!: (res: Response) => void;
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; })));
      render(<PresentInlineCard card={seedArtifact()} />);
      act(() => usePresentStore.getState().setContent(PRESENT_ID, "<h1>refreshed</h1>"));
      respond(new Response(JSON.stringify({ content: "<h1>older</h1>" })));
      await settle();
      expect(document.querySelector("iframe")?.getAttribute("srcdoc")).toContain("refreshed");
    });

    it("keeps waiting on a failure that can pass", async () => {
      answerContent(404, { error: "Session is not active" });
      render(<PresentInlineCard card={seedArtifact()} />);
      await settle();
      expect(screen.getByText(/loading artifact/i)).toBeTruthy();
    });
  });

  describe("pointers the artifact itself carries (req 14)", () => {
    it("opens the Preview for a pointer the inline frame reports", () => {
      usePreviewStore.setState({
        services: [{ name: "web", status: "running", port: 5173, preview: "auto" }],
        previewLinkIntent: null,
        selectedPort: null,
      });
      useSessionStore.setState({ sessionId: "s1" });
      render(<PresentInlineCard card={seedArtifact({}, '<a href="shipit-preview://web/x">go</a>')} />);

      const frame = document.querySelector("iframe")!;
      expect(frame.getAttribute("srcdoc")).toContain("link_click");
      window.dispatchEvent(new MessageEvent("message", {
        data: { source: "shipit-preview", type: "link_click", href: "shipit-preview://web/x" },
        source: frame.contentWindow,
        origin: "null",
      }));

      expect(usePreviewStore.getState().previewLinkIntent?.targetPath).toBe("/x");
    });

    it("refuses a pointer from a card scrolled off screen", () => {
      usePreviewStore.setState({
        services: [{ name: "web", status: "running", port: 5173, preview: "auto" }],
        previewLinkIntent: null,
        selectedPort: null,
      });
      useSessionStore.setState({ sessionId: "s1" });
      // A frame can post `link_click` with no click behind it, so a card far up
      // the transcript must not be able to move the user's workspace.
      class OffScreenObserver {
        constructor(private readonly cb: IntersectionObserverCallback) {}
        observe() {
          this.cb([{ isIntersecting: false } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        }
        disconnect() { /* no-op */ }
      }
      vi.stubGlobal("IntersectionObserver", OffScreenObserver);

      render(<PresentInlineCard card={seedArtifact({}, '<a href="shipit-preview://web/x">go</a>')} />);
      const frame = document.querySelector("iframe")!;
      window.dispatchEvent(new MessageEvent("message", {
        data: { source: "shipit-preview", type: "link_click", href: "shipit-preview://web/x" },
        source: frame.contentWindow,
        origin: "null",
      }));

      expect(usePreviewStore.getState().previewLinkIntent).toBeNull();
      vi.unstubAllGlobals();
    });

    it("acts on a click from the transcript that is on screen", () => {
      usePreviewStore.setState({
        services: [{ name: "web", status: "running", port: 5173, preview: "auto" }],
        previewLinkIntent: null,
        selectedPort: null,
      });
      useSessionStore.setState({ sessionId: "s1" });
      render(
        <ShipitPointerSessionProvider value="s1">
          <PresentInlineCard card={seedArtifact({}, '<a href="shipit-preview://web/x">go</a>')} />
        </ShipitPointerSessionProvider>,
      );

      const frame = document.querySelector("iframe")!;
      window.dispatchEvent(new MessageEvent("message", {
        data: { source: "shipit-preview", type: "link_click", href: "shipit-preview://web/x" },
        source: frame.contentWindow,
        origin: "null",
      }));

      expect(usePreviewStore.getState().previewLinkIntent?.targetPath).toBe("/x");
    });

    it("refuses a click from a card belonging to another session's transcript", () => {
      usePreviewStore.setState({
        services: [{ name: "web", status: "running", port: 5173, preview: "auto" }],
        previewLinkIntent: null,
        selectedPort: null,
      });
      useSessionStore.setState({ sessionId: "s1" });
      render(
        <ShipitPointerSessionProvider value="sess-OLD">
          <PresentInlineCard card={seedArtifact({}, '<a href="shipit-preview://web/x">go</a>')} />
        </ShipitPointerSessionProvider>,
      );

      const frame = document.querySelector("iframe")!;
      window.dispatchEvent(new MessageEvent("message", {
        data: { source: "shipit-preview", type: "link_click", href: "shipit-preview://web/x" },
        source: frame.contentWindow,
        origin: "null",
      }));

      expect(usePreviewStore.getState().previewLinkIntent).toBeNull();
      expect(useUiStore.getState().toast).toBeNull();
    });

    it("makes a pointer in an inline markdown artifact clickable", () => {
      usePreviewStore.setState({
        services: [{ name: "web", status: "running", port: 5173, preview: "auto" }],
        previewLinkIntent: null,
        selectedPort: null,
      });
      useSessionStore.setState({ sessionId: "s1" });
      const c = seedArtifact(
        { mimeType: "text/markdown", filePath: "/persist/notes.md" },
        "See [run 1](shipit-preview://web/runs/1).",
      );
      render(<PresentInlineCard card={c} />);

      fireEvent.click(screen.getByRole("button", { name: "run 1" }));
      expect(usePreviewStore.getState().previewLinkIntent?.targetPath).toBe("/runs/1");
    });
  });

  it("opens the artifact in the Present tab", () => {
    usePresentStore.setState({ galleryOpen: true });
    render(<PresentInlineCard card={seedArtifact({}, "<h1>hi</h1>")} />);
    fireEvent.click(screen.getByRole("button", { name: /open/i }));
    expect(useUiStore.getState().rightTab).toBe("present");
    expect(usePresentStore.getState().activePresentIndex).toBe(0);
    expect(usePresentStore.getState().galleryOpen).toBe(false);
  });
});
