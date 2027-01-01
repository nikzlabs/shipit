import { afterEach, describe, it, expect, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  PresentPane,
  mimeTypeToExtension,
  suggestDownloadName,
  presentationToBlob,
} from "./PresentPane.js";
import { usePresentStore } from "../stores/present-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { usePreviewStore } from "../stores/preview-store.js";

vi.mock("monaco-editor", () => ({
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
      createDecorationsCollection: vi.fn(),
      getModel: () => ({ getLineCount: () => 1 }),
    }),
  },
}));

function meta(over: { presentId: string; title?: string; filePath?: string; mimeType?: string }) {
  return {
    presentId: over.presentId,
    mimeType: over.mimeType ?? "text/html",
    filePath: over.filePath ?? `/tmp/${over.presentId}.html`,
    createdAt: "2026-05-31T00:00:00.000Z",
    ...(over.title !== undefined ? { title: over.title } : {}),
  };
}

function seedPresentations() {
  usePresentStore.getState().hydrate([
    meta({ presentId: "pres_one", title: "One", filePath: "/tmp/one.html" }),
    meta({ presentId: "pres_two", title: "Two", filePath: "/tmp/two.html" }),
  ]);
}

function mockContentFetch(bytes: Record<string, string>, mimeType = "text/html") {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : input.toString();
    const id = /\/present\/([^/]+)\/content$/.exec(url)?.[1];
    const content = id ? bytes[id] : undefined;
    if (content === undefined) {
      return Promise.resolve({
        ok: false,
        status: 404,
        json: async () => ({ error: "Presentation not found" }),
      } as unknown as Response);
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({ content, mimeType }),
    } as unknown as Response);
  });
}

/** Holds every content request open until the test answers it, in the order they were made. */
function mockDeferredContentFetch(): ((content: string) => void)[] {
  const replies: ((content: string) => void)[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => new Promise<Response>((resolve) => {
    if (!(input as string).endsWith("/content")) return;
    replies.push((content) => resolve({
      ok: true,
      status: 200,
      json: async () => ({ content, mimeType: "text/html" }),
    } as unknown as Response));
  }));
  return replies;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  usePresentStore.getState().reset();
  useSessionStore.getState().setSessionId(undefined);
  useUiStore.setState({ toast: null });
});

