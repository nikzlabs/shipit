import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor, cleanup } from "@testing-library/react";
import {
  useSessionNetworkMode,
  notifySessionNetworkModeChanged,
  _resetSessionNetworkModeClock,
} from "./useSessionNetworkMode.js";
import { beginSessionSettingWrite } from "../utils/session-setting-writes.js";
import type { EgressSessionSettings } from "../../server/shared/types.js";

function settings(over: Partial<EgressSessionSettings> = {}): EgressSessionSettings {
  return {
    sessionId: "s1",
    override: null,
    hosts: [],
    effectiveContained: true,
    globalEnabled: true,
    enforcementActive: true,
    enforcementStatus: "active",
    startedContained: null,
    pendingRestart: false,
    agentRestartRebuildsServices: false,
    ...over,
  };
}

/**
 * Holds each PUT until the test responds to it, and answers GET with `stored`. A PUT changes
 * `stored` only with `storeOnPut`; otherwise the test sets it.
 */
function stubEgressServer({ storeOnPut = false } = {}) {
  type Override = EgressSessionSettings["override"];
  const ok = (override: Override) =>
    ({ ok: true, status: 200, json: async () => settings({ override }) }) as Response;
  const server: {
    stored: Override;
    puts: { override: Override; respond: (answer: Override | 500) => void }[];
  } = { stored: null, puts: [] };
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method !== "PUT") return ok(server.stored);
    const { override } = JSON.parse(init.body as string) as { override: Override };
    if (storeOnPut) server.stored = override;
    return new Promise<Response>((resolve) => {
      server.puts.push({
        override,
        respond: (answer) => { resolve(answer === 500 ? { ok: false, status: 500 } as Response : ok(answer)); },
      });
    });
  }));
  return server;
}

afterEach(cleanup);

describe("useSessionNetworkMode (docs/285)", () => {
  beforeEach(() => {
    _resetSessionNetworkModeClock();
    vi.restoreAllMocks();
  });

  it("keeps Send barred while an EARLIER write is still rebuilding", async () => {

    const server = stubEgressServer();

    const { result } = renderHook(() => useSessionNetworkMode("s1"));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => { result.current.setMode("contained"); });
    act(() => { result.current.setMode("open"); });
    await waitFor(() => expect(server.puts).toHaveLength(2));
    expect(result.current.saving).toBe(true);

    await act(async () => {
      server.puts[1].respond(false);
    });
    // …and the barrier must NOT open: the first write is still rebuilding.
    expect(result.current.saving).toBe(true);

    await act(async () => {
      server.puts[0].respond(true);
    });
    await waitFor(() => expect(result.current.saving).toBe(false));
  });

  it("reverts a failed write to the SERVER's value, not the last optimistic one", async () => {
    // The two writes must overlap, or the wrong fallback also looks right.
    const server = stubEgressServer();

    const { result } = renderHook(() => useSessionNetworkMode("s1"));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.mode).toBe("inherit");

    act(() => { result.current.setMode("contained"); });
    act(() => { result.current.setMode("open"); });
    expect(result.current.mode).toBe("open");
    await waitFor(() => expect(server.puts).toHaveLength(2));

    await act(async () => {
      server.puts[0].respond(500);
      server.puts[1].respond(500);
      await Promise.resolve();
    });

    await waitFor(() => expect(result.current.saving).toBe(false));
    expect(result.current.mode).toBe("inherit");
  });

  it("does not release Send past a write the server DID accept", async () => {
    const server = stubEgressServer();

    const { result } = renderHook(() => useSessionNetworkMode("s1"));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => { result.current.setMode("open"); });
    act(() => { result.current.setMode("contained"); });
    await waitFor(() => expect(server.puts).toHaveLength(2));

    await act(async () => {
      server.stored = false;
      server.puts[0].respond(false);
      await Promise.resolve();
    });

    await act(async () => {
      server.puts[1].respond(500);
      await Promise.resolve();
    });

    await waitFor(() => expect(result.current.saving).toBe(false));
    // The truth is Open, and that is what the control must show.
    expect(result.current.mode).toBe("open");
  });

  it("drops a response for a session it has navigated away from", async () => {

    let releaseA: (() => void) | null = null;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/s1")) {
        await new Promise<void>((r) => { releaseA = r; });
        return { ok: true, status: 200, json: async () => settings({ sessionId: "s1", override: false }) } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => settings({ sessionId: "s2", override: true }),
      } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result, rerender } = renderHook(({ id }: { id: string }) => useSessionNetworkMode(id), {
      initialProps: { id: "s1" },
    });
    rerender({ id: "s2" });
    await waitFor(() => expect(result.current.mode).toBe("contained"));

    // A's slow answer arrives now. It must not overwrite B.
    await act(async () => {
      releaseA?.();
      await Promise.resolve();
    });
    expect(result.current.mode).toBe("contained");
  });

  it("bars Send while a write is in flight and releases it on success", async () => {
    // GET must reflect what the PUT stored, as the real server does.
    const server = stubEgressServer({ storeOnPut: true });

    const { result } = renderHook(() => useSessionNetworkMode("s1"));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => { result.current.setMode("contained"); });

    expect(result.current.saving).toBe(true);

    await act(async () => {
      server.puts[0].respond(true);
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.saving).toBe(false));
    expect(result.current.mode).toBe("contained");
  });

  it("converges on the SERVER's value when responses arrive out of issue order", async () => {

    const server = stubEgressServer();

    const { result } = renderHook(() => useSessionNetworkMode("s1"));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => { result.current.setMode("contained") });                 
    act(() => { result.current.setMode("open") });                       
    await waitFor(() => expect(server.puts).toHaveLength(2));

    server.stored = server.puts[1].override;
    await act(async () => {
      server.puts[1].respond(server.stored);
      await Promise.resolve();
    });
    server.stored = server.puts[0].override;
    await act(async () => {
      server.puts[0].respond(server.stored);
      await Promise.resolve();
    });

    await waitFor(() => expect(result.current.saving).toBe(false));

    expect(result.current.mode).toBe("contained");
  });
});

