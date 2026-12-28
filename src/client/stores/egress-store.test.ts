import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useEgressStore } from "./egress-store.js";
import type { EgressAllowlistEntry, EgressAllowlistView } from "../../server/shared/types.js";

function stubFetch(initial: { entries: EgressAllowlistEntry[]; globalEnabled?: boolean }) {
  let entries = [...initial.entries];
  const globalEnabled = initial.globalEnabled ?? true;
  const calls: { url: string; method: string; body?: Record<string, unknown> }[] = [];

  const view = (): EgressAllowlistView => ({
    entries: [...entries],
    globalEnabled,
    enforcementActive: true,
    enforcementStatus: "active",
    session: null,
    defaultsCustomized: false,
  });

  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : undefined;
    calls.push({ url, method, body });
    if (url.startsWith("/api/egress/allowlist") && method === "GET") {
      return { ok: true, status: 200, json: async () => view() } as Response;
    }
    if (url === "/api/egress/hosts" && method === "POST") {
      const host = body?.host as string;
      if (!entries.some((e) => e.host === host)) entries.push({ host, source: "user-global", removable: true });
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }
    if (url === "/api/egress/hosts" && method === "DELETE") {
      entries = entries.filter((e) => e.host !== body?.host);
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }
    if (url === "/api/egress/defaults/restore" && method === "POST") {
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }
    return { ok: false, status: 500, json: async () => ({}) } as Response;
  });
  vi.stubGlobal("fetch", impl);
  const storeElsewhere = (host: string) => { entries = [...entries, user(host)]; };
  return { calls, storeElsewhere };
}

/** Holds every write until the returned function is called. */
function holdWrites(): () => void {
  const answer = globalThis.fetch;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method) await gate;
    return answer(url, init);
  });
  return release;
}

const builtin = (host: string): EgressAllowlistEntry => ({ host, source: "builtin", removable: false });
const user = (host: string): EgressAllowlistEntry => ({ host, source: "user-global", removable: true });

describe("egress-store", () => {
  beforeEach(() => {
    useEgressStore.setState({ loaded: false, entries: [], globalEnabled: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("load() fetches the effective view and applies entries + toggle", async () => {
    stubFetch({ entries: [builtin(".github.com"), user("a.com")], globalEnabled: false });
    await useEgressStore.getState().load();
    const s = useEgressStore.getState();
    expect(s.loaded).toBe(true);
    expect(s.globalEnabled).toBe(false);
    expect(s.entries.map((e) => e.host)).toEqual([".github.com", "a.com"]);
  });

  it("addHost() optimistically shows the host then reconciles", async () => {
    const { calls, storeElsewhere } = stubFetch({ entries: [] });
    await useEgressStore.getState().load();
    storeElsewhere("other.com");
    const release = holdWrites();
    const adding = useEgressStore.getState().addHost("api.example.com");
    expect(useEgressStore.getState().entries.map((e) => e.host)).toEqual(["api.example.com"]);
    release();
    await adding;
    expect(useEgressStore.getState().entries.map((e) => e.host)).toEqual(["other.com", "api.example.com"]);
    const post = calls.find((c) => c.method === "POST");
    expect(post?.body).toEqual({ host: "api.example.com", scope: "global" });
  });

  it("addHost ignores a blank host", async () => {
    const { calls } = stubFetch({ entries: [] });
    await useEgressStore.getState().load();
    await useEgressStore.getState().addHost("  ");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("removeHost() optimistically removes and DELETEs at the right scope", async () => {
    const { calls, storeElsewhere } = stubFetch({ entries: [user("a.com")] });
    await useEgressStore.getState().load();
    storeElsewhere("other.com");
    const release = holdWrites();
    const removing = useEgressStore.getState().removeHost("a.com");
    expect(useEgressStore.getState().entries).toEqual([]);
    release();
    await removing;
    expect(useEgressStore.getState().entries.map((e) => e.host)).toEqual(["other.com"]);
    expect(calls.find((c) => c.method === "DELETE")?.body).toEqual({ host: "a.com", scope: "global" });
  });

  it("editHost() removes the old host and adds the new one", async () => {
    const { calls } = stubFetch({ entries: [user("old.com")] });
    await useEgressStore.getState().load();
    await useEgressStore.getState().editHost("old.com", "new.com");
    const hosts = useEgressStore.getState().entries.map((e) => e.host);
    expect(hosts).toContain("new.com");
    expect(hosts).not.toContain("old.com");
    expect(calls.some((c) => c.method === "DELETE" && c.body?.host === "old.com")).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.body?.host === "new.com")).toBe(true);
  });

  it("editHost() keeps the old host when the new one cannot be added", async () => {
    const { calls } = stubFetch({ entries: [user("old.com")] });
    await useEgressStore.getState().load();
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      init?.method === "POST" ? Promise.reject(new Error("network")) : answer(url, init));

    await expect(useEgressStore.getState().editHost("old.com", "new.com")).rejects.toThrow("network");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  // The server drops case and trailing dots, so removing the old host would leave none.
  it.each(["A.com.", "..."])("editHost() writes nothing when the new host is the same one or none (%s)", async (next) => {
    const { calls } = stubFetch({ entries: [user("a.com")] });
    await useEgressStore.getState().load();
    await useEgressStore.getState().editHost("a.com", next);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("restoreDefaults() POSTs the restore endpoint and refreshes", async () => {
    const { calls } = stubFetch({ entries: [] });
    await useEgressStore.getState().load();
    await useEgressStore.getState().restoreDefaults();
    expect(calls.some((c) => c.url === "/api/egress/defaults/restore" && c.method === "POST")).toBe(true);
  });
});