describe("PresentPane", () => {
  it("renders the empty state when there are no presentations", () => {
    render(<PresentPane isActiveTab />);
    expect(screen.getByText(/Nothing to present yet/)).toBeInTheDocument();
  });

  it("lazily fetches the active artifact and renders it sandboxed", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    mockContentFetch({ pres_one: "<h1>One</h1>" });
    usePresentStore.getState().hydrate([meta({ presentId: "pres_one", title: "One" })]);

    render(<PresentPane isActiveTab />);

    expect(screen.getByText("One")).toBeInTheDocument();
    const iframe = await screen.findByTitle("Rendered content");
    expect(iframe).toHaveAttribute("sandbox", "allow-scripts allow-forms");

    const srcdoc = iframe.getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain("<h1>One</h1>");
    expect(srcdoc).toContain("connect-src 'none'");
    expect(srcdoc).toContain("form-action 'none'");

    expect(usePresentStore.getState().presentations[0].content).toBe("<h1>One</h1>");
    expect(screen.queryByLabelText("Previous presentation")).toBeNull();
  });

  it("shows a fetch error and a recovery hint when content can't be loaded", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    mockContentFetch({});                 
    usePresentStore.getState().hydrate([meta({ presentId: "pres_gone", title: "Gone" })]);

    render(<PresentPane isActiveTab />);

    expect(await screen.findByText(/Presentation not found/)).toBeInTheDocument();
    expect(screen.getByText(/Ask the agent to present it again/)).toBeInTheDocument();
  });

  it("disables Download until the bytes have loaded", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    mockContentFetch({ pres_one: "<h1>One</h1>" });
    usePresentStore.getState().hydrate([meta({ presentId: "pres_one", title: "One" })]);

    render(<PresentPane isActiveTab />);

    expect(screen.getByLabelText("Download presentation")).toBeDisabled();
    await screen.findByTitle("Rendered content");
    expect(screen.getByLabelText("Download presentation")).toBeEnabled();
  });

  it("Refresh reloads the file from disk and renders the new bytes", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    const bytes: Record<string, string> = { pres_one: "<h1>Old</h1>" };
    const fetchSpy = mockContentFetch(bytes);
    usePresentStore.getState().hydrate([meta({ presentId: "pres_one", title: "One" })]);

    render(<PresentPane isActiveTab />);
    const iframe = await screen.findByTitle("Rendered content");
    expect(iframe.getAttribute("srcdoc")).toContain("<h1>Old</h1>");

    bytes.pres_one = "<h1>New</h1>";
    fireEvent.click(screen.getByLabelText("Refresh presentation from disk"));

    await vi.waitFor(() => {
      expect(screen.getByTitle("Rendered content").getAttribute("srcdoc")).toContain("<h1>New</h1>");
    });
    expect(fetchSpy.mock.calls.filter(([url]) => (url as string).endsWith("/content"))).toHaveLength(2);
    expect(usePresentStore.getState().presentations[0].content).toBe("<h1>New</h1>");
  });

  it("Refresh retries a presentation whose first load failed", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    const bytes: Record<string, string> = {};
    mockContentFetch(bytes);
    usePresentStore.getState().hydrate([meta({ presentId: "pres_one", title: "One" })]);

    render(<PresentPane isActiveTab />);
    expect(await screen.findByText(/Presentation not found/)).toBeInTheDocument();

    bytes.pres_one = "<h1>Back</h1>";
    fireEvent.click(screen.getByLabelText("Refresh presentation from disk"));

    const iframe = await screen.findByTitle("Rendered content");
    expect(iframe.getAttribute("srcdoc")).toContain("<h1>Back</h1>");
    expect(screen.queryByText(/Presentation not found/)).toBeNull();
  });

  it("a failed Refresh keeps the loaded bytes and reports the failure", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    const bytes: Record<string, string> = { pres_one: "<h1>Old</h1>" };
    mockContentFetch(bytes);
    usePresentStore.getState().hydrate([meta({ presentId: "pres_one", title: "One" })]);

    render(<PresentPane isActiveTab />);
    await screen.findByTitle("Rendered content");

    delete bytes.pres_one;
    fireEvent.click(screen.getByLabelText("Refresh presentation from disk"));

    await vi.waitFor(() => {
      expect(useUiStore.getState().toast?.message).toMatch(/Could not refresh \/tmp\/pres_one\.html — Presentation not found/);
    });
    expect(screen.getByTitle("Rendered content").getAttribute("srcdoc")).toContain("<h1>Old</h1>");
  });

  it("drops a Refresh response that a re-present overtook", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    const replies = mockDeferredContentFetch();
    usePresentStore.getState().hydrate([meta({ presentId: "pres_one", title: "One" })]);

    render(<PresentPane isActiveTab />);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    replies[0]("<h1>Old</h1>");
    await screen.findByTitle("Rendered content");

    fireEvent.click(screen.getByLabelText("Refresh presentation from disk"));
    await vi.waitFor(() => expect(replies).toHaveLength(2));

    usePresentStore.getState().addOrReplace({ ...meta({ presentId: "pres_one", title: "One" }), createdAt: "2026-06-01T00:00:00.000Z" });
    await vi.waitFor(() => expect(replies).toHaveLength(3));
    replies[2]("<h1>New</h1>");
    await vi.waitFor(() => {
      expect(screen.getByTitle("Rendered content").getAttribute("srcdoc")).toContain("<h1>New</h1>");
    });

    replies[1]("<h1>Stale</h1>");
    await flush();
    expect(usePresentStore.getState().presentations[0].content).toBe("<h1>New</h1>");
  });

  it("a re-present during the first load fetches the new revision", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    const replies = mockDeferredContentFetch();
    usePresentStore.getState().hydrate([meta({ presentId: "pres_one", title: "One" })]);

    render(<PresentPane isActiveTab />);
    await vi.waitFor(() => expect(replies).toHaveLength(1));

    usePresentStore.getState().addOrReplace({ ...meta({ presentId: "pres_one", title: "One" }), createdAt: "2026-06-01T00:00:00.000Z" });
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    replies[0]("<h1>Stale</h1>");
    replies[1]("<h1>New</h1>");

    await vi.waitFor(() => {
      expect(screen.getByTitle("Rendered content").getAttribute("srcdoc")).toContain("<h1>New</h1>");
    });
    expect(usePresentStore.getState().presentations[0].content).toBe("<h1>New</h1>");
  });

  it("an older Refresh of the same entry cannot overwrite a newer one", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    const replies = mockDeferredContentFetch();
    seedPresentations();

    render(<PresentPane isActiveTab />);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    replies[0]("<h1>One v1</h1>");
    await screen.findByTitle("Rendered content");

    fireEvent.click(screen.getByLabelText("Refresh presentation from disk"));
    await vi.waitFor(() => expect(replies).toHaveLength(2));

    fireEvent.click(screen.getByLabelText("Next presentation"));
    await vi.waitFor(() => expect(replies).toHaveLength(3));
    replies[2]("<h1>Two</h1>");
    await screen.findByTitle("Rendered content");
    fireEvent.click(screen.getByLabelText("Refresh presentation from disk"));
    await vi.waitFor(() => expect(replies).toHaveLength(4));
    fireEvent.click(screen.getByLabelText("Previous presentation"));

    fireEvent.click(screen.getByLabelText("Refresh presentation from disk"));
    await vi.waitFor(() => expect(replies).toHaveLength(5));
    replies[4]("<h1>One v3</h1>");
    await vi.waitFor(() => {
      expect(usePresentStore.getState().presentations[0].content).toBe("<h1>One v3</h1>");
    });

    replies[1]("<h1>One v2</h1>");
    await flush();
    expect(usePresentStore.getState().presentations[0].content).toBe("<h1>One v3</h1>");
  });

  it("a first load that answers after a Refresh cannot replace the refreshed bytes", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    const replies = mockDeferredContentFetch();
    usePresentStore.getState().hydrate([meta({ presentId: "pres_one", title: "One" })]);

    render(<PresentPane isActiveTab />);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    fireEvent.click(screen.getByLabelText("Refresh presentation from disk"));
    await vi.waitFor(() => expect(replies).toHaveLength(2));

    // Same tick, so the stale answer lands before React can run the effect cleanup.
    replies[1]("<h1>Current</h1>");
    replies[0]("<h1>Stale</h1>");
    await flush();
    expect(usePresentStore.getState().presentations[0].content).toBe("<h1>Current</h1>");
  });

  it("a re-present during a slow Refresh leaves Refresh usable for the new revision", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    const replies = mockDeferredContentFetch();
    usePresentStore.getState().hydrate([meta({ presentId: "pres_one", title: "One" })]);

    render(<PresentPane isActiveTab />);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    replies[0]("<h1>Old</h1>");
    await screen.findByTitle("Rendered content");

    fireEvent.click(screen.getByLabelText("Refresh presentation from disk"));
    expect(screen.getByLabelText("Refresh presentation from disk")).toBeDisabled();

    usePresentStore.getState().addOrReplace({ ...meta({ presentId: "pres_one", title: "One" }), createdAt: "2026-06-01T00:00:00.000Z" });
    await vi.waitFor(() => expect(replies).toHaveLength(3));
    replies[2]("<h1>New</h1>");
    await screen.findByTitle("Rendered content");
    expect(screen.getByLabelText("Refresh presentation from disk")).toBeEnabled();
  });

  it("returning to an entry whose load is still pending shows it when the load answers", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    const replies = mockDeferredContentFetch();
    seedPresentations();

    render(<PresentPane isActiveTab />);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    fireEvent.click(screen.getByLabelText("Next presentation"));
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    fireEvent.click(screen.getByLabelText("Previous presentation"));

    replies[0]("<h1>One</h1>");
    const iframe = await screen.findByTitle("Rendered content");
    expect(iframe.getAttribute("srcdoc")).toContain("<h1>One</h1>");
  });

  it("a Refresh still pending when the tab is left cannot overwrite one made after returning", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    const replies = mockDeferredContentFetch();
    usePresentStore.getState().hydrate([meta({ presentId: "pres_one", title: "One" })]);

    const first = render(<PresentPane isActiveTab />);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    replies[0]("<h1>v1</h1>");
    await screen.findByTitle("Rendered content");
    fireEvent.click(screen.getByLabelText("Refresh presentation from disk"));
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    first.unmount();

    render(<PresentPane isActiveTab />);
    fireEvent.click(screen.getByLabelText("Refresh presentation from disk"));
    await vi.waitFor(() => expect(replies).toHaveLength(3));
    replies[2]("<h1>v3</h1>");
    replies[1]("<h1>v2</h1>");
    await flush();
    expect(usePresentStore.getState().presentations[0].content).toBe("<h1>v3</h1>");
  });

  it("shows the full file path beneath the title in the header", () => {
    usePresentStore.getState().hydrate([
      meta({ presentId: "pres_one", title: "Landing page", filePath: "docs/mockups/landing.html" }),
    ]);

    render(<PresentPane isActiveTab />);

    expect(screen.getByText("Landing page")).toBeInTheDocument();
    expect(screen.getByText("docs/mockups/landing.html")).toBeInTheDocument();
  });

  it("falls back to the file's basename as the heading when no title is given", () => {
    usePresentStore.getState().hydrate([
      meta({ presentId: "pres_one", filePath: "/tmp/sales-chart.html" }),
    ]);

    render(<PresentPane isActiveTab />);

    expect(screen.getByText("sales-chart.html")).toBeInTheDocument();
    expect(screen.getByText("/tmp/sales-chart.html")).toBeInTheDocument();
  });

  it("navigates presentations with buttons and arrow keys", () => {
    seedPresentations();
    render(<PresentPane isActiveTab />);

    expect(screen.getByText("1/2")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Next presentation"));
    expect(screen.getByText("2/2")).toBeInTheDocument();
    expect(usePresentStore.getState().activePresentIndex).toBe(1);

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByText("1/2")).toBeInTheDocument();
    expect(usePresentStore.getState().activePresentIndex).toBe(0);
  });

  it("ignores arrow keys originating from a text field (chat-typing must not move the carousel)", () => {
    seedPresentations();
    render(<PresentPane isActiveTab />);

    fireEvent.click(screen.getByLabelText("Next presentation"));
    expect(usePresentStore.getState().activePresentIndex).toBe(1);

    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);
    fireEvent.keyDown(textarea, { key: "ArrowLeft" });
    expect(usePresentStore.getState().activePresentIndex).toBe(1);             
    textarea.remove();
  });

  it("keeps the gallery open on an Escape that a menu or dialog already handled", () => {
    seedPresentations();
    usePresentStore.getState().setGalleryOpen(true);
    render(<PresentPane isActiveTab />);
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    fireEvent(document.body, handled);
    expect(usePresentStore.getState().galleryOpen).toBe(true);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(usePresentStore.getState().galleryOpen).toBe(false);
  });

  it("toggles the thumbnail gallery from the header and closes it on tile select", () => {
    seedPresentations();
    render(<PresentPane isActiveTab />);

    fireEvent.click(screen.getByLabelText("View all presentations"));
    expect(usePresentStore.getState().galleryOpen).toBe(true);

    fireEvent.click(screen.getByLabelText("View Two"));
    expect(usePresentStore.getState().galleryOpen).toBe(false);
    expect(usePresentStore.getState().activePresentIndex).toBe(1);
  });

  it("renders a markdown thumbnail (rendered prose, not the icon placeholder)", async () => {
    useSessionStore.getState().setSessionId("sess_1");
    mockContentFetch(
      { pres_one: "# Hello heading", pres_two: "# Other" },
      "text/markdown",
    );
    usePresentStore.getState().hydrate([
      meta({ presentId: "pres_one", title: "Doc", filePath: "/tmp/one.md", mimeType: "text/markdown" }),
      meta({ presentId: "pres_two", title: "Two", filePath: "/tmp/two.md", mimeType: "text/markdown" }),
    ]);
    render(<PresentPane isActiveTab />);

    fireEvent.click(screen.getByLabelText("View all presentations"));

    expect(await screen.findByText("Hello heading")).toBeInTheDocument();
  });

  it.each([
    ["removes the shown artifact and keeps the rest", true, ["pres_two"]],
    ["keeps the artifact and says why when the removal fails", false, ["pres_one", "pres_two"]],
  ])("%s", async (_name, ok, left) => {
    useSessionStore.getState().setSessionId("sess_1");
    seedPresentations();
    usePresentStore.getState().setContent("pres_one", "1");
    usePresentStore.getState().setContent("pres_two", "2");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify(ok ? { ok: true } : { error: "no container" }), { status: ok ? 200 : 500 }));
    render(<PresentPane isActiveTab />);
    usePresentStore.getState().setActiveIndex(0);
    fireEvent.click(await screen.findByLabelText("Remove from Present tab"));

    await vi.waitFor(() => expect(screen.getByLabelText("Remove from Present tab")).toBeEnabled());
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/sess_1/present/pres_one", { method: "DELETE" });
    expect(usePresentStore.getState().presentations.map((p) => p.presentId)).toEqual(left);
    expect(useUiStore.getState().toast?.message ?? "").toContain(ok ? "" : "no container");
  });
});

