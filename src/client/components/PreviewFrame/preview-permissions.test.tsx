import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act, render, screen, cleanup, fireEvent } from "@testing-library/react";
import { PreviewFrame, type PreviewStatus } from "../PreviewFrame.js";
import { ALLOW_CLICK_DELAY_MS } from "./MediaRequestBar.js";
import { usePreviewStore } from "../../stores/preview-store.js";
import { useRepoStore } from "../../stores/repo-store.js";
import { useSessionStore } from "../../stores/session-store.js";
import type { RepoInfo } from "../../../server/shared/types.js";
import type { PreviewError } from "../../hooks/usePreviewErrors.js";

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const REPO_A = "https://github.com/acme/a.git";
const REPO_B = "https://github.com/acme/b.git";
const BASE = "xr-spatial-tracking; fullscreen; autoplay; clipboard-write";
const ORIGIN = "http://localhost:5173";

const repo = (url: string, extra: Partial<RepoInfo> = {}): RepoInfo =>
  ({ url, addedAt: "", lastUsedAt: "", status: "ready", ...extra });

const props = {
  detectedPorts: [] as number[],
  selectedPort: null as number | null,
  onSelectPort: vi.fn(),
  errors: [] as PreviewError[],
  onSendErrors: vi.fn(),
  onClearErrors: vi.fn(),
};
const preview: PreviewStatus = { running: true, port: 5173, url: ORIGIN, source: "detected" };

const live = () => screen.getByTitle<HTMLIFrameElement>("Live Preview");
const background = () => screen.queryAllByTitle<HTMLIFrameElement>("Background Preview");
const post = (iframe: HTMLIFrameElement, data: object, origin = ORIGIN) =>
  act(() => {
    window.dispatchEvent(new MessageEvent("message", {
      data: { source: "shipit-preview", ...data }, source: iframe.contentWindow, origin,
    }));
  });
const askFor = (...kinds: string[]) => post(live(), { type: "media_request", kinds });
const setRepos = (...repos: RepoInfo[]) => act(() => useRepoStore.setState({ repos }));

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response("{}")));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  usePreviewStore.getState().reset();
  usePreviewStore.getState().clearPreviewPaths();
  usePreviewStore.setState({ previewTargetMemory: {} });
  useRepoStore.setState({ repos: [repo(REPO_A), repo(REPO_B)] });
  useSessionStore.setState({
    sessions: [{ id: "sa", remoteUrl: REPO_A }, { id: "sb", remoteUrl: REPO_B }],
    allSessions: [],
  } as never);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useRepoStore.setState({ repos: [], sessionRepoUrls: {} });
  useSessionStore.setState({ sessions: [], allSessions: [] });
});

