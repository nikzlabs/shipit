import { beforeEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useSettingsStore } from "../stores/settings-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { useContextWindowModelInfo } from "./useContextWindowModelInfo.js";

const WINDOW = "advanced.claudeAutoCompactWindow";
const OPUS = { model: "claude-opus-5-6", contextWindowTokens: 1_000_000 };

function setWindow(value: number | null) {
  useSettingsStore.getState().setSettingValue(WINDOW, value);
}

describe("useContextWindowModelInfo (docs/345-compaction-settings req 3)", () => {
  beforeEach(() => {
    setWindow(null);
    useUiStore.setState({ modelInfo: OPUS, activeAgentId: "claude" });
  });

  it("shows the auto-compact window in place of a larger model window, and follows a change", () => {
    const { result } = renderHook(() => useContextWindowModelInfo(undefined));
    expect(result.current).toEqual(OPUS);
    act(() => { setWindow(750_000); });
    expect(result.current).toEqual({ model: "claude-opus-5-6", contextWindowTokens: 750_000 });
    act(() => { setWindow(null); });
    expect(result.current).toEqual(OPUS);
  });

  it("keeps a model window smaller than the setting", () => {
    setWindow(750_000);
    useUiStore.setState({ modelInfo: { model: "haiku", contextWindowTokens: 200_000 } });
    const { result } = renderHook(() => useContextWindowModelInfo(undefined));
    expect(result.current?.contextWindowTokens).toBe(200_000);
  });

  it("leaves other harnesses alone", () => {
    setWindow(750_000);
    useUiStore.setState({ activeAgentId: "opencode" });
    const { result } = renderHook(() => useContextWindowModelInfo(undefined));
    expect(result.current).toEqual(OPUS);
  });

  it("reads the open session's harness, not the last one picked elsewhere", () => {
    setWindow(750_000);
    useUiStore.setState({ activeAgentId: "codex" });
    expect(renderHook(() => useContextWindowModelInfo("claude")).result.current?.contextWindowTokens).toBe(750_000);
    useUiStore.setState({ activeAgentId: "claude" });
    expect(renderHook(() => useContextWindowModelInfo("codex")).result.current).toEqual(OPUS);
  });

  it("answers null while the model is unknown", () => {
    setWindow(750_000);
    useUiStore.setState({ modelInfo: null });
    const { result } = renderHook(() => useContextWindowModelInfo(undefined));
    expect(result.current).toBeNull();
  });
});
