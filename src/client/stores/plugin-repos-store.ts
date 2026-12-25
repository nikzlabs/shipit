import { create } from "zustand";
import type { PluginReposSnapshot } from "../../server/shared/plugin-repos.js";
import type { EgressHostGrantOutcome } from "../../server/shared/types.js";
import { useSessionStore } from "./session-store.js";

/**
 * docs/262 — the session-scoped store behind the Plugins tab (plan §3).
 *
 * Session-scoped, not pane-local: the tab's *visibility* and its warn dot are
 * derived from the snapshot, so the data must exist while the pane is closed.
 * Seeded on session change (App keys a fetch on `sessionId`), refetched by the
 * `files_changed` shipit.yaml hook — the server re-reads the config per
 * request, so the browser's copy is the only stale view.
 *
 * Three guards, each for a distinct race (all from the independent review):
 *
 * 1. **Foreign-session responses are dropped** — a response that lands after
 *    the user switched away would gate the tab on another repository.
 * 2. **Latest-wins within one session** — the seeding fetch and one or more
 *    `files_changed` fetches overlap freely, so an older response arriving
 *    last must not overwrite a newer declaration. A monotonic generation
 *    counter, not response order, decides.
 * 3. **`pending` is retried, never cached** — an evicted or mid-restore
 *    checkout cannot answer "what does this repo declare?", and caching its
 *    empty answer would silently cost the session its Plugins tab until the
 *    next shipit.yaml event. Mirrors `declarationsPending` in issues-store.
 */

const PENDING_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 15000, 30000];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Monotonic across ALL fetches, deliberately not per session: a switch away
 * and back must invalidate the older session's in-flight response too, and one
 * counter makes "is this the newest request?" a single comparison.
 */
let fetchGeneration = 0;

export type PluginHostGrantScope = "session" | "global";

/** What one repository's refresh did. `failed` also covers a request that produced no row. */
export interface PluginRepoRefreshOutcome {
  repo: string;
  kind: "activated" | "reinstalled" | "unchanged" | "failed";

  commit: string | null;

  detail?: string;
}

interface PluginReposState {

  snapshot: PluginReposSnapshot | null;
  /** Which session `snapshot` belongs to — read alongside it, never on its own. */
  forSessionId: string | null;
  fetchSnapshot: (sessionId: string) => Promise<void>;

  allowHost: (host: string, scope: PluginHostGrantScope) => Promise<EgressHostGrantOutcome | null>;

  refreshRepo: (repoName: string) => Promise<PluginRepoRefreshOutcome>;
  reset: () => void;
}