it("a late removal answer keeps an artifact that was presented again", async () => {
  useSessionStore.getState().setSessionId("sess_1");
  usePresentStore.getState().hydrate([meta({ presentId: "pres_one" })]);
  usePresentStore.getState().setContent("pres_one", "1");
  let answer = () => {};
  vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => init?.method === "DELETE"
    ? new Promise((resolve) => { answer = () => resolve(new Response("{}")); })
    : Promise.resolve(new Response(JSON.stringify({ content: "2" }))));
  render(<PresentPane isActiveTab />);
  fireEvent.click(screen.getByLabelText("Remove from Present tab"));
  usePresentStore.getState().clear("pres_one");
  usePresentStore.getState().addOrReplace({ ...meta({ presentId: "pres_one" }), createdAt: "2026-05-31T00:01:00.000Z" });
  answer();
  await flush();
  expect(usePresentStore.getState().presentations).toHaveLength(1);
});

describe("mimeTypeToExtension", () => {
  it("maps known presentation mime types", () => {
    expect(mimeTypeToExtension("text/html")).toBe("html");
    expect(mimeTypeToExtension("image/svg+xml")).toBe("svg");
    expect(mimeTypeToExtension("text/markdown")).toBe("md");
    expect(mimeTypeToExtension("image/png")).toBe("png");
    expect(mimeTypeToExtension("image/jpeg")).toBe("jpg");
    expect(mimeTypeToExtension("image/gif")).toBe("gif");
  });

  it("is case-insensitive", () => {
    expect(mimeTypeToExtension("TEXT/HTML")).toBe("html");
  });

  it("falls back to txt for unknown types", () => {
    expect(mimeTypeToExtension("application/json")).toBe("txt");
  });
});