describe("the preview frame's permissions", () => {
  it("always passes on VR, fullscreen, sound and copying, and nothing else", () => {
    render(<PreviewFrame preview={preview} sessionId="sa" {...props} />);
    expect(live().getAttribute("allow")).toBe(BASE);
  });

  it("passes on only what the user agreed to", () => {
    setRepos(repo(REPO_A, { allowPreviewMicrophone: true }));
    render(<PreviewFrame preview={preview} sessionId="sa" {...props} />);
    expect(live().getAttribute("allow")).toBe(`${BASE}; microphone`);
  });

  it("replaces an open frame when the user agrees, and again when they withdraw", () => {
    render(<PreviewFrame preview={preview} sessionId="sa" {...props} />);
    post(live(), { type: "path", path: "/call?room=1" });
    const before = live();

    setRepos(repo(REPO_A, { allowPreviewCamera: true }));
    const granted = live();
    expect(granted).not.toBe(before);
    expect(granted.getAttribute("allow")).toBe(`${BASE}; camera`);
    expect(granted.src).toBe(`${ORIGIN}/call?room=1`);

    setRepos(repo(REPO_A));
    expect(live()).not.toBe(granted);
    expect(live().getAttribute("allow")).toBe(BASE);
  });

  it("leaves the frame alone when another repository, or another setting, changes", () => {
    render(<PreviewFrame preview={preview} sessionId="sa" {...props} />);
    const before = live();
    setRepos(repo(REPO_A, { allowAgentMerge: true, colorIndex: 3 }), repo(REPO_B, { allowPreviewCamera: true }));
    expect(live()).toBe(before);
  });

  it("follows the repository of the frame's own session, not the active one", () => {
    setRepos(repo(REPO_A, { allowPreviewCamera: true }), repo(REPO_B));
    const { rerender } = render(<PreviewFrame preview={preview} sessionId="sa" {...props} />);
    rerender(<PreviewFrame preview={preview} sessionId="sb" {...props} />);

    expect(live().getAttribute("allow")).toBe(BASE);
    expect(background().map((f) => f.getAttribute("allow"))).toEqual([`${BASE}; camera`]);
  });

  it("takes the permission from a hidden frame of another session", () => {
    setRepos(repo(REPO_A, { allowPreviewCamera: true }), repo(REPO_B));
    const { rerender } = render(<PreviewFrame preview={preview} sessionId="sa" {...props} />);
    rerender(<PreviewFrame preview={preview} sessionId="sb" {...props} />);
    const active = live();

    setRepos(repo(REPO_A), repo(REPO_B));
    expect(background()).toEqual([]);
    expect(live()).toBe(active);
  });

  it("takes it from a frame hidden behind a service that is down", () => {
    setRepos(repo(REPO_A, { allowPreviewCamera: true }));
    usePreviewStore.setState({ previewTargetMemory: { sa: { service: "web", port: 5173 } } } as never);
    const web = (status: string) => act(() =>
      usePreviewStore.getState().setServices([{ name: "web", status, port: 5173, preview: "auto" }] as never));
    web("running");
    render(<PreviewFrame preview={preview} sessionId="sa" {...props} />);
    expect(live().getAttribute("allow")).toContain("camera");
    web("stopped");

    setRepos(repo(REPO_A));
    expect(screen.queryByTitle("Live Preview")).toBeNull();
  });

  it("still withdraws when the frame's session has left every list", () => {
    setRepos(repo(REPO_A, { allowPreviewCamera: true }));
    render(<PreviewFrame preview={preview} sessionId="sa" {...props} />);
    const before = live();
    act(() => useSessionStore.setState({ sessions: [] }));
    expect(live()).toBe(before);

    setRepos(repo(REPO_A));
    expect(live().getAttribute("allow")).toBe(BASE);
  });

  it("uses the repository a new session was claimed for until a list has the session", () => {
    setRepos(repo(REPO_A, { allowPreviewCamera: true }), repo(REPO_B));
    useRepoStore.setState({ sessionRepoUrls: { draft: REPO_A } });
    render(<PreviewFrame preview={preview} sessionId="draft" {...props} />);
    const before = live();
    expect(before.getAttribute("allow")).toContain("camera");

    act(() => useSessionStore.setState({ sessions: [{ id: "draft", remoteUrl: REPO_A }] } as never));
    expect(live()).toBe(before);
  });

  it("remembers a repository that changed without changing what is allowed", () => {
    const mic = { allowPreviewMicrophone: true };
    setRepos(repo(REPO_A, mic), repo(REPO_B, mic));
    useRepoStore.setState({ sessionRepoUrls: { sa: REPO_A } });
    const { rerender } = render(<PreviewFrame preview={preview} sessionId="sa" {...props} />);
    const before = live();
    act(() => useSessionStore.setState({ sessions: [{ id: "sa", remoteUrl: REPO_B }] } as never));
    act(() => useSessionStore.setState({ sessions: [] }));
    expect(live()).toBe(before);

    setRepos(repo(REPO_A, mic), repo(REPO_B));
    expect(live().getAttribute("allow")).toBe(BASE);

    rerender(<PreviewFrame preview={{ ...preview, port: 5174, url: "http://localhost:5174" }} sessionId="sa" {...props} />);
    expect(live().src).toContain("5174");
    expect(live().getAttribute("allow")).toBe(BASE);
  });
});

