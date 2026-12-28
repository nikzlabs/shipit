

import { create } from "zustand";
import { CONTAINER_WORKSPACE_DIR } from "../../server/shared/fs-constants.js";
import { useSessionStore } from "./session-store.js";
import {
  getSavedActivePresentBySession,
  saveActivePresentBySession,
} from "../utils/local-storage.js";

const lastViewedBySession = new Map<string, string>(
  Object.entries(getSavedActivePresentBySession()),
);

function persistLastViewed(): void {
  saveActivePresentBySession(Object.fromEntries(lastViewedBySession));
}

function rememberActive(presentId: string | undefined): void {
  const sessionId = useSessionStore.getState().sessionId;
  if (sessionId && presentId && lastViewedBySession.get(sessionId) !== presentId) {
    lastViewedBySession.set(sessionId, presentId);
    persistLastViewed();
  }
}

export interface Presentation {
  presentId: string;
  mimeType: string;
  title?: string;

  filePath: string;
  createdAt: string;

  inline?: boolean;

  content?: string;
}

type PresentationMeta = Omit<Presentation, "content">;

type ListChange = (list: PresentationMeta[]) => PresentationMeta[];

/** What the socket changed since the last history request started; its response can be older. */
let changesSinceHistoryRequest: ListChange[] | null = null;

function withPresented(list: PresentationMeta[], p: PresentationMeta): PresentationMeta[] {
  const prior = list.find((q) => q.presentId === p.presentId);
  if (!prior) return [...list, p];
  return p.createdAt < prior.createdAt ? list : list.map((q) => (q === prior ? p : q));
}

/**
 * A place inside a presented artifact that a `shipit-present:` pointer asked to
 * be shown (docs/258 req 9). Held in the store rather than passed as a prop
 * because `PresentPane` is only mounted while its tab is selected — the click
 * reveals the tab and the pane picks this up on mount.
 */
export interface PresentLinkTarget {
  presentId: string;

  fragment?: string;

  clickId: number;
}

interface PresentState {
  presentations: Presentation[];
  activePresentIndex: number;

  unseenCount: number;

  galleryOpen: boolean;

  linkTarget: PresentLinkTarget | null;

  addOrReplace: (p: PresentationMeta) => void;

  hydrate: (presentations: PresentationMeta[]) => void;

  /** Call when the history request starts; `hydrateFromHistory` then keeps what arrives meanwhile. */
  beginHistoryRequest: () => void;

  hydrateFromHistory: (presentations: PresentationMeta[]) => void;

  setContent: (presentId: string, content: string) => void;

  clear: (presentId?: string) => void;

  setActiveIndex: (index: number) => void;

  setGalleryOpen: (open: boolean) => void;

  focusById: (presentId: string) => boolean;

  focusByPath: (filePath: string) => Presentation | null;

  setLinkTarget: (target: PresentLinkTarget) => void;

  clearLinkTarget: (clickId?: number) => void;

  markSeen: () => void;

  reset: () => void;
}

const initialState = {
  presentations: [] as Presentation[],
  activePresentIndex: 0,
  unseenCount: 0,
  galleryOpen: false,
  linkTarget: null as PresentLinkTarget | null,
};

function normalizeArtifactPath(filePath: string): string {
  const workspacePrefix = `${CONTAINER_WORKSPACE_DIR}/`;
  const relativePath = filePath.startsWith(workspacePrefix) ? filePath.slice(workspacePrefix.length) : filePath;
  return relativePath.startsWith("./") ? relativePath.slice(2) : relativePath;
}

function toEntry(p: PresentationMeta, content?: string): Presentation {
  return {
    presentId: p.presentId,
    mimeType: p.mimeType,
    filePath: p.filePath,
    createdAt: p.createdAt,
    ...(p.title !== undefined ? { title: p.title } : {}),
    ...(p.inline ? { inline: true } : {}),
    ...(content !== undefined ? { content } : {}),
  };
}