describe("suggestDownloadName", () => {
  it("slugifies the title and appends the mime extension", () => {
    expect(suggestDownloadName("Architecture Diagram", "image/svg+xml")).toBe(
      "architecture-diagram.svg",
    );
  });

  it("collapses runs of non-alphanumerics and trims edges", () => {
    expect(suggestDownloadName("  Sales Chart — v2!! ", "text/html")).toBe(
      "sales-chart-v2.html",
    );
  });

  it("falls back to 'presentation' when title is missing", () => {
    expect(suggestDownloadName(undefined, "text/markdown")).toBe("presentation.md");
  });

  it("falls back to 'presentation' when title slugifies to empty", () => {
    expect(suggestDownloadName("!!!", "image/png")).toBe("presentation.png");
  });
});

describe("presentationToBlob", () => {
  it("wraps text content in a typed blob", async () => {
    const blob = presentationToBlob("<h1>hi</h1>", "text/html");
    expect(blob.type).toBe("text/html");
    expect(await blob.text()).toBe("<h1>hi</h1>");
  });

  it("defaults empty mime types to text/plain", () => {
    const blob = presentationToBlob("plain", "");
    expect(blob.type).toBe("text/plain");
  });

  it("decodes a base64 data URI back to its bytes", async () => {

    const blob = presentationToBlob("data:image/png;base64,aGVsbG8=", "image/png");
    expect(blob.type).toBe("image/png");
    expect(await blob.text()).toBe("hello");
  });

  it("decodes a URL-encoded (non-base64) data URI", async () => {
    const blob = presentationToBlob(
      "data:image/svg+xml,%3Csvg%3E%3C%2Fsvg%3E",
      "image/svg+xml",
    );
    expect(blob.type).toBe("image/svg+xml");
    expect(await blob.text()).toBe("<svg></svg>");
  });
});

