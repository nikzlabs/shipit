import { create, type StoreApi } from "zustand";
import type { RepoInfo } from "../../server/shared/types.js";
import type { PreviewMediaGrants } from "../../server/shared/preview-media.js";
import { allSessionSettingWritesSettled } from "../utils/session-setting-writes.js";
import { randomId } from "../utils/random-id.js";
import { getSavedActiveRepo, saveActiveRepo, getSavedCollapsedRepos, saveCollapsedRepos, getSavedCollapsedParents, saveCollapsedParents, getSavedCollapsedResolved, saveCollapsedResolved, getSavedExpandedResolvedChildren, saveExpandedResolvedChildren, getSavedOpsCollapsed, saveOpsCollapsed, getSavedSandboxCollapsed, saveSandboxCollapsed, getSavedHiddenReposCollapsed, saveHiddenReposCollapsed } from "../utils/local-storage.js";

// Per page load, so a duplicated or second tab never gets this tab's `/new` draft (docs/285 req 13).
const TAB_ID = randomId();

const pendingStatusUpdates = new Map<string, "cloning" | "ready">();

interface RepoState {
  repos: RepoInfo[];
  activeRepoUrl: string | undefined;
  /** Goes up with every list from the server, so an older HTTP answer can give way to it. */
  repoListVersion: number;
  /**
   * The latest known repository of a session, "" for none. A session is in no list
   * before its first message, and can leave every list while its preview is kept.
   */
  sessionRepoUrls: Record<string, string>;
  addRepoDialogOpen: boolean;
  newRepoDialogOpen: boolean;
  collapsedRepos: Set<string>;

  collapsedParents: Set<string>;

  collapsedResolved: Set<string>;
  /**
   * Root session IDs whose RESOLVED spawned children are shown. Note the
   * inversion against {@link collapsedResolved}: a brood's merged/closed
   * children are hidden by default (absence = hidden), because a feature that
   * spawns 10-15 children leaves most of them finished, and the sidebar row
   * for a merged child is dead weight. Persisted to localStorage.
   */
  expandedResolvedChildren: Set<string>;

  opsCollapsed: boolean;

  sandboxCollapsed: boolean;

  hiddenReposCollapsed: boolean;

  setRepos: (repos: RepoInfo[]) => void;
  setActiveRepoUrl: (url: string | undefined) => void;
  setAddRepoDialogOpen: (open: boolean) => void;
  setNewRepoDialogOpen: (open: boolean) => void;
  updateRepoStatus: (url: string, status: "cloning" | "ready") => void;
  updateRepoWarmSession: (url: string, sessionId: string) => void;
  toggleRepoCollapsed: (url: string) => void;
  toggleParentCollapsed: (parentId: string) => void;
  toggleResolvedCollapsed: (url: string) => void;
  toggleResolvedChildrenExpanded: (rootId: string) => void;
  toggleOpsCollapsed: () => void;
  toggleSandboxCollapsed: () => void;
  toggleHiddenReposCollapsed: () => void;
  reset: () => void;

  addRepo: (url: string) => Promise<RepoInfo | null>;
  removeRepo: (url: string) => Promise<boolean>;

  setRepoHidden: (url: string, hidden: boolean) => Promise<boolean>;

  setRepoAllowAgentMerge: (url: string, allow: boolean) => Promise<boolean>;

  setRepoAllowDockerSocket: (url: string, allow: boolean) => Promise<boolean>;

  /**
   * Shows a value only once the server has stored it. Undoing a value set early
   * could give back a permission that another tab took away.
   */
  setRepoPreviewMedia: (url: string, grants: PreviewMediaGrants) => Promise<boolean>;

  setRepoColorIndex: (url: string, colorIndex: number) => Promise<boolean>;

  reorderRepos: (urls: string[]) => Promise<boolean>;

  trustRepo: (url: string) => Promise<boolean>;
  claimSession: (url: string, signal?: AbortSignal) => Promise<{ sessionId: string; sessionDir: string } | null>;
}

/**
 * docs/287 — a **rejected** request is a definitive answer, so the optimistic
 * write is undone. A **thrown** fetch is not: it may have been committed and
 * its response lost, and showing "off" while the database says "on" tells the
 * user a permission is withheld when it is granted. So it re-reads, and reverts
 * only if that fails too.
 */
