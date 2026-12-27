import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { START_ANSWER_MS, usePreviewLinkIntent } from "./usePreviewLinkIntent.js";
import {
  usePreviewStore,
  PREVIEW_LINK_INTENT_TTL_MS,
  type ManagedServiceState,
  type PreviewLinkIntent,
} from "../stores/preview-store.js";
import { useUiStore } from "../stores/ui-store.js";

const WEB: ManagedServiceState = { name: "web", status: "stopped", port: 5173, preview: "auto" };
const API_RUNNING: ManagedServiceState = { name: "api", status: "running", port: 4000, preview: "auto" };

function intent(over: Partial<PreviewLinkIntent> = {}): PreviewLinkIntent {
  return {
    sessionId: "sess-1",
    service: "web",
    port: 5173,
    slotKey: "sess-1:5173",
    targetPath: "/runs/1",
    clickId: 1,
    startedAt: Date.now(),
    ...over,
  };
}

beforeEach(() => {
  usePreviewStore.setState({ services: [], previewLinkIntent: null, selectedPort: null });
  useUiStore.setState({ toast: null });
});

function mount(send: (data: unknown) => boolean = () => true, sessionId = "sess-1") {
  return renderHook(() => usePreviewLinkIntent(sessionId, send));
}

describe("usePreviewLinkIntent — starting a stopped service (req 12)", () => {
  it("sends start_service for a stopped target and marks the start in flight", () => {
    const send = vi.fn(() => true);
    usePreviewStore.setState({ services: [WEB], previewLinkIntent: intent() });
    mount(send);

    expect(send).toHaveBeenCalledWith({ type: "start_service", name: "web" });
  });

  it("waits during a boot instead of queueing a second start", () => {
    const send = vi.fn(() => true);
    usePreviewStore.setState({
      services: [{ ...WEB, status: "starting" }],
      previewLinkIntent: intent(),
    });
    mount(send);
    expect(send).not.toHaveBeenCalled();
  });

  it("sends one start for two rapid clicks on the same stopped service", () => {

    const send = vi.fn(() => true);
    usePreviewStore.setState({ services: [WEB], previewLinkIntent: intent({ clickId: 1 }) });
    const { rerender } = mount(send);
    usePreviewStore.setState({ previewLinkIntent: intent({ clickId: 2 }) });
    rerender();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("starts a service already sitting in error, rather than refusing it (req 12)", () => {
    const send = vi.fn(() => true);
    usePreviewStore.setState({
      services: [{ ...WEB, status: "error" }],
      previewLinkIntent: intent(),
    });
    mount(send);
    expect(send).toHaveBeenCalledWith({ type: "start_service", name: "web" });
    expect(useUiStore.getState().toast).toBeNull();
    expect(usePreviewStore.getState().previewLinkIntent).not.toBeNull();
  });

  it("does not report a failure against its own start request", () => {

    const send = vi.fn(() => true);
    usePreviewStore.setState({ services: [WEB], previewLinkIntent: intent() });
    const { rerender } = mount(send);
    rerender();
    expect(useUiStore.getState().toast).toBeNull();
    expect(usePreviewStore.getState().previewLinkIntent).not.toBeNull();
  });

  it("starts a service of the same name in the session the user switched to", () => {
    const send = vi.fn(() => true);
    usePreviewStore.setState({ services: [WEB], previewLinkIntent: intent() });
    const { rerender } = renderHook(({ id }) => usePreviewLinkIntent(id, send), { initialProps: { id: "sess-1" } });
    usePreviewStore.setState({ previewLinkIntent: null });
    rerender({ id: "sess-2" });

    usePreviewStore.setState({ previewLinkIntent: intent({ sessionId: "sess-2", clickId: 2 }) });
    rerender({ id: "sess-2" });

    expect(send).toHaveBeenCalledTimes(2);
  });

  it("starts it again on a click after an earlier start is over", () => {
    vi.useFakeTimers();
    const send = vi.fn(() => true);
    usePreviewStore.setState({ services: [WEB], previewLinkIntent: intent() });
    const { rerender } = mount(send);
    usePreviewStore.setState({ previewLinkIntent: null });
    rerender();

    vi.advanceTimersByTime(START_ANSWER_MS);
    usePreviewStore.setState({ previewLinkIntent: intent({ clickId: 2 }) });
    rerender();
    vi.useRealTimers();

    expect(send).toHaveBeenCalledTimes(2);
  });

  it("starts it again on a new click when it was stopped after our start", () => {
    const send = vi.fn(() => true);
    usePreviewStore.setState({ services: [WEB], previewLinkIntent: intent() });
    const { rerender } = mount(send);
    usePreviewStore.setState({ services: [{ ...WEB, status: "starting" }] });
    rerender();
    // A click during the start joins it, so the Stop that follows is not undone.
    usePreviewStore.setState({ previewLinkIntent: intent({ clickId: 2 }) });
    rerender();
    usePreviewStore.setState({ services: [WEB] });
    rerender();
    expect(send).toHaveBeenCalledTimes(1);

    usePreviewStore.setState({ previewLinkIntent: intent({ clickId: 3 }) });
    rerender();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("sends one start for a service in error when another link is clicked before the server answers", () => {
    const send = vi.fn(() => true);
    usePreviewStore.setState({ services: [{ ...WEB, status: "error" }, API_RUNNING], previewLinkIntent: intent() });
    const { rerender } = mount(send);
    usePreviewStore.setState({ previewLinkIntent: intent({ service: "api", port: 4000, clickId: 2 }) });
    rerender();
    usePreviewStore.setState({ previewLinkIntent: intent({ clickId: 3 }) });
    rerender();
    expect(send).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().toast).toBeNull();
  });

  it.each([
    ["a stopped service", WEB],
    ["a service in error", { ...WEB, status: "error" as const, error: "old" }],
  ])("reports a start of %s that failed while another link was open", (_name, before) => {
    usePreviewStore.setState({ services: [before, API_RUNNING], previewLinkIntent: intent() });
    const { rerender } = mount();
    usePreviewStore.setState({ previewLinkIntent: intent({ service: "api", port: 4000, clickId: 2 }) });
    rerender();
    usePreviewStore.setState({ services: [{ ...WEB, status: "error", error: "new" }, API_RUNNING] });
    rerender();
    usePreviewStore.setState({ previewLinkIntent: intent({ clickId: 3 }) });
    rerender();

    expect(useUiStore.getState().toast?.message).toContain("failed to start");
  });

  it("reports a refused send — the socket was closed", () => {
    usePreviewStore.setState({ services: [WEB], previewLinkIntent: intent() });
    mount(() => false);

    expect(usePreviewStore.getState().previewLinkIntent).toBeNull();
    expect(useUiStore.getState().toast?.message).toContain("isn't connected");
  });

  it("reports a service that reaches error after our own start", () => {
    usePreviewStore.setState({ services: [WEB], previewLinkIntent: intent() });
    const { rerender } = mount();

    usePreviewStore.setState({ services: [{ ...WEB, status: "starting" }] });
    rerender();
    usePreviewStore.setState({ services: [{ ...WEB, status: "error" }] });
    rerender();

    expect(usePreviewStore.getState().previewLinkIntent).toBeNull();
    expect(useUiStore.getState().toast?.message).toContain('"web"');
  });
});

describe("usePreviewLinkIntent — selecting the intent's own port", () => {
  it("selects the target's port when it reaches running, not whatever else is up", () => {

    usePreviewStore.setState({
      services: [API_RUNNING, WEB],
      previewLinkIntent: intent(),
      selectedPort: 4000,
    });
    const { rerender } = mount();
    expect(usePreviewStore.getState().selectedPort).toBe(4000);

    usePreviewStore.setState({ services: [API_RUNNING, { ...WEB, status: "running" }] });
    rerender();

    expect(usePreviewStore.getState().selectedPort).toBe(5173);
  });

  it("leaves the intent in place for PreviewFrame to navigate", () => {
    usePreviewStore.setState({
      services: [{ ...WEB, status: "running" }],
      previewLinkIntent: intent(),
    });
    mount();
    expect(usePreviewStore.getState().previewLinkIntent?.targetPath).toBe("/runs/1");
  });
});

describe("usePreviewLinkIntent — cancellation", () => {
  it("drops an intent belonging to another session", () => {

    usePreviewStore.setState({ services: [WEB], previewLinkIntent: intent() });
    mount(() => true, "sess-2");
    expect(usePreviewStore.getState().previewLinkIntent).toBeNull();
    expect(useUiStore.getState().toast).toBeNull();
  });

  it("drops a stale intent silently, so it cannot fire much later", () => {
    const send = vi.fn(() => true);
    usePreviewStore.setState({
      services: [WEB],
      previewLinkIntent: intent({ startedAt: Date.now() - PREVIEW_LINK_INTENT_TTL_MS - 1 }),
    });
    mount(send);

    expect(usePreviewStore.getState().previewLinkIntent).toBeNull();
    expect(send).not.toHaveBeenCalled();

    expect(useUiStore.getState().toast).toBeNull();
  });

  it("reports a service that disappeared from the compose file after the click", () => {
    usePreviewStore.setState({ services: [API_RUNNING], previewLinkIntent: intent() });
    mount();
    expect(usePreviewStore.getState().previewLinkIntent).toBeNull();
    expect(useUiStore.getState().toast?.message).toContain('"web"');
  });
});
