import { create } from "zustand";
import type {
  EgressAllowlistEntry,
  EgressAllowlistView,
  EgressEnforcementStatus,
  EgressHostGrantOutcome,
  EgressSettings,
} from "../../server/shared/types.js";

interface EgressState {
  loaded: boolean;

  entries: EgressAllowlistEntry[];

  globalEnabled: boolean;

  enforcementActive: boolean;

  enforcementStatus: EgressEnforcementStatus;

  globalLoaded: boolean;

  defaultsCustomized: boolean;

  applyView: (v: EgressAllowlistView) => void;
  load: () => Promise<void>;

  loadGlobal: () => Promise<void>;
  refresh: () => Promise<void>;

  addHost: (host: string) => Promise<EgressHostGrantOutcome | null>;
  removeHost: (host: string) => Promise<void>;
  editHost: (oldHost: string, newHost: string) => Promise<void>;
  restoreDefaults: () => Promise<void>;
}

/** The server stores both spellings as one entry (`normalizeHost` in egress-allowlist.ts). */
const hostKey = (host: string) => host.trim().toLowerCase().replace(/\.+$/, "");

async function postJson(url: string, method: string, body: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  return await res.json().catch(() => null);
}

export const useEgressStore = create<EgressState>((set, get) => ({
  loaded: false,
  entries: [],
  globalEnabled: true,

  enforcementActive: true,
  enforcementStatus: "active",
  globalLoaded: false,
  defaultsCustomized: false,

  applyView: (v) =>

    // fetch mock in an unrelated test, or a transient server error) must never

    set({
      entries: Array.isArray(v?.entries) ? v.entries : [],
      globalEnabled: v?.globalEnabled ?? true,
      enforcementActive: v?.enforcementActive ?? true,
      enforcementStatus: v?.enforcementStatus ?? (v?.enforcementActive ? "active" : "no-sidecar"),
      globalLoaded: true,
      defaultsCustomized: v?.defaultsCustomized ?? false,
      loaded: true,
    }),

  load: async () => {
    const res = await fetch("/api/egress/allowlist");
    if (!res.ok) throw new Error(`Failed to load egress allowlist: ${res.status}`);
    get().applyView((await res.json()) as EgressAllowlistView);
  },

  loadGlobal: async () => {
    if (get().globalLoaded) return;
    try {
      const res = await fetch("/api/egress/settings");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const settings = (await res.json()) as EgressSettings;
      set({
        globalEnabled: settings.globalEnabled,
        enforcementActive: settings.enforcementActive,
        enforcementStatus: settings.enforcementStatus
          ?? (settings.enforcementActive ? "active" : "no-sidecar"),
        globalLoaded: true,
      });
    } catch (err) {

      // Keep the defaults: this value only describes a setting, it gates nothing.
      console.error("[egress] failed to read the workspace default:", err);
    }
  },

  refresh: async () => {
    await get().load();
  },

  /**
   * Resolves with which surfaces the grant reached now and which need a restart (planning#376),
   * or `null` for an empty host or an answer without a `grant`.
   */
  addHost: async (host) => {
    const trimmed = host.trim();
    if (!trimmed) return null;

    const optimistic: EgressAllowlistEntry = {
      host: trimmed,
      source: "user-global",
      removable: true,
    };
    const prev = get().entries;
    if (!prev.some((e) => e.host === trimmed)) set({ entries: [...prev, optimistic] });
    try {
      const body = (await postJson("/api/egress/hosts", "POST", { host: trimmed, scope: "global" })) as {
        grant?: EgressHostGrantOutcome;
      } | null;
      await get().refresh();
      return body?.grant ?? null;
    } catch (err) {
      set({ entries: prev });
      throw err;
    }
  },

  removeHost: async (host) => {
    const prev = get().entries;
    set({ entries: prev.filter((e) => e.host !== host) });
    try {
      await postJson("/api/egress/hosts", "DELETE", { host, scope: "global" });
      await get().refresh();
    } catch (err) {
      set({ entries: prev });
      throw err;
    }
  },

  editHost: async (oldHost, newHost) => {
    const next = newHost.trim();
    if (!next || next === oldHost) return;

    // Add first, so that a failure between the two requests cannot lose a host.
    await postJson("/api/egress/hosts", "POST", { host: next, scope: "global" });
    try {
      if (hostKey(next) !== hostKey(oldHost)) {
        await postJson("/api/egress/hosts", "DELETE", { host: oldHost, scope: "global" });
      }
    } finally {
      await get().refresh();
    }
  },

  restoreDefaults: async () => {
    await postJson("/api/egress/defaults/restore", "POST", {});
    await get().refresh();
  },
}));