describe("PresentPane — agent-authored pointers", () => {
  const MD = "# First heading\n\nbody\n\n## Open questions?\n\nmore\n";

  async function renderMarkdownArtifact() {
    useSessionStore.getState().setSessionId("sess-1");
    usePresentStore.getState().hydrate([
      meta({ presentId: "p1", filePath: "/persist/reqs.md", mimeType: "text/markdown" }),
    ]);
    mockContentFetch({ p1: MD }, "text/markdown");
    render(<PresentPane isActiveTab />);
    await screen.findByText("Open questions?");
  }

  it("scrolls to the heading a fragment names", async () => {
    await renderMarkdownArtifact();
    const scrollIntoView = vi.fn();
    for (const h of document.querySelectorAll("h1,h2")) {
      (h as HTMLElement).scrollIntoView = scrollIntoView;
    }

    usePresentStore.getState().setLinkTarget({ presentId: "p1", fragment: "open-questions", clickId: 1 });
    await screen.findByText("Open questions?");
    await vi.waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    expect(useUiStore.getState().toast).toBeNull();
  });

  it("reports a fragment that matches no heading, naming it (req 10)", async () => {
    await renderMarkdownArtifact();
    usePresentStore.getState().setLinkTarget({ presentId: "p1", fragment: "nope", clickId: 2 });
    await vi.waitFor(() => expect(useUiStore.getState().toast?.message).toContain("nope"));
    expect(useUiStore.getState().toast?.variant).toBe("error");
  });

  it("switches out of source view — a pointer addresses the rendered artifact", async () => {
    useSessionStore.getState().setSessionId("sess-1");
    usePresentStore.getState().hydrate([meta({ presentId: "p1", filePath: "/persist/a.html" })]);
    mockContentFetch({ p1: "<h1 id='top'>Hi</h1>" });
    render(<PresentPane isActiveTab />);
    await screen.findByTitle("Rendered content");

    fireEvent.click(screen.getByRole("button", { name: /source/i }));
    expect(screen.queryByTitle("Rendered content")).toBeNull();

    usePresentStore.getState().setLinkTarget({ presentId: "p1", fragment: "top", clickId: 4 });

    await screen.findByTitle("Rendered content");
  });
});

