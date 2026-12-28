/**
 * MCP server store (docs/088-mcp-integration).
 *
 * Mirrors the account-level MCP server configs from the server and exposes
 * CRUD + connectivity-test actions that round-trip through `/api/mcp-servers`.
 * Per-server runtime state (loaded / failed / crashed) arrives separately via
 * `mcp_server_status` WS messages and is merged into `statuses`.
 *
 * Server config blobs hold `$secret:` placeholders only — raw secret values
 * are never returned by the API, so this store never holds them.
 */

import { create } from "zustand";
import type {
  McpServerConfig,
  McpServerState,
  McpTestResult,
  McpOAuthStatus,
  McpServerSignIn,
} from "../../server/shared/types.js";
import { requestJson } from "../utils/request-json.js";

export interface McpOAuthProviderInfo {
  id: string;
  label: string;
  description?: string;
  mcpUrl: string;
  defaultServerName: string;
  status: McpOAuthStatus;
}

/** What the user confirms before the login page of a server they added opens. */
export interface McpSignInRequest {
  authorizeUrl: string;
  source: string;
  prompt: { serverHost: string; loginHost: string; tokenHost: string; scopes: string[] };
  /** docs/344-mcp-server-sign-in req 10: the user pastes back the address the login ends on. */
  pasteBack?: boolean;
}

export interface McpServerStatusEntry {
  state: McpServerState;
  reason?: string;
}

interface McpState {
  servers: McpServerConfig[];

  /** By server name; a server that is not signed in to has no entry. */
  signIns: Record<string, McpServerSignIn>;

  statuses: Record<string, McpServerStatusEntry>;
  loading: boolean;

  error: string | null;

  oauthProviders: McpOAuthProviderInfo[];
  oauthLoading: boolean;

  oauthError: string | null;

  /** Resolves the error this read hit, if any; `error` can be another action's. */
  fetchServers: () => Promise<string | null>;
  /**
   * Add a server. `config` carries `$secret:` placeholders; `secrets` maps
   * `mcp__<name>__*` keys to raw values (stored server-side, never echoed).
   */
  addServer: (config: McpServerConfig, secrets?: Record<string, string>) => Promise<void>;
  /** docs/358 — keys ShipIt just made, by server name, until the user has taken them. Never read back. */
  newRelayKeys: Record<string, string>;
  renewRelayKey: (id: string) => Promise<void>;
  forgetRelayKey: (id: string) => void;
  updateServer: (
    id: string,
    config: McpServerConfig,
    secrets?: Record<string, string>,
  ) => Promise<void>;
  removeServer: (id: string) => Promise<void>;
  testServer: (id: string) => Promise<McpTestResult>;

  applyStatus: (name: string, state: McpServerState, reason?: string) => void;

  clearStatus: (name: string) => void;

  reset: () => void;

  fetchOAuthProviders: () => Promise<void>;

  startOAuthFlow: (source: string) => Promise<{ ok: boolean; message?: string }>;

  disconnectOAuth: (source: string) => Promise<void>;

  requestSignIn: (name: string) => Promise<McpSignInRequest>;

  /** Must run in the click: the browser blocks a window that no click opened. */
  completeSignIn: (
    name: string,
    request: McpSignInRequest,
    cancelled: AbortSignal,
  ) => Promise<{ ok: boolean; message?: string }>;

  /** Resolves the matching `completeSignIn` through the sign-in channel; throws the server's reason. */
  finishSignInFromAddress: (name: string, source: string, address: string) => Promise<void>;

  disconnectServer: (name: string) => Promise<void>;
}

const initialState = {
  servers: [],
  signIns: {},
  statuses: {},
  newRelayKeys: {},
  loading: false,
  error: null,
  oauthProviders: [],
  oauthLoading: false,
  oauthError: null,
};