async function setRepoGrant(
  set: StoreApi<RepoState>["setState"],
  get: StoreApi<RepoState>["getState"],
  field: "allowAgentMerge" | "allowDockerSocket",
  url: string,
  allow: boolean,
): Promise<boolean> {
  const previous = get().repos.find((r) => r.url === url)?.[field] ?? false;
  const apply = (a: boolean) =>
    set((state) => ({
      repos: state.repos.map((r) => (r.url === url ? { ...r, [field]: a } : r)),
    }));
  const revert = () => apply(previous);
  const reconcile = async () => {
    const version = get().repoListVersion;
    try {
      const res = await fetch("/api/repos", { headers: { Accept: "application/json" } });
      if (!res.ok) return false;
      const data = await res.json() as { repos?: RepoInfo[] };
      if (!data.repos) return false;
      if (get().repoListVersion !== version) return true;
      get().setRepos(data.repos);
      return true;
    } catch {
      return false;
    }
  };
  apply(allow);
  try {
    const res = await fetch(`/api/repos/${encodeURIComponent(url)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ [field]: allow }),
    });
    if (!res.ok) {
      revert();
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[repo-store] setting ${field} failed:`, err);
    if (!await reconcile()) revert();
    return false;
  }
}

export const useRepoStore = create<RepoState>((set, get) => ({
  repos: [],
  activeRepoUrl: getSavedActiveRepo(),
  repoListVersion: 0,
  sessionRepoUrls: {},
  addRepoDialogOpen: false,
  newRepoDialogOpen: false,
  collapsedRepos: getSavedCollapsedRepos(),
  collapsedParents: getSavedCollapsedParents(),
  collapsedResolved: getSavedCollapsedResolved(),
  expandedResolvedChildren: getSavedExpandedResolvedChildren(),
  opsCollapsed: getSavedOpsCollapsed(),
  sandboxCollapsed: getSavedSandboxCollapsed(),
  hiddenReposCollapsed: getSavedHiddenReposCollapsed(),

  setRepos: (repos) => {
    const { activeRepoUrl } = get();
    const urls = new Set(repos.map((r) => r.url));

    const nextActive = activeRepoUrl && urls.has(activeRepoUrl)
      ? activeRepoUrl
      : repos[0]?.url;
    if (nextActive !== activeRepoUrl) saveActiveRepo(nextActive);
    set((state) => ({ repos, activeRepoUrl: nextActive, repoListVersion: state.repoListVersion + 1 }));
  },

  setActiveRepoUrl: (url) => {
    saveActiveRepo(url);
    set({ activeRepoUrl: url });
  },

  setAddRepoDialogOpen: (open) => set({ addRepoDialogOpen: open }),

  setNewRepoDialogOpen: (open) => set({ newRepoDialogOpen: open }),

  updateRepoStatus: (url, status) =>
    set((state) => {
      const found = state.repos.some((r) => r.url === url);
      if (!found) {

        pendingStatusUpdates.set(url, status);
        return state;
      }
      pendingStatusUpdates.delete(url);
      return { repos: state.repos.map((r) => (r.url === url ? { ...r, status } : r)) };
    }),

  updateRepoWarmSession: (url, sessionId) =>
    set((state) => ({
      repos: state.repos.map((r) =>
        r.url === url ? { ...r, warmSessionId: sessionId } : r,
      ),
    })),

  toggleRepoCollapsed: (url) =>
    set((state) => {
      const next = new Set(state.collapsedRepos);
      if (next.has(url)) next.delete(url);
      else next.add(url);
      saveCollapsedRepos(next);
      return { collapsedRepos: next };
    }),

  toggleParentCollapsed: (parentId) =>
    set((state) => {
      const next = new Set(state.collapsedParents);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      saveCollapsedParents(next);
      return { collapsedParents: next };
    }),

  toggleResolvedCollapsed: (url) =>
    set((state) => {
      const next = new Set(state.collapsedResolved);
      if (next.has(url)) next.delete(url);
      else next.add(url);
      saveCollapsedResolved(next);
      return { collapsedResolved: next };
    }),

  toggleResolvedChildrenExpanded: (rootId) =>
    set((state) => {
      const next = new Set(state.expandedResolvedChildren);
      if (next.has(rootId)) next.delete(rootId);
      else next.add(rootId);
      saveExpandedResolvedChildren(next);
      return { expandedResolvedChildren: next };
    }),

  toggleOpsCollapsed: () =>
    set((state) => {
      const next = !state.opsCollapsed;
      saveOpsCollapsed(next);
      return { opsCollapsed: next };
    }),

  toggleSandboxCollapsed: () =>
    set((state) => {
      const next = !state.sandboxCollapsed;
      saveSandboxCollapsed(next);
      return { sandboxCollapsed: next };
    }),

  toggleHiddenReposCollapsed: () =>
    set((state) => {
      const next = !state.hiddenReposCollapsed;
      saveHiddenReposCollapsed(next);
      return { hiddenReposCollapsed: next };
    }),

  reset: () => set({ repos: [], activeRepoUrl: undefined, sessionRepoUrls: {}, addRepoDialogOpen: false, newRepoDialogOpen: false }),

  addRepo: async (url) => {
    const version = get().repoListVersion;
    try {
      const res = await fetch("/api/repos", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ url }),
      });
      if (!res.ok) return null;
      const data = await res.json() as { repo?: RepoInfo };
      if (data.repo) {
        const repo = data.repo;

        const buffered = pendingStatusUpdates.get(repo.url);
        if (buffered) {
          repo.status = buffered;
          pendingStatusUpdates.delete(repo.url);
        }
        set((state) => {
          // Each change of the row sends a list, so one that arrived since the request is newer
          // than this answer: the clone can have failed, or another tab removed the repository.
          if (state.repoListVersion !== version) return state;
          const existing = state.repos.findIndex((r) => r.url === repo.url);
          if (existing >= 0) {

            const row = state.repos[existing];
            const merged = {
              ...repo,
              status: row.status === "ready" && repo.status === "cloning" ? "ready" as const : repo.status,
            };
            const updated = [...state.repos];
            updated[existing] = merged;
            return { repos: updated };
          }
          return { repos: [repo, ...state.repos] };
        });
        return data.repo;
      }
      return null;
    } catch (err) {
      console.error("[repo-store] addRepo failed:", err);
      return null;
    }
  },

  reorderRepos: async (urls) => {
    const prevRepos = get().repos;

    const byUrl = new Map(prevRepos.map((r) => [r.url, r]));
    const reordered: RepoInfo[] = [];
    const seen = new Set<string>();
    for (const u of urls) {
      const r = byUrl.get(u);
      if (r) {
        reordered.push(r);
        seen.add(u);
      }
    }
    for (const r of prevRepos) {
      if (!seen.has(r.url)) reordered.push(r);
    }
    set({ repos: reordered });
    // Only the order: the rows can have changed meanwhile, permissions included.
    const restoreOrder = () => {
      const rank = new Map(prevRepos.map((r, i) => [r.url, i]));
      set((state) => ({
        repos: [...state.repos].sort((a, b) => (rank.get(a.url) ?? Infinity) - (rank.get(b.url) ?? Infinity)),
      }));
    };

    try {
      const res = await fetch("/api/repos/order", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ urls }),
      });
      if (!res.ok) {

        restoreOrder();
        return false;
      }
      return true;
    } catch (err) {
      console.error("[repo-store] reorderRepos failed:", err);
      restoreOrder();
      return false;
    }
  },

  removeRepo: async (url) => {
    try {
      const res = await fetch(`/api/repos/${encodeURIComponent(url)}`, {
        method: "DELETE",
        headers: { Accept: "application/json" },
      });
      if (!res.ok) return false;
      set((state) => ({
        repos: state.repos.filter((r) => r.url !== url),
      }));
      return true;
    } catch (err) {
      console.error("[repo-store] removeRepo failed:", err);
      return false;
    }
  },

  setRepoHidden: async (url, hidden) => {
    const apply = (h: boolean) =>
      set((state) => ({ repos: state.repos.map((r) => (r.url === url ? { ...r, hidden: h } : r)) }));

    apply(hidden);
    try {
      const res = await fetch(`/api/repos/${encodeURIComponent(url)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ hidden }),
      });
      if (!res.ok) {
        apply(!hidden);
        return false;
      }
      return true;
    } catch (err) {
      console.error("[repo-store] setRepoHidden failed:", err);
      apply(!hidden);
      return false;
    }
  },

  setRepoAllowAgentMerge: (url, allow) => setRepoGrant(set, get, "allowAgentMerge", url, allow),

  setRepoAllowDockerSocket: (url, allow) => setRepoGrant(set, get, "allowDockerSocket", url, allow),

  setRepoPreviewMedia: async (url, grants) => {
    const version = get().repoListVersion;
    try {
      const res = await fetch(`/api/repos/${encodeURIComponent(url)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(grants),
      });
      if (!res.ok) return false;
      // Do not wait for `repo_list`: a withdrawal must work while the event stream
      // is down. A grant gives way to a list that arrived since, which is newer.
      const current = get().repoListVersion === version;
      const stored = Object.fromEntries(Object.entries(grants).filter(([, allow]) => current || !allow));
      set((state) => ({ repos: state.repos.map((r) => (r.url === url ? { ...r, ...stored } : r)) }));
      return true;
    } catch (err) {
      console.error("[repo-store] setRepoPreviewMedia failed:", err);
      return false;
    }
  },

  setRepoColorIndex: async (url, colorIndex) => {
    const previous = get().repos.find((r) => r.url === url)?.colorIndex;
    const apply = (idx: number | undefined) =>
      set((state) => ({ repos: state.repos.map((r) => (r.url === url ? { ...r, colorIndex: idx } : r)) }));
    /**
     * A revert must only undo OUR optimistic write. Clicking swatch 1 then 2
     * puts two requests in flight; if 2 wins and 1 then fails, an unconditional
     * `apply(previous)` would stomp the newer, server-confirmed color back to
     * the pre-click value — and the authoritative `repo_list` SSE has already
     * been consumed, so nothing corrects it until the next reload. So we only
     * roll back while the store still holds the value this call wrote (and a
     * later `repo_list` broadcast is likewise allowed to win).
     */
    const revert = () => {
      if (get().repos.find((r) => r.url === url)?.colorIndex !== colorIndex) return;
      apply(previous);
    };

    apply(colorIndex);
    try {
      const res = await fetch(`/api/repos/${encodeURIComponent(url)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ colorIndex }),
      });
      if (!res.ok) {
        revert();
        return false;
      }
      return true;
    } catch (err) {
      console.error("[repo-store] setRepoColorIndex failed:", err);
      revert();
      return false;
    }
  },

  trustRepo: async (url) => {
    const version = get().repoListVersion;
    try {
      const res = await fetch("/api/repos/trust", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ url }),
      });
      if (!res.ok) {
        return false;
      }
      const body = await res.json() as { repo?: RepoInfo | null };
      set((state) => ({
        repos: state.repos.map((r) => r.url === url
          ? { ...r, ...(state.repoListVersion === version ? body.repo ?? {} : {}), trusted: true }
          : r),
      }));
      return true;
    } catch (err) {
      console.error("[repo-store] trustRepo failed:", err);
      return false;
    }
  },

  claimSession: async (url, signal) => {
    const { usePreviewStore } = await import("./preview-store.js");
    try {
      // A draft's settings must reach the server before a claim can decide whether to reuse it (docs/285 req 8).
      await allSessionSettingWritesSettled();

      usePreviewStore.getState().initStartupSteps();
      const res = await fetch(`/api/repos/${encodeURIComponent(url)}/claim-session`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ tabId: TAB_ID }),
        signal,
      });
      if (!res.ok) {
        usePreviewStore.getState().clearStartupSteps();
        return null;
      }
      const data = await res.json() as { sessionId: string; sessionDir: string; fetchDurationMs?: number };
      set((state) => ({ sessionRepoUrls: { ...state.sessionRepoUrls, [data.sessionId]: url } }));

      usePreviewStore.getState().setStartupStep({
        stepId: "fetch",
        status: "complete",
        durationMs: data.fetchDurationMs ?? 0,
      });
      return data;
    } catch (err) {
      usePreviewStore.getState().clearStartupSteps();
      if (err instanceof DOMException && err.name === "AbortError") return null;
      console.error("[repo-store] claimSession failed:", err);
      return null;
    }
  },
}));
