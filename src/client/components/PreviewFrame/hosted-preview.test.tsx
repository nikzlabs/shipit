import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PreviewFrame, type PreviewStatus } from "../PreviewFrame.js";
import { usePreviewStore } from "../../stores/preview-store.js";
import { useSessionStore } from "../../stores/session-store.js";
import { isMixedContentBlocked } from "../../hooks/useHostedPreviewSlot.js";
import { dispatchMessage } from "../../hooks/message-handlers/index.js";

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const PLANNING = { name: "planning", url: "https://planning.example/board" };
const running: PreviewStatus = { running: true, port: 3000, url: "/preview/s1/3000/", detectedPorts: [3000] };

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  localStorage.clear();
  usePreviewStore.getState().clearPreviewTargetMemory();
  usePreviewStore.getState().reset();
  useSessionStore.setState({ sessionId: "s1" });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useSessionStore.setState({ sessionId: undefined });
});

function Pane({ sessionId = "s1", preview = null, onMessage, onStart }: {
  sessionId?: string;
  preview?: PreviewStatus | null;
  onMessage?: (text: string) => Promise<void>;
  onStart?: (name: string) => void;
}) {
  return (
    <PreviewFrame
      preview={preview}
      sessionId={sessionId}
      detectedPorts={preview?.detectedPorts ?? []}
      selectedPort={null}
      onSelectPort={(p) => usePreviewStore.getState().setSelectedPort(p)}
      errors={[]}
      onSendErrors={vi.fn()}
      onClearErrors={vi.fn()}
      onAgentInterfaceMessage={onMessage}
      onEmbedStartService={onStart}
    />
  );
}

const frame = () => screen.getByTitle<HTMLIFrameElement>("Live Preview");
const post = (data: object, origin = "https://planning.example") => act(() => {
  window.dispatchEvent(new MessageEvent("message", {
    source: frame().contentWindow, origin, data: { source: "shipit-preview", ...data },
  }));
});
const agentMessage = { type: "agent_message", requestId: "r1", payload: { text: "Start PLAN-1" } };

describe("hosted previews", () => {
  it("opens by default in a project without Compose, from its own address", () => {
    usePreviewStore.setState({ hostedPreviews: [PLANNING], composeNotConfigured: true });
    render(<Pane />);
    expect(frame().getAttribute("src")).toBe(PLANNING.url);
    expect(screen.queryByText(/Your app can run here/)).not.toBeInTheDocument();
  });

  it("is a choice beside the running services, and the user can go back", async () => {
    usePreviewStore.setState({
      hostedPreviews: [PLANNING],
      services: [{ name: "web", status: "running", port: 3000, preview: "auto" }],
    });
    render(<Pane preview={running} />);
    expect(frame().getAttribute("src")).toContain("s1--3000.");

    await userEvent.click(screen.getByLabelText("Select preview port"));
    await userEvent.click(await screen.findByRole("menuitem", { name: /planning/ }));
    expect(frame().getAttribute("src")).toBe(PLANNING.url);

    await userEvent.click(screen.getByLabelText("Select preview port"));
    await userEvent.click(await screen.findByRole("menuitem", { name: /web/ }));
    expect(frame().getAttribute("src")).toContain("s1--3000.");
  });

  it("sends the app's message to the agent, only from the declared origin", async () => {
    const onMessage = vi.fn().mockResolvedValue(undefined);
    usePreviewStore.setState({ hostedPreviews: [PLANNING], composeNotConfigured: true });
    render(<Pane onMessage={onMessage} />);

    post(agentMessage, "https://evil.example");
    expect(onMessage).not.toHaveBeenCalled();
    post(agentMessage);
    await waitFor(() => expect(onMessage).toHaveBeenCalledWith("Start PLAN-1", expect.anything()));
  });

  it("does not take the messages of ShipIt's injected scripts from a hosted app", () => {
    const onStart = vi.fn();
    usePreviewStore.setState({ hostedPreviews: [PLANNING], composeNotConfigured: true });
    render(<Pane onStart={onStart} />);
    post({ type: "embed_start_service", name: "db" });
    post({ type: "path", path: "/other" });
    expect(onStart).not.toHaveBeenCalled();
    expect(usePreviewStore.getState().previewPaths).toEqual({});
  });

  it("gives each session its own frame, so a message cannot reach another session", () => {
    const onMessage = vi.fn().mockResolvedValue(undefined);
    usePreviewStore.setState({ hostedPreviews: [PLANNING], composeNotConfigured: true });
    const { rerender } = render(<Pane onMessage={onMessage} />);
    const first = frame();
    rerender(<Pane sessionId="s2" onMessage={onMessage} />);
    expect(frame()).not.toBe(first);

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: first.contentWindow,
        origin: "https://planning.example",
        data: { source: "shipit-preview", ...agentMessage },
      }));
    });
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("reloads on Refresh", async () => {
    usePreviewStore.setState({ hostedPreviews: [PLANNING], composeNotConfigured: true });
    render(<Pane />);
    const before = frame();
    await userEvent.click(screen.getByTitle("Refresh preview"));
    expect(frame()).not.toBe(before);
    expect(frame().getAttribute("src")).toBe(PLANNING.url);
  });

  it("remembers the choice per session, and drops a list for another session", () => {
    usePreviewStore.getState().setHostedPreviews([PLANNING]);
    usePreviewStore.getState().selectHostedPreview("planning");
    expect(JSON.parse(localStorage.getItem("shipit:hosted-preview")!)).toEqual({ s1: "planning" });

    dispatchMessage(
      { terminalRef: { current: null }, queuedMessageStash: new Map() },
      { type: "hosted_previews", sessionId: "s2", previews: [] },
    );
    expect(usePreviewStore.getState().hostedPreviews).toEqual([PLANNING]);
  });

  it("knows which http addresses an https page may show", () => {
    expect(isMixedContentBlocked("http://planning.example/", "https:")).toBe(true);
    expect(isMixedContentBlocked("http://localhost:4000/", "https:")).toBe(false);
    expect(isMixedContentBlocked("https://planning.example/", "https:")).toBe(false);
    expect(isMixedContentBlocked("http://planning.example/", "http:")).toBe(false);
  });
});