describe("PresentPane — pointers the artifact itself carries (req 14)", () => {
  function seedWebService() {
    usePreviewStore.setState({
      services: [{ name: "web", status: "running", port: 5173, preview: "auto" }],
      previewLinkIntent: null,
      selectedPort: null,
    });
  }

  function fromFrame(href: unknown) {
    const iframe = screen.getByTitle("Rendered content") as HTMLIFrameElement;
    window.dispatchEvent(new MessageEvent("message", {
      data: { source: "shipit-preview", type: "link_click", href },
      source: iframe.contentWindow,
      origin: "null",
    }));
  }

  async function renderHtmlArtifact(content = '<a href="shipit-preview://web/runs/1">go</a>') {
    useSessionStore.getState().setSessionId("sess-1");
    usePresentStore.getState().hydrate([meta({ presentId: "p1", filePath: "/persist/a.html" })]);
    mockContentFetch({ p1: content });
    render(<PresentPane isActiveTab />);
    await screen.findByTitle("Rendered content");
  }

  it("injects the interceptor into a presented artifact", async () => {
    await renderHtmlArtifact();
    expect(screen.getByTitle("Rendered content").getAttribute("srcdoc")).toContain("link_click");
  });

  it("opens the Preview for a pointer the artifact reports", async () => {
    seedWebService();
    await renderHtmlArtifact();

    fromFrame("shipit-preview://web/runs/1?focus=7#step-4");

    expect(usePreviewStore.getState().previewLinkIntent?.service).toBe("web");
    expect(usePreviewStore.getState().previewLinkIntent?.targetPath).toBe("/runs/1?focus=7#step-4");
  });

  it("explains an unopenable pointer instead of doing nothing (req 10)", async () => {
    usePreviewStore.setState({ services: [], previewLinkIntent: null, selectedPort: null });
    await renderHtmlArtifact();

    fromFrame("shipit-preview://nosuch/x");

    expect(useUiStore.getState().toast?.variant).toBe("error");
    expect(useUiStore.getState().toast?.message).toContain("nosuch");
  });

  it("ignores a link_click from anything but the artifact frame", async () => {
    seedWebService();
    await renderHtmlArtifact();
    const iframe = screen.getByTitle("Rendered content") as HTMLIFrameElement;
    const data = { source: "shipit-preview", type: "link_click", href: "shipit-preview://web/x" };

    // Another window entirely, and the right frame claiming a real origin —
    // an artifact is opaque-origin, so a named origin is not one of ours.
    window.dispatchEvent(new MessageEvent("message", { data, source: window, origin: "null" }));
    window.dispatchEvent(new MessageEvent("message", {
      data, source: iframe.contentWindow, origin: "https://evil.example",
    }));

    expect(usePreviewStore.getState().previewLinkIntent).toBeNull();
  });

  it("refuses a pointer from an artifact that is not the surface on screen", async () => {
    seedWebService();
    useSessionStore.getState().setSessionId("sess-1");
    usePresentStore.getState().hydrate([meta({ presentId: "p1", filePath: "/persist/a.html" })]);
    mockContentFetch({ p1: "<p>x</p>" });
    // A frame can post `link_click` with no click behind it, so an artifact the
    // user is not looking at must not be able to move their workspace.
    render(<PresentPane isActiveTab={false} />);
    await screen.findByTitle("Rendered content");

    fromFrame("shipit-preview://web/x");

    expect(usePreviewStore.getState().previewLinkIntent).toBeNull();
  });

  it("ignores an href that is not a ShipIt scheme — the artifact's own links are its business", async () => {
    usePreviewStore.setState({ services: [], previewLinkIntent: null, selectedPort: null });
    await renderHtmlArtifact();

    fromFrame("https://example.com/x");
    fromFrame(42);

    expect(useUiStore.getState().toast).toBeNull();
    expect(usePreviewStore.getState().previewLinkIntent).toBeNull();
  });

  it("makes a pointer in a presented markdown artifact clickable", async () => {
    seedWebService();
    useSessionStore.getState().setSessionId("sess-1");
    usePresentStore.getState().hydrate([
      meta({ presentId: "p1", filePath: "/persist/reqs.md", mimeType: "text/markdown" }),
    ]);
    mockContentFetch({ p1: "See [run 1](shipit-preview://web/runs/1).\n" }, "text/markdown");
    render(<PresentPane isActiveTab />);

    fireEvent.click(await screen.findByRole("button", { name: "run 1" }));

    expect(usePreviewStore.getState().previewLinkIntent?.targetPath).toBe("/runs/1");
  });
});

