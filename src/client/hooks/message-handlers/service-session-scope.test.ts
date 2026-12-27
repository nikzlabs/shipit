// #2325: see session-scope.ts.
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { useSessionStore } from "../../stores/session-store.js";
import { usePreviewStore } from "../../stores/preview-store.js";
import { dispatchMessage } from "./index.js";
import type { HandlerContext } from "./types.js";
import type { WsServerMessage } from "../../../server/shared/types.js";

const ctx: HandlerContext = {
  terminalRef: { current: null },
  queuedMessageStash: new Map(),
};

const list = (sessionId: string, name: string, port: number): WsServerMessage => ({
  type: "service_list",
  sessionId,
  services: [{ name, status: "running", port, preview: "auto" }],
});

beforeEach(() => {
  useSessionStore.getState().reset();
  useSessionStore.setState({ sessionId: "active" });
  usePreviewStore.setState({ services: [], startupSteps: [] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("service messages are scoped to their session", () => {
  it("applies a service list for the active session", () => {
    dispatchMessage(ctx, list("active", "web", 5173));
    expect(usePreviewStore.getState().services).toEqual([
      { name: "web", status: "running", port: 5173, preview: "auto", error: undefined },
    ]);
  });

  it("drops a service list that belongs to another session", () => {
    dispatchMessage(ctx, list("active", "web", 5173));
    dispatchMessage(ctx, list("other", "probe", 42000));
    expect(usePreviewStore.getState().services.map((s) => s.name)).toEqual(["web"]);
  });

  it("drops a status update that belongs to another session", () => {
    dispatchMessage(ctx, list("active", "web", 5173));
    dispatchMessage(ctx, {
      type: "service_status",
      sessionId: "other",
      name: "probe",
      status: "running",
      port: 42000,
      preview: "auto",
    });

    expect(usePreviewStore.getState().services.map((s) => s.name)).toEqual(["web"]);
  });

  it("drops a service list that arrives while no session is active", () => {

    useSessionStore.setState({ sessionId: undefined });
    dispatchMessage(ctx, list("outgoing", "probe", 42000));
    expect(usePreviewStore.getState().services).toEqual([]);

    useSessionStore.setState({ sessionId: "claimed" });
    expect(usePreviewStore.getState().services).toEqual([]);
  });

  it("applies a status update for the active session", () => {
    dispatchMessage(ctx, list("active", "web", 5173));
    dispatchMessage(ctx, {
      type: "service_status",
      sessionId: "active",
      name: "web",
      status: "error",
      port: 5173,
      preview: "auto",
      error: "boom",
    });
    expect(usePreviewStore.getState().services[0]).toMatchObject({
      name: "web",
      status: "error",
      error: "boom",
    });
  });

  it("does not clear the next session's startup overlay from a delayed callback", () => {
    vi.useFakeTimers();
    usePreviewStore.setState({
      startupSteps: [{ stepId: "dev_server", status: "running", logLines: [] }],
    });
    dispatchMessage(ctx, {
      type: "service_status",
      sessionId: "active",
      name: "web",
      status: "running",
      port: 5173,
      preview: "auto",
    });

    useSessionStore.setState({ sessionId: "other" });
    usePreviewStore.setState({
      startupSteps: [{ stepId: "install", status: "running", logLines: [] }],
    });
    vi.advanceTimersByTime(1000);

    expect(usePreviewStore.getState().startupSteps.map((s) => s.stepId)).toEqual(["install"]);
  });

  it("drops startup, restart and Compose news of another session", () => {
    const steps = [{ stepId: "install" as const, status: "running" as const, logLines: [] }];
    usePreviewStore.setState({ startupSteps: steps, composeError: null });
    dispatchMessage(ctx, { type: "install_status", sessionId: "other", status: "complete" });
    dispatchMessage(ctx, { type: "install_log", sessionId: "other", text: "added 1 package\n", stream: "stdout" });
    dispatchMessage(ctx, { type: "compose_error", sessionId: "other", message: "boom" });
    dispatchMessage(ctx, { type: "secrets_status", sessionId: "other", declared: [], missingByService: { web: ["KEY"] }, missingRequired: ["KEY"], plugins: [] });
    dispatchMessage(ctx, { type: "container_restarting", sessionId: "other", phase: "failed" });

    expect(usePreviewStore.getState().startupSteps).toEqual(steps);
    expect(usePreviewStore.getState().composeError).toBeNull();
    expect(usePreviewStore.getState().secrets.missingRequired).toEqual([]);
    expect(useSessionStore.getState().rescueState).toBeNull();
  });

  it("does not clear the next session's startup overlay after an install", () => {
    vi.useFakeTimers();
    dispatchMessage(ctx, { type: "install_status", sessionId: "active", status: "complete" });

    useSessionStore.setState({ sessionId: "other" });
    usePreviewStore.setState({
      startupSteps: [{ stepId: "dev_server", status: "running", logLines: [] }],
    });
    vi.advanceTimersByTime(6000);

    expect(usePreviewStore.getState().startupSteps).toHaveLength(1);
  });
});
