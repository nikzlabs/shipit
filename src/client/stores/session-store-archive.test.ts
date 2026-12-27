/**
 * Archiving deletes the session's checkout — except when its commits are on no
 * remote, where the server keeps it. That retention has to reach the user: the
 * session leaves the sidebar either way, so without a toast it silently keeps
 * using disk with nothing on screen to explain why.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useSessionStore } from "./session-store.js";
import { useUiStore } from "./ui-store.js";
import type { SessionInfo } from "../../server/shared/types.js";

const session = { id: "s1", title: "S1" } as unknown as SessionInfo;

function mockArchiveResponse(body: unknown): void {
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => body,
  }) as unknown as Response));
}

beforeEach(() => {
  useSessionStore.setState({ sessions: [session], allSessions: [session], turnUsage: {} } as never);
  useUiStore.getState().setToast(null);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("archiveSession: retained checkout", () => {
  it("shows the server's explanation and keeps the row at the light tier", async () => {
    mockArchiveResponse({
      sessions: [],
      checkoutsRetained: [{ sessionId: "s1", message: "Session archived, but its files were kept" }],
    });

    await useSessionStore.getState().archiveSession("s1");

    expect(useUiStore.getState().toast?.message).toContain("its files were kept");
    expect(useSessionStore.getState().allSessions[0].diskTier).toBe("light");
  });

  it("says nothing, and marks the row evicted, when the checkout was removed", async () => {
    mockArchiveResponse({ sessions: [] });

    await useSessionStore.getState().archiveSession("s1");

    expect(useUiStore.getState().toast).toBeNull();
    expect(useSessionStore.getState().allSessions[0].diskTier).toBe("evicted");
  });
});

describe("a session list request the server refuses", () => {
  it.each(["fetchAllSessions", "refreshSessions"] as const)("%s rejects and keeps the rows", async (action) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "boom" }), { status: 500 })));

    await expect(useSessionStore.getState()[action]()).rejects.toThrow("500");

    expect(useSessionStore.getState().allSessions).toEqual([session]);
    expect(useSessionStore.getState().sessions).toEqual([session]);
  });
});

describe("renameSession", () => {
  it.each([
    ["the server refuses", async () => new Response(JSON.stringify({ error: "Session not found" }), { status: 404 }), "Session not found"],
    ["the request fails", async () => { throw new Error("network down"); }, "network down"],
  ])("keeps the old title and says why when %s", async (_name, answer, reason) => {
    vi.stubGlobal("fetch", vi.fn(answer));

    await useSessionStore.getState().renameSession("s1", "New title");

    expect(useSessionStore.getState().sessions[0].title).toBe("S1");
    expect(useUiStore.getState().toast?.message).toContain(reason);
  });
});

describe("archive and unarchive keep unchanged rows", () => {
  it("keep the object of every row the server returned unchanged", async () => {
    const other = { id: "s2", title: "S2" } as unknown as SessionInfo;
    useSessionStore.setState({ sessions: [session, other] });
    const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

    mockArchiveResponse({ sessions: [copy(other)] });
    await useSessionStore.getState().archiveSession("s1");
    expect(useSessionStore.getState().sessions[0]).toBe(other);

    mockArchiveResponse({ sessions: [copy(session), copy(other)] });
    await useSessionStore.getState().unarchiveSession("s1");
    expect(useSessionStore.getState().sessions[1]).toBe(other);
  });
});