export const usePluginReposStore = create<PluginReposState>((set, get) => ({
  snapshot: null,
  forSessionId: null,

  fetchSnapshot: async (sessionId: string) => {

    if (useSessionStore.getState().sessionId !== sessionId) return;
    const generation = ++fetchGeneration;
    const applied = await fetchOnce(sessionId, generation, set);

    if (applied && (applied.pending || applied.activating)) {
      void retryWhilePending(sessionId, generation, set);
    }
  },

  /**
   * A plugin declaration never widens reach by itself (docs/262-plugins req 24). The egress
   * route refuses session containers and untrusted browser origins (planning#370), but it
   * cannot tell a click from other code on an allowed origin. Refetches after a failed grant
   * too: a 503 can mean "saved but not live". For a global add, the session is only a reporting
   * hint.
   */
  allowHost: async (host: string, scope: PluginHostGrantScope) => {
    const sessionId = get().forSessionId;
    const trimmed = host.trim();
    if (!sessionId || !trimmed) return null;
    try {
      const res = await fetch("/api/egress/hosts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          scope === "global"
            ? { host: trimmed, scope: "global", session: sessionId }
            : { host: trimmed, scope: sessionId },
        ),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { grant?: EgressHostGrantOutcome };
      return body?.grant ?? null;
    } finally {
      await get().fetchSnapshot(sessionId);
    }
  },

  /**
   * Same route as `shipit plugin refresh`, so that there is one activation path. Never throws,
   * and refetches on failure too, because a failed refresh changes the card.
   */
  refreshRepo: async (repoName: string) => {
    const sessionId = get().forSessionId;
    if (!sessionId) {
      return { repo: repoName, kind: "failed", commit: null, detail: "No active session." };
    }
    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/plugin/refresh`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ repo: repoName }),
        },
      );
      const body = (await res.json().catch(() => ({}))) as {
        rows?: unknown;
        error?: unknown;
      };
      if (!res.ok || typeof body.error === "string") {
        const detail = typeof body.error === "string" ? body.error : `HTTP ${res.status}`;
        return { repo: repoName, kind: "failed", commit: null, detail };
      }
      const row = Array.isArray(body.rows) ? (body.rows[0] as Record<string, unknown> | undefined) : undefined;
      // An answer without a row is reported as a failure, not shown as success.
      if (!row) {
        return {
          repo: repoName,
          kind: "failed",
          commit: null,
          detail: "ShipIt reported nothing for this repository. Try again in a moment.",
        };
      }
      return toOutcome(repoName, row);
    } catch (err) {
      console.warn("[plugin-repos] refresh failed:", err);
      return { repo: repoName, kind: "failed", commit: null, detail: String(err) };
    } finally {
      await get().fetchSnapshot(sessionId);
    }
  },

  reset: () => {

    fetchGeneration++;
    set({ snapshot: null, forSessionId: null });
  },
}));

function toOutcome(repo: string, row: Record<string, unknown>): PluginRepoRefreshOutcome {
  const commit = typeof row.after === "string" ? row.after : null;
  const detail = typeof row.detail === "string" ? row.detail : undefined;
  const kind: PluginRepoRefreshOutcome["kind"] = row.status === "failed"
    ? "failed"
    : row.reinstalled === true
      ? "reinstalled"
      : row.status === "activated"
        ? "activated"
        : "unchanged";
  return { repo, kind, commit, ...(detail ? { detail } : {}) };
}

type SetState = (partial: Partial<PluginReposState>) => void;

async function fetchOnce(
  sessionId: string,
  generation: number,
  set: SetState,
): Promise<PluginReposSnapshot | null> {
  try {
    const res = await fetch(`/api/plugin-repos?sessionId=${encodeURIComponent(sessionId)}`);
    if (!res.ok) return null;
    const snapshot = (await res.json()) as PluginReposSnapshot;
    if (generation !== fetchGeneration) return null;
    if (useSessionStore.getState().sessionId !== sessionId) return null;
    set({ snapshot, forSessionId: sessionId });
    return snapshot;
  } catch (err) {
    console.warn("[plugin-repos]", err);
    return null;
  }
}

async function retryWhilePending(
  sessionId: string,
  generation: number,
  set: SetState,
): Promise<void> {
  for (const delayMs of PENDING_RETRY_DELAYS_MS) {
    await sleep(delayMs);
    if (generation !== fetchGeneration) return;
    if (useSessionStore.getState().sessionId !== sessionId) return;
    const snapshot = await fetchOnce(sessionId, generation, set);

    if (!snapshot) return;
    if (!snapshot.pending && !snapshot.activating) return;
  }
}

export function snapshotForSession(
  state: PluginReposState,
  sessionId: string | null | undefined,
): PluginReposSnapshot | null {
  if (!sessionId || state.forSessionId !== sessionId) return null;
  return state.snapshot;
}

export function pluginsTabVisible(snapshot: PluginReposSnapshot | null): boolean {
  if (!snapshot) return false;
  return snapshot.declared || snapshot.warnings.length > 0;
}

/**
 * Whether something needs the user. Optional gaps do not count, because the plugin works
 * without them; neither does the `declared` status.
 */
export function pluginsAttention(snapshot: PluginReposSnapshot | null): boolean {
  if (!snapshot) return false;
  return (
    snapshot.warnings.length > 0 ||
    snapshot.repos.some(
      (r) =>
        r.issues.length > 0 ||
        // An older server may omit `credentials` and `hosts`.
        r.uses.some((u) => (u.credentials ?? []).some((c) => !c.satisfied && !c.optional)) ||
        r.uses.some((u) => (u.hosts ?? []).some((h) => h.reach !== "allowed" && !h.optional)),
    )
  );
}