describe("the question in the pane", () => {
  const bar = () => screen.queryByTestId("media-request-bar");
  const patches = (): unknown[] => fetchMock.mock.calls
    .map(([, init]) => init as RequestInit | undefined)
    .filter((init) => init?.method === "PATCH")
    .map((init) => JSON.parse(init!.body as string));
  const later = () => vi.setSystemTime(Date.now() + ALLOW_CLICK_DELAY_MS);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    render(<PreviewFrame preview={preview} sessionId="sa" {...props} />);
  });

  it("names what the app wants and the repository", () => {
    expect(bar()).toBeNull();
    askFor("camera");
    expect(bar()).toHaveTextContent("This app wants to use the camera.");
    expect(bar()).toHaveTextContent("acme/a");
  });

  it("asks for one at a time when the app wants two", async () => {
    askFor("camera", "microphone");
    expect(bar()).toHaveTextContent("This app wants to use the camera.");
    fireEvent.click(screen.getByText("Not now"));
    expect(bar()).toHaveTextContent("This app wants to use the microphone.");
    later();
    await act(async () => { fireEvent.click(screen.getByText("Allow")); });
    expect(patches()).toEqual([{ allowPreviewMicrophone: true }]);
  });

  it("drops the question with the frame that asked it", () => {
    askFor("camera");
    setRepos(repo(REPO_A, { allowPreviewMicrophone: true }));
    expect(bar()).toBeNull();
  });

  it("starts the click delay when Allow appears on a question that had none", async () => {
    setRepos();
    askFor("camera");
    later();
    setRepos(repo(REPO_A));
    await act(async () => { fireEvent.click(screen.getByText("Allow")); });
    expect(patches()).toEqual([]);
  });

  it("saves exactly what it named, and gives the new frame that", async () => {
    askFor("microphone");
    later();
    await act(async () => { fireEvent.click(screen.getByText("Allow")); });

    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")!;
    expect(patch[0]).toBe(`/api/repos/${encodeURIComponent(REPO_A)}`);
    expect(JSON.parse((patch[1] as RequestInit).body as string)).toEqual({ allowPreviewMicrophone: true });
    expect(live().getAttribute("allow")).toBe(`${BASE}; microphone`);
    expect(bar()).toBeNull();
  });

  it("ignores a click that was already on its way when the bar appeared or changed", async () => {
    const click = () => act(async () => { fireEvent.click(screen.getByText("Allow")); });
    askFor("microphone");
    await click();
    later();
    askFor("camera");
    await click();
    expect(patches()).toEqual([]);
  });

  it("stays quiet after Not now, until the page loads again or wants something else", () => {
    askFor("camera");
    fireEvent.click(screen.getByText("Not now"));
    askFor("camera");
    expect(bar()).toBeNull();

    askFor("screenCapture");
    expect(bar()).toHaveTextContent("This app wants to use screen capture.");

    post(live(), { type: "loaded" });
    expect(bar()).toBeNull();
    askFor("camera");
    expect(bar()).toHaveTextContent("the camera");
  });

  it("waits while a fullscreen preview covers the pane", async () => {
    const setFullscreen = (el: Element | null) => act(() => {
      Object.defineProperty(document, "fullscreenElement", { configurable: true, value: el });
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    setFullscreen(live());
    askFor("camera");
    later();
    expect(bar()).toBeNull();
    setFullscreen(null);
    await act(async () => { fireEvent.click(screen.getByText("Allow")); });
    expect(patches()).toEqual([]);
  });

  it("does not ask for what the user already agreed to", () => {
    setRepos(repo(REPO_A, { allowPreviewCamera: true }));
    askFor("camera");
    expect(bar()).toBeNull();
  });

  it("ignores another window, another origin and unknown names", () => {
    post(live(), { type: "media_request", kinds: ["camera"] }, "http://evil.example");
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        data: { source: "shipit-preview", type: "media_request", kinds: ["camera"] }, source: window, origin: ORIGIN,
      }));
    });
    askFor("geolocation");
    expect(bar()).toBeNull();
  });

  it("offers no Allow to a session without a repository", () => {
    act(() => useSessionStore.setState({ sessions: [{ id: "sa", remoteUrl: "" }] } as never));
    askFor("camera");
    expect(bar()).toHaveTextContent("this session has none");
    expect(screen.queryByText("Allow")).toBeNull();
  });
});