describe("useSessionNetworkMode — writes from another surface (docs/285 req 12)", () => {
  beforeEach(() => {
    _resetSessionNetworkModeClock();
    vi.restoreAllMocks();
  });

  it("bars the composer's Send while the Session settings dialog's write is in flight", async () => {
    const server = stubEgressServer({ storeOnPut: true });

    // The dialog opens after the composer has loaded, as in the app.
    const composer = renderHook(() => useSessionNetworkMode("s1"));
    await waitFor(() => expect(composer.result.current.loaded).toBe(true));
    const dialog = renderHook(() => useSessionNetworkMode("s1"));
    await waitFor(() => expect(dialog.result.current.loaded).toBe(true));

    act(() => { dialog.result.current.setMode("contained"); });
    expect(composer.result.current.saving).toBe(true);

    await act(async () => {
      server.puts[0].respond(true);
      await Promise.resolve();
    });
    await waitFor(() => expect(composer.result.current.saving).toBe(false));
    await waitFor(() => expect(composer.result.current.mode).toBe("contained"));
  });

  it("refreshes the composer when the dialog closes before its write lands", async () => {
    const server = stubEgressServer({ storeOnPut: true });

    const composer = renderHook(() => useSessionNetworkMode("s1"));
    await waitFor(() => expect(composer.result.current.loaded).toBe(true));
    const dialog = renderHook(({ id }: { id: string | null }) => useSessionNetworkMode(id), {
      initialProps: { id: "s1" as string | null },
    });
    await waitFor(() => expect(dialog.result.current.loaded).toBe(true));

    act(() => { dialog.result.current.setMode("open"); });
    dialog.rerender({ id: null });

    await act(async () => {
      server.puts[0].respond(false);
      await Promise.resolve();
    });
    await waitFor(() => expect(composer.result.current.mode).toBe("open"));
  });

  it("bars Send while an SSH grant write is in flight", () => {
    vi.stubGlobal("fetch", vi.fn(async () => (
      { ok: true, status: 200, json: async () => settings() } as Response
    )));
    const composer = renderHook(() => useSessionNetworkMode("s1"));

    let end: () => void = () => {};
    act(() => { end = beginSessionSettingWrite("s1"); });
    expect(composer.result.current.saving).toBe(true);
    act(() => { end(); });
    expect(composer.result.current.saving).toBe(false);
  });
});

describe("useSessionNetworkMode — the barrier only opens on a known value (docs/285)", () => {
  beforeEach(() => {
    _resetSessionNetworkModeClock();
    vi.restoreAllMocks();
  });

  it("stays barred when the recovery read ALSO fails", async () => {

    let allowGet = true;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") return { ok: false, status: 500 } as Response;
      if (!allowGet) return { ok: false, status: 503 } as Response;
      return { ok: true, status: 200, json: async () => settings() } as Response;
    }));

    const { result } = renderHook(() => useSessionNetworkMode("s1"));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    allowGet = false;
    await act(async () => {
      result.current.setMode("contained");
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.mode).toBe("contained"));

    expect(result.current.saving).toBe(true);
  });

  it("lets a later read win over an earlier one that returns after it", async () => {

    const gets: ((v: Response) => void)[] = [];
    vi.stubGlobal("fetch", vi.fn(async () => new Promise<Response>((r) => { gets.push(r); })));

    const { result } = renderHook(() => useSessionNetworkMode("s1"));
    await waitFor(() => expect(gets).toHaveLength(1));

    act(() => { notifySessionNetworkModeChanged("s1"); });
    await waitFor(() => expect(gets).toHaveLength(2));

    await act(async () => {
      gets[1]?.({ ok: true, status: 200, json: async () => settings({ override: false }) } as Response);
      await Promise.resolve();
    });
    await act(async () => {
      gets[0]?.({ ok: true, status: 200, json: async () => settings({ override: null }) } as Response);
      await Promise.resolve();
    });

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.mode).toBe("open");
  });
});
