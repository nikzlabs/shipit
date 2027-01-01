import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useFileStore } from "../../stores/file-store.js";
import { useSessionStore } from "../../stores/session-store.js";
import { FileContentView } from "./FileContentView.js";
import { svgToMarkup } from "./RenderedFrame.js";
import { AGENT_INTERFACE_SDK_MARKER } from "../../../server/shared/agent-interface-sdk/bootstrap.js";

const revealLineInCenter = vi.hoisted(() => vi.fn());

vi.mock("monaco-editor", () => ({
  Range: vi.fn(),
  editor: {
    create: () => ({
      dispose: vi.fn(),
      onMouseDown: () => ({ dispose: vi.fn() }),
      onMouseMove: () => ({ dispose: vi.fn() }),
      onMouseLeave: () => ({ dispose: vi.fn() }),
      onDidScrollChange: () => ({ dispose: vi.fn() }),
      onDidLayoutChange: () => ({ dispose: vi.fn() }),
      getLayoutInfo: () => ({ contentWidth: 800 }),
      getScrollLeft: () => 0,
      updateOptions: vi.fn(),
      changeViewZones: vi.fn(),
      revealLineInCenter,
      setPosition: vi.fn(),
      createDecorationsCollection: () => ({ clear: vi.fn() }),
      getModel: () => ({ getLineCount: () => 50 }),
    }),
  },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const base = {
  sessionId: "",
  reviewable: false,
  markdownComments: [],
  codeComments: [],
};

describe("FileContentView dispatch", () => {
  it("renders markdown via MarkdownSelectionComments (heading text)", () => {
    render(
      <FileContentView {...base} filePath="docs/x.md" content="# Hello World" kind="markdown" viewMode="rendered" />,
    );
    expect(screen.getByText("Hello World")).toBeInTheDocument();
  });

  it("lists comments that were made on the source of a markdown file", () => {
    render(
      <FileContentView
        {...base}
        codeComments={[{ id: "c1", kind: "line", line: 3, text: "From the source view" }]}
        filePath="/tmp/plan.txt" content="# Plan" kind="markdown" viewMode="rendered"
      />,
    );
    expect(screen.getByText("From the source view")).toBeInTheDocument();
  });

  it("renders an image", () => {
    render(
      <FileContentView {...base} filePath="a/b.png" content="data:image/png;base64,abc" kind="image" viewMode="rendered" />,
    );
    const img = screen.getByAltText("a/b.png");
    expect(img.getAttribute("src")).toBe("data:image/png;base64,abc");
  });

  it("renders the binary placeholder", () => {
    render(
      <FileContentView {...base} filePath="a.bin" content="" kind="binary" viewMode="rendered" />,
    );
    expect(screen.getByText("Binary file — cannot display.")).toBeInTheDocument();
  });

  it("renders HTML in a sandboxed frame with an injected CSP", () => {
    render(
      <FileContentView {...base} filePath="m.html" content="<h1>Hi</h1>" kind="html" viewMode="rendered" />,
    );
    const iframe = screen.getByTitle("Rendered content");
    expect(iframe).toHaveAttribute("sandbox", "allow-scripts allow-forms");
    const srcdoc = iframe.getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain("<h1>Hi</h1>");
    expect(srcdoc).toContain("connect-src 'none'");
    expect(srcdoc).toContain("form-action 'none'");
    expect(srcdoc).not.toContain(AGENT_INTERFACE_SDK_MARKER);
  });

  it("injects the Agent Interface SDK only when the Present surface opts in", () => {
    render(
      <FileContentView
        {...base}
        filePath="m.html"
        content="<h1>Hi</h1>"
        kind="html"
        viewMode="rendered"
        agentInterfaceFrameRef={() => { /* test ref */ }}
      />,
    );
    const srcdoc = screen.getByTitle("Rendered content").getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain(AGENT_INTERFACE_SDK_MARKER);
    expect(srcdoc).toContain("connect-src 'none'");
  });

  it("keeps ShipIt pointers inert in a repo file, and live in a presented one (req 14)", () => {
    const md = "See [run 1](shipit-preview://web/runs/1).";
    render(<FileContentView {...base} filePath="docs/x.md" content={md} kind="markdown" viewMode="rendered" />);
    // The file-preview dialog renders repository text, which ShipIt did not
    // author — a pointer there could start a Compose service on click.
    expect(screen.queryByRole("button", { name: "run 1" })).toBeNull();
    expect(screen.getByText("run 1")).toBeInTheDocument();

    cleanup();
    render(
      <FileContentView {...base} filePath="/persist/x.md" content={md} kind="markdown" viewMode="rendered" shipitLinks />,
    );
    expect(screen.getByRole("button", { name: "run 1" })).toBeInTheDocument();
  });

  it("shows the Monaco mount when HTML is toggled to source", () => {
    render(
      <FileContentView {...base} filePath="m.html" content="<h1>Hi</h1>" kind="html" viewMode="source" />,
    );
    expect(screen.queryByTitle("Rendered content")).toBeNull();
    expect(document.querySelector(".h-full.w-full")).not.toBeNull();
  });

  it.each(["html", "svg"] as const)("opens the source of an %s file at the linked line", async (kind) => {
    revealLineInCenter.mockClear();
    render(
      <FileContentView {...base} filePath={`m.${kind}`} content="<svg></svg>" kind={kind} viewMode="source" revealLine={42} />,
    );
    await vi.waitFor(() => expect(revealLineInCenter).toHaveBeenCalledWith(42));
  });

  it("decodes a base64 data-URI SVG into raw markup for the rendered frame", () => {
    const dataUri = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
    render(
      <FileContentView {...base} filePath="i.svg" content={dataUri} kind="svg" viewMode="rendered" />,
    );
    const srcdoc = screen.getByTitle("Rendered content").getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain("<svg></svg>");
    expect(srcdoc).not.toContain("data:image/svg+xml");
  });
});

describe("svgToMarkup", () => {
  it("returns raw markup unchanged", () => {
    expect(svgToMarkup("<svg/>")).toBe("<svg/>");
  });
  it("decodes a base64 data URI", () => {
    expect(svgToMarkup("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBe("<svg></svg>");
  });
  it("decodes a url-encoded data URI", () => {
    expect(svgToMarkup("data:image/svg+xml,%3Csvg%3E%3C%2Fsvg%3E")).toBe("<svg></svg>");
  });
});

describe("FileContentView markdown links", () => {
  it("fetches a sibling doc linked as b.md from the document's own folder", async () => {
    useSessionStore.setState({ sessionId: "sess-1" });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ content: "# B" }) });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <FileContentView {...base} filePath="docs/some-folder/a.md" content="[B](b.md)" kind="markdown" viewMode="rendered" />,
    );
    await userEvent.click(screen.getByText("B"));

    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/sess-1/docs/docs/some-folder/b.md");
    await vi.waitFor(() => expect(useFileStore.getState().previewContent).toBe("# B"));
    expect(useFileStore.getState().previewFile).toBe("docs/some-folder/b.md");
  });
});
