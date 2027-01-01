import { describe, expect, it, vi } from "vitest";
import { dispatchAgentMessage } from "./agent.js";

describe("dispatchAgentMessage authentication", () => {
  it("admits a session whose agent registry reports runnable models", async () => {
    const dispatch = vi.fn();
    const refreshAuth = vi.fn();
    const runner = {
      disposed: false,
      agentId: "claude",
      sessionDir: "/tmp/session",
      running: false,
      assertCanDispatch: vi.fn(),
      dispatch,
    };
    const deps = {
      runnerRegistry: { get: () => runner },
      agentRegistry: {
        refreshAuth,
        get: () => ({ hasRunnableModels: true }),
      },
      sessionManager: { get: () => ({ warm: false }) },
      graduation: {},
    };

    await expect(dispatchAgentMessage(deps as never, "session", { text: "continue" }))
      .resolves.toEqual({ ok: true, queued: false });
    expect(refreshAuth).toHaveBeenCalledWith("claude");
    expect(dispatch).toHaveBeenCalledOnce();
  });
});

describe("dispatchAgentMessage image admission (planning#460)", () => {
  function depsFor(session: Record<string, unknown>) {
    return {
      runnerRegistry: {
        get: () => ({
          disposed: false,
          agentId: "claude",
          sessionDir: "/tmp/session",
          running: false,
          assertCanDispatch: vi.fn(),
          dispatch: vi.fn(),
        }),
      },
      agentRegistry: { refreshAuth: vi.fn(), get: () => ({ hasRunnableModels: true }) },
      sessionManager: { get: () => session },
      graduation: {},
    };
  }
  const PNG = [{ data: "aGk=", mediaType: "image/png", filename: "shot.png" }];

  it("refuses an image dispatched at a session pinned to a text-only model", async () => {
    const deps = depsFor({ warm: false, serviceId: "openrouter", billingMode: "key", model: "deepseek/deepseek-v4-flash" });
    await expect(dispatchAgentMessage(deps as never, "session", { text: "what is this?", images: PNG }))
      .rejects.toThrow(/cannot read images/s);
  });

  it("refuses an uploaded image the same way", async () => {
    const deps = depsFor({ warm: false, serviceId: "openrouter", billingMode: "key", model: "deepseek/deepseek-v4-flash" });
    await expect(dispatchAgentMessage(deps as never, "session", { text: "what is this?", uploads: [{ path: "/uploads/shot.png", type: "upload" }] }))
      .rejects.toThrow(/cannot read images/s);
  });

  it("dispatches the same image at a session pinned to a model that can see", async () => {
    const deps = depsFor({ warm: false, serviceId: "anthropic", billingMode: "sub", model: "claude-sonnet-5" });
    await expect(dispatchAgentMessage(deps as never, "session", { text: "what is this?", images: PNG }))
      .resolves.toEqual({ ok: true, queued: false });
  });
});