export const useMcpStore = create<McpState>((set, get) => ({
  ...initialState,

  fetchServers: async () => {
    // An older read that answers last would put back a list from before a sign-in.
    const read = ++latestServerRead;
    set({ loading: true, error: null });
    try {
      const { servers, signIns } = await requestJson<{
        servers: McpServerConfig[];
        signIns?: Record<string, McpServerSignIn>;
      }>("GET", "/api/mcp-servers");
      if (read === latestServerRead) set({ servers, signIns: signIns ?? {}, loading: false });
      return null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (read !== latestServerRead) return null;
      set({ loading: false, error: message });
      return message;
    }
  },

  addServer: async (config, secrets) => {
    set({ error: null });
    try {
      const { server, relayKey } = await requestJson<{ server: McpServerConfig; relayKey?: string }>(
        "POST",
        "/api/mcp-servers",
        { config, secrets },
      );
      set((s) => ({
        servers: [...s.servers, server].sort((a, b) => a.name.localeCompare(b.name)),
        ...(relayKey !== undefined ? { newRelayKeys: { ...s.newRelayKeys, [server.name]: relayKey } } : {}),
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
      throw err;
    }
  },

  renewRelayKey: async (id) => {
    // The answers of two renewals can arrive in either order, and only the later key is in use.
    if (renewingRelayKeys.has(id)) return;
    renewingRelayKeys.add(id);
    set({ error: null });
    try {
      const { relayKey } = await requestJson<{ relayKey: string }>(
        "POST",
        `/api/mcp-servers/${encodeURIComponent(id)}/relay-key`,
      );
      set((s) => ({ newRelayKeys: { ...s.newRelayKeys, [id]: relayKey } }));
      get().clearStatus(id);
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      renewingRelayKeys.delete(id);
    }
  },

  forgetRelayKey: (id) => {
    set((s) => ({
      newRelayKeys: Object.fromEntries(Object.entries(s.newRelayKeys).filter(([name]) => name !== id)),
    }));
  },

  updateServer: async (id, config, secrets) => {
    set({ error: null });
    try {
      const { server } = await requestJson<{ server: McpServerConfig }>(
        "PUT",
        `/api/mcp-servers/${encodeURIComponent(id)}`,
        { config, secrets },
      );
      set((s) => ({
        servers: s.servers
          .filter((srv) => srv.name !== id)
          .concat(server)
          .sort((a, b) => a.name.localeCompare(b.name)),
        newRelayKeys: Object.fromEntries(
          Object.entries(s.newRelayKeys).map(([name, key]) => [name === id ? server.name : name, key]),
        ),
      }));
      // An edit can end a sign-in, and a rename moves it.
      if (get().signIns[id]) await get().fetchServers();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
      throw err;
    }
  },

  removeServer: async (id) => {
    set({ error: null });
    try {
      await requestJson("DELETE", `/api/mcp-servers/${encodeURIComponent(id)}`);
      set((s) => {
        const without = <T>(record: Record<string, T>): Record<string, T> =>
          Object.fromEntries(Object.entries(record).filter(([name]) => name !== id));
        return {
          servers: s.servers.filter((srv) => srv.name !== id),
          statuses: without(s.statuses),
          signIns: without(s.signIns),
          newRelayKeys: without(s.newRelayKeys),
        };
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
      throw err;
    }
  },

  testServer: async (id) => {
    const result = await requestJson<McpTestResult>(
      "POST",
      `/api/mcp-servers/${encodeURIComponent(id)}/test`,
    );

    if (result.ok) {
      get().applyStatus(id, "loaded");
    } else {
      get().applyStatus(id, "failed", result.error);
    }
    return result;
  },

  applyStatus: (name, state, reason) => {
    set((s) => ({ statuses: { ...s.statuses, [name]: { state, reason } } }));
  },

  clearStatus: (name) => {
    set((s) => {
      if (!(name in s.statuses)) return s;
      const { [name]: _dropped, ...rest } = s.statuses;
      return { statuses: rest };
    });
  },

  reset: () => set(initialState),

  fetchOAuthProviders: async () => {
    set({ oauthLoading: true, oauthError: null });
    try {
      const { providers } = await requestJson<{ providers?: McpOAuthProviderInfo[] }>(
        "GET",
        "/api/mcp-servers/oauth/providers",
      );

      set({ oauthProviders: providers ?? [], oauthLoading: false });
    } catch (err) {
      set({
        oauthLoading: false,
        oauthError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  startOAuthFlow: async (source) => {
    set({ oauthError: null });
    try {
      const { authorizeUrl } = await requestJson<{ authorizeUrl: string; state: string }>(
        "POST",
        "/api/mcp-servers/oauth/start",
        { source },
      );

      const popup = window.open(
        authorizeUrl,
        `shipit-mcp-oauth-${source}`,
        "width=520,height=720,popup=yes",
      );
      if (!popup) {
        const msg = "Popup was blocked. Allow popups for ShipIt and try again.";
        set({ oauthError: msg });
        return { ok: false, message: msg };
      }
      const result = await waitForOAuthCallback(source, popup);

      await get().fetchOAuthProviders();
      if (!result.ok && result.message) {
        set({ oauthError: result.message });
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ oauthError: message });
      return { ok: false, message };
    }
  },

  disconnectOAuth: async (source) => {
    set({ oauthError: null });
    try {
      await requestJson("DELETE", `/api/mcp-servers/oauth/${encodeURIComponent(source)}`);
      await get().fetchOAuthProviders();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ oauthError: message });
      throw err;
    }
  },

  requestSignIn: (name) =>
    requestJson<McpSignInRequest>("POST", `/api/mcp-servers/${encodeURIComponent(name)}/sign-in`),

  completeSignIn: async (name, signIn, cancelled) => {
    // A tab, not a popup, for a paste-back: the user copies the address from its address bar.
    const popup = window.open(
      "about:blank",
      `shipit-mcp-sign-in-${name}`,
      signIn.pasteBack ? undefined : "width=520,height=720,popup=yes",
    );
    if (!popup) return { ok: false, message: "Popup was blocked. Allow popups for ShipIt and try again." };
    const result = waitForSignIn(signIn.source, cancelled);
    // The login page is a site ShipIt does not know: it must not be able to navigate ShipIt's tab.
    popup.opener = null;
    popup.location.href = signIn.authorizeUrl;
    const outcome = await result;
    popup.close();
    if (outcome.ok) get().clearStatus(name);
    await get().fetchServers();
    return outcome;
  },

  finishSignInFromAddress: async (name, source, address) => {
    const result = await requestJson<{ ok: boolean; message?: string; signIn?: McpServerSignIn }>(
      "POST",
      `/api/mcp-servers/${encodeURIComponent(name)}/sign-in/finish`,
      { address },
    );
    const { signIn } = result;
    if (signIn) set((s) => ({ signIns: { ...s.signIns, [name]: signIn } }));
    // For other tabs that wait on the same sign-in.
    const channel = new BroadcastChannel(SIGN_IN_CHANNEL);
    channel.postMessage({ source, ok: result.ok, ...(result.message !== undefined ? { message: result.message } : {}) });
    channel.close();
    get().clearStatus(name);
    await get().fetchServers();
  },

  disconnectServer: async (name) => {
    await requestJson("DELETE", `/api/mcp-servers/${encodeURIComponent(name)}/sign-in`);
    get().clearStatus(name);
    await get().fetchServers();
  },
}));

let latestServerRead = 0;
const renewingRelayKeys = new Set<string>();

const SIGN_IN_CHANNEL = "shipit-mcp-oauth";
// How long the server keeps a started sign-in.
const SIGN_IN_LIMIT_MS = 10 * 60 * 1000;

/**
 * Does not watch whether the window is closed: a login page that isolates itself
 * (`Cross-Origin-Opener-Policy`) reads as closed while the user signs in to it.
 */
function waitForSignIn(
  source: string,
  cancelled: AbortSignal,
): Promise<{ ok: boolean; message?: string }> {
  return new Promise((resolve) => {
    const channel = new BroadcastChannel(SIGN_IN_CHANNEL);
    const finish = (result: { ok: boolean; message?: string }): void => {
      clearTimeout(limit);
      channel.close();
      resolve(result);
    };
    const limit = setTimeout(() => {
      finish({ ok: false, message: "The sign-in was not finished in 10 minutes. Connect again." });
    }, SIGN_IN_LIMIT_MS);
    channel.onmessage = (ev: MessageEvent<unknown>) => {
      const data = ev.data as { source?: unknown; ok?: unknown; message?: unknown } | null;
      if (data?.source !== source) return;
      finish({
        ok: data.ok === true,
        ...(typeof data.message === "string" ? { message: data.message } : {}),
      });
    };
    cancelled.addEventListener("abort", () => finish({ ok: false }), { once: true });
  });
}

function waitForOAuthCallback(
  source: string,
  popup: Window,
): Promise<{ ok: boolean; message?: string }> {
  return new Promise((resolve) => {
    function cleanup() {
      window.removeEventListener("message", onMessage);
      clearInterval(poll);
    }
    function onMessage(ev: MessageEvent<unknown>) {
      if (ev.origin !== window.location.origin) return;
      const data = ev.data;
      if (
        !data ||
        typeof data !== "object" ||
        (data as { type?: string }).type !== "shipit-mcp-oauth-result"
      ) {
        return;
      }
      const payload = data as { ok?: boolean; source?: string; message?: string };
      if (payload.source !== source) return;
      cleanup();
      try {
        popup.close();
      } catch {
        /* ignore */
      }
      resolve({
        ok: Boolean(payload.ok),
        ...(payload.message !== undefined ? { message: payload.message } : {}),
      });
    }
    window.addEventListener("message", onMessage);

    const poll = setInterval(() => {
      if (popup.closed) {
        cleanup();
        resolve({ ok: false, message: "Authentication window was closed." });
      }
    }, 500);
  });
}
