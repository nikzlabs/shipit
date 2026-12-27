import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { act } from "react";
import { useServerEvents } from "./useServerEvents.js";
import { FakeEventSource } from "./fake-event-source.testing.js";
import { useSettingsStore } from "../stores/settings-store.js";
import type { ReviewerSlotView } from "../../server/shared/types/agent-types.js";

/**
 * docs/261-configurable-reviewer req 8: the `agent_list` SSE applies `reviewers`; the Reviewer
 * section's own tests set the store directly.
 */

const AGENTS = [
  { id: "claude", name: "Claude Code", installed: true, hasRunnableModels: true, models: [] },
];

const reviewers: ReviewerSlotView[] = [
  {
    slot: "first",
    source: "auto",
    resolved: {
      serviceId: "deepseek",
      billingMode: "key",
      modelId: "deepseek-v4",
      serviceName: "DeepSeek",
      label: "V4",
      harnessId: "claude",
      harnessName: "Claude Code",
      reasoningEffort: "high",
      reasoningLabel: "High",
    },
  },
  { slot: "second", source: "auto", unavailableReason: "nothing_eligible" },
];

const backgroundWorkModels = [
  {
    serviceId: "deepseek",
    serviceName: "DeepSeek",
    billingMode: "key" as const,
    modelId: "deepseek-v4",
    label: "V4",
    canonicalModelKey: "deepseek-v4",
  },
];

beforeEach(() => {
  vi.stubGlobal("EventSource", FakeEventSource);
  useSettingsStore.getState().setReviewers([]);
  useSettingsStore.getState().setBackgroundWorkModels([]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  FakeEventSource.last = null;
});

describe("useServerEvents — agent_list carries the reviewer resolution", () => {
  it("applies a pushed resolution to the store", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last;
    expect(es, "the hook should have opened an EventSource").toBeTruthy();

    act(() => {
      es?.emit("agent_list", { agents: AGENTS, canRunTurns: true, reviewers });
    });

    expect(useSettingsStore.getState().reviewers).toEqual(reviewers);
  });

  it("leaves the last known resolution alone when the payload omits it", () => {
    useSettingsStore.getState().setReviewers(reviewers);
    renderHook(() => useServerEvents());

    act(() => {
      FakeEventSource.last?.emit("agent_list", { agents: AGENTS, canRunTurns: true });
    });

    expect(useSettingsStore.getState().reviewers).toEqual(reviewers);
  });
});

/**
 * docs/299 req 3 — the same hop for the background-work option list, and for the
 * same reason: adding a model provider credential has to fill those two pickers
 * while Settings is open. A list that is right at boot and stale afterwards is a
 * bug, and `BackgroundWorkSection`'s own tests set the store directly, so this
 * is the only test that fails if this hop drops the field.
 */
describe("useServerEvents — agent_list carries the background-work options", () => {
  it("applies a pushed option list to the store", () => {
    renderHook(() => useServerEvents());

    act(() => {
      FakeEventSource.last?.emit("agent_list", { agents: AGENTS, canRunTurns: true, backgroundWorkModels });
    });

    expect(useSettingsStore.getState().backgroundWorkModels).toEqual(backgroundWorkModels);
  });

  it("leaves the last known options alone when the payload omits them", () => {
    useSettingsStore.getState().setBackgroundWorkModels(backgroundWorkModels);
    renderHook(() => useServerEvents());

    act(() => {
      FakeEventSource.last?.emit("agent_list", { agents: AGENTS, canRunTurns: true });
    });

    expect(useSettingsStore.getState().backgroundWorkModels).toEqual(backgroundWorkModels);
  });
});