export const usePresentStore = create<PresentState>((set, get) => ({
  ...initialState,

  addOrReplace: (p) => {
    changesSinceHistoryRequest?.push((list) => withPresented(list, p));
    set((s) => {

      const idx = s.presentations.findIndex((q) => q.presentId === p.presentId);
      if (idx >= 0) {
        const prior = s.presentations[idx];
        // A reconnect replays every revision of the turn, oldest first.
        if (p.createdAt < prior.createdAt) return s;
        const isReplay = prior.createdAt === p.createdAt;
        const next = [...s.presentations];
        next[idx] = toEntry(p, isReplay ? prior.content : undefined);
        // The user may have moved on since the first delivery.
        if (isReplay) return { presentations: next };
        rememberActive(p.presentId);
        return {
          presentations: next,
          activePresentIndex: idx,
          unseenCount: s.unseenCount + 1,
        };
      }

      const presentations = [...s.presentations, toEntry(p)];
      rememberActive(p.presentId);
      return {
        presentations,
        activePresentIndex: presentations.length - 1,
        unseenCount: s.unseenCount + 1,
      };
    });
  },

  hydrate: (presentations) => {
    changesSinceHistoryRequest?.push(() => presentations);
    set((s) => {

      const prior = new Map(s.presentations.map((p) => [p.presentId, p]));
      const entries = presentations.map((p) => {
        const known = prior.get(p.presentId);
        return toEntry(p, known?.createdAt === p.createdAt ? known.content : undefined);
      });

      let activePresentIndex: number;
      if (entries.length === 0) {
        activePresentIndex = 0;
      } else {
        const sessionId = useSessionStore.getState().sessionId;
        const remembered = sessionId ? lastViewedBySession.get(sessionId) : undefined;
        const rememberedIdx = remembered
          ? entries.findIndex((e) => e.presentId === remembered)
          : -1;
        activePresentIndex =
          rememberedIdx >= 0
            ? rememberedIdx
            : Math.max(0, Math.min(s.activePresentIndex, entries.length - 1));
      }
      return { presentations: entries, activePresentIndex };
    });
  },

  beginHistoryRequest: () => { changesSinceHistoryRequest = []; },

  hydrateFromHistory: (presentations) => {
    const changes = changesSinceHistoryRequest ?? [];
    changesSinceHistoryRequest = null;
    get().hydrate(changes.reduce((list, change) => change(list), presentations));
  },

  setContent: (presentId, content) =>
    set((s) => {
      const idx = s.presentations.findIndex((p) => p.presentId === presentId);
      if (idx < 0) return s;
      const next = [...s.presentations];
      next[idx] = { ...next[idx], content };
      return { presentations: next };
    }),

  clear: (presentId) => {
    changesSinceHistoryRequest?.push((list) =>
      (presentId === undefined ? [] : list.filter((p) => p.presentId !== presentId)));
    set((s) => {
      if (presentId === undefined) {
        const sessionId = useSessionStore.getState().sessionId;
        if (sessionId && lastViewedBySession.delete(sessionId)) persistLastViewed();
        return { presentations: [], activePresentIndex: 0, unseenCount: 0, galleryOpen: false, linkTarget: null };
      }
      const idx = s.presentations.findIndex((p) => p.presentId === presentId);
      if (idx < 0) return s;
      const next = s.presentations.filter((p) => p.presentId !== presentId);

      let active = s.activePresentIndex;
      if (idx <= active) active = Math.max(0, active - 1);
      if (next.length === 0) active = 0;
      else if (active >= next.length) active = next.length - 1;
      const sessionId = useSessionStore.getState().sessionId;
      if (sessionId && lastViewedBySession.get(sessionId) === presentId) {
        const nextActive = next[active]?.presentId;
        if (nextActive) lastViewedBySession.set(sessionId, nextActive);
        else lastViewedBySession.delete(sessionId);
        persistLastViewed();
      }
      return {
        presentations: next,
        activePresentIndex: active,
        unseenCount: Math.min(s.unseenCount, next.length),
        galleryOpen: s.galleryOpen && next.length > 1,
        linkTarget: s.linkTarget?.presentId === presentId ? null : s.linkTarget,
      };
    });
  },

  setActiveIndex: (index) =>
    set((s) => {
      if (s.presentations.length === 0) {
        return { activePresentIndex: 0 };
      }
      const clamped = Math.max(0, Math.min(index, s.presentations.length - 1));
      rememberActive(s.presentations[clamped]?.presentId);
      return { activePresentIndex: clamped };
    }),

  setGalleryOpen: (open) => set({ galleryOpen: open }),

  focusById: (presentId) => {
    const idx = usePresentStore.getState().presentations.findIndex((p) => p.presentId === presentId);
    if (idx < 0) return false;
    rememberActive(presentId);
    set({ activePresentIndex: idx, unseenCount: 0, galleryOpen: false });
    return true;
  },

  focusByPath: (filePath): Presentation | null => {
    const presentations: Presentation[] = usePresentStore.getState().presentations;
    const normalizedPath = normalizeArtifactPath(filePath);
    // Older registrations can have distinct IDs for absolute paths containing ./.
    const exactIndex = presentations.findIndex((p) => p.filePath === filePath);
    const idx = exactIndex >= 0
      ? exactIndex
      : presentations.findIndex((p) => normalizeArtifactPath(p.filePath) === normalizedPath);
    if (idx < 0) return null;
    rememberActive(presentations[idx].presentId);
    set({ activePresentIndex: idx, unseenCount: 0, galleryOpen: false });
    return presentations[idx];
  },

  setLinkTarget: (linkTarget) => set({ linkTarget }),

  clearLinkTarget: (clickId) =>
    set((s) => (
      clickId === undefined || s.linkTarget?.clickId === clickId ? { linkTarget: null } : s
    )),

  markSeen: () => set({ unseenCount: 0 }),

  reset: () => set({ ...initialState }),
}));
