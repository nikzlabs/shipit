import { describe, it, expect, vi, afterEach } from "vitest";
import { useFileStore } from "../../stores/file-store.js";
import { useGitStore } from "../../stores/git-store.js";
import { useSessionStore } from "../../stores/session-store.js";
import { handleRewindRestored } from "./rewind-restored.js";

vi.mock("../../utils/session-data.js", () => ({ loadSessionHistory: vi.fn() }));

describe("handleRewindRestored", () => {
  const original = useFileStore.getState().hydrateUploads;
  afterEach(() => { useFileStore.setState({ hydrateUploads: original }); });

  it.each([["chat", 1], ["both", 1], ["code", 0]] as const)("lists the uploads that came back: %s", (action, calls) => {
    const hydrateUploads = vi.fn(async () => {});
    useFileStore.setState({ hydrateUploads });
    useGitStore.setState({ fetchLog: vi.fn(async () => {}) });
    useSessionStore.setState({ sessionId: "s1" });
    handleRewindRestored({} as never, { type: "rewind_restored", sessionId: "s1", action });
    expect(hydrateUploads).toHaveBeenCalledTimes(calls);
  });
});