describe("PresentPane — comments", () => {
  it.each([
    ["/persist/plan.md", "/persist/plan.md"],
    ["/tmp/plan.txt", "/tmp/plan.txt"],
    ["/tmp/plan.md", "/tmp/plan.md"],
    ["/workspace/docs/plan.md", "docs/plan.md"],
    ["docs/plan.md", "docs/plan.md"],
  ])("saves a comment on a selection in %s, kept under %s", async (filePath, key) => {
    useSessionStore.getState().setSessionId("sess-1");
    usePresentStore.getState().hydrate([meta({ presentId: "p1", filePath, mimeType: "text/markdown" })]);
    const draft = { id: "d1", sessionId: "sess-1", filePath: key, status: "draft", comments: [] };
    const requests: { url: string; body: unknown }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input as string;
      if (url.endsWith("/content")) return Response.json({ content: "Ship it on Friday.", mimeType: "text/markdown" });
      if (init?.method !== "POST") return Response.json({ reviews: [] });
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      requests.push({ url, body });
      return Response.json(url.endsWith("/comments") ? { id: "c1", ...body } : draft);
    });
    render(<PresentPane isActiveTab />);
    const text = (await screen.findByText("Ship it on Friday.")).firstChild!;

    const range = document.createRange();
    range.setStart(text, "Ship it on ".length);
    range.setEnd(text, "Ship it on Friday".length);
    range.getClientRects = () => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList;
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false, rangeCount: 1, getRangeAt: () => range, toString: () => "Friday",
      removeAllRanges: () => {},
    } as unknown as Selection);
    fireEvent(document, new Event("selectionchange"));

    fireEvent.mouseDown(await screen.findByTitle("Comment on this selection"));
    fireEvent.change(screen.getByPlaceholderText(/Add a comment/), { target: { value: "Monday" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(await screen.findByText(/1 comment/)).toBeInTheDocument();
    expect(screen.getByText("Monday")).toBeInTheDocument();
    expect(requests[0]).toEqual({ url: "/api/sessions/sess-1/file-reviews/draft", body: { filePath: key } });
    expect(requests.at(-1)?.body).toMatchObject({ kind: "selection", quotedText: "Friday", text: "Monday" });
  });
});

