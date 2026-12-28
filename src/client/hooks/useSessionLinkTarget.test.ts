import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useSessionLinkTarget } from "./useSessionLinkTarget.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";

beforeEach(() => {
  useSessionStore.setState({ sessionId: "parent" });
  useUiStore.setState({ sessionLinkTarget: null, mobilePanel: "preview" });
});

describe("useSessionLinkTarget", () => {
  it("opens the session on its chat, once per click", () => {
    const navigate = vi.fn();
    renderHook(() => useSessionLinkTarget(navigate));
    expect(navigate).not.toHaveBeenCalled();

    act(() => useUiStore.getState().setSessionLinkTarget("child"));
    expect(navigate).toHaveBeenCalledExactlyOnceWith("/session/child");
    expect(useSessionStore.getState().sessionId).toBe("child");
    expect(useUiStore.getState().sessionLinkTarget).toBeNull();
    expect(useUiStore.getState().mobilePanel).toBe("chat");

    act(() => useUiStore.getState().setSessionLinkTarget("parent"));
    act(() => useUiStore.getState().setSessionLinkTarget("child"));
    expect(navigate).toHaveBeenCalledTimes(3);
  });
});