describe("PresentPane — pointer lifecycle", () => {
  const html = (id: string) => `<html><body><h1 id="${id}">x</h1></body></html>`;

  it("does not blame a new artifact for the previous one's failed fetch", () => {

    useSessionStore.getState().setSessionId("sess-1");
    usePresentStore.getState().hydrate([
      meta({ presentId: "bad", filePath: "/persist/bad.html" }),
      meta({ presentId: "good", filePath: "/persist/good.html" }),
    ]);
    mockContentFetch({ good: html("top") });              
    render(<PresentPane isActiveTab />);

    return vi.waitFor(async () => {
      expect(useUiStore.getState().toast).toBeNull();
      usePresentStore.getState().focusByPath("/persist/good.html");
      usePresentStore.getState().setLinkTarget({ presentId: "good", fragment: "top", clickId: 9 });
      await screen.findByTitle("Rendered content");
      expect(useUiStore.getState().toast).toBeNull();
    });
  });

  it("releases a handled markdown target, so reopening the tab does not replay it", async () => {

    useSessionStore.getState().setSessionId("sess-1");
    usePresentStore.getState().hydrate([
      meta({ presentId: "p1", filePath: "/persist/a.md", mimeType: "text/markdown" }),
    ]);
    mockContentFetch({ p1: "# Only heading\n" }, "text/markdown");
    const view = render(<PresentPane isActiveTab />);
    await screen.findByText("Only heading");

    usePresentStore.getState().setLinkTarget({ presentId: "p1", fragment: "nope", clickId: 11 });
    await vi.waitFor(() => expect(useUiStore.getState().toast).not.toBeNull());
    expect(usePresentStore.getState().linkTarget).toBeNull();

    useUiStore.setState({ toast: null });
    view.unmount();
    render(<PresentPane isActiveTab />);
    await screen.findByText("Only heading");
    expect(useUiStore.getState().toast).toBeNull();
  });

  it("keeps an HTML target, which is what the injected scroll is built from", async () => {

    useSessionStore.getState().setSessionId("sess-1");
    usePresentStore.getState().hydrate([meta({ presentId: "p1", filePath: "/persist/a.html" })]);
    mockContentFetch({ p1: html("req-7") });
    render(<PresentPane isActiveTab />);
    await screen.findByTitle("Rendered content");

    usePresentStore.getState().setLinkTarget({ presentId: "p1", fragment: "req-7", clickId: 12 });
    await vi.waitFor(() => {
      expect(screen.getByTitle("Rendered content").getAttribute("srcdoc")).toContain("scrollIntoView");
    });
    expect(usePresentStore.getState().linkTarget).not.toBeNull();
  });
});
