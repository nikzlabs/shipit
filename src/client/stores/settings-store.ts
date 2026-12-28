import type { LoginIntegrationId } from "../../server/shared/catalogue/types.js";
import { create } from "zustand";
import type { CredentialRoute, PermissionMode, FileContextRef } from "../../server/shared/types.js";
import type { ReviewerSlotView, RoleView } from "../../server/shared/types/agent-types.js";
import type { EligibleModelOption } from "../agent-types.js";
import {
  getSavedKeybindings, saveKeybindings,
  getSavedPermissionModeBySession, savePermissionModeBySession,
} from "../utils/local-storage.js";
import {
  initialSettingValues,
  mirrorFieldOf,
  recordHolds,
  sameSettingValue,
  settingRequest,
  writeBrowserValue,
} from "./setting-values.js";
import { useSessionStore } from "./session-store.js";
import { findSetting, type SettingKey } from "../../server/shared/settings-catalogue/index.js";
import { responseError } from "../utils/response-error.js";
import type { KeybindingId } from "../keybindings/registry.js";
import type { WsAgentAuthLog } from "../../server/shared/types/ws-server-messages/auth.js";

/** An uncommitted edit, and the stored value it started from. */
export interface SettingDraft {
  seed: unknown;
  value: unknown;
}

/**
 * Keyed by the LOGIN FLOW that produced the challenge, not by the harness that
 * will consume the credential — matching the `agent_auth_*` wire shape. The
 * writer (the SSE handler) and the readers (the Settings rows) must agree on
 * this key or a challenge silently renders nowhere, which is why the parameter
 * is typed rather than a bare string.
 */
export interface ProviderAccountAuth {
  loginId: LoginIntegrationId;
  accountId: string;
  verificationUri: string;
  userCode?: string;
}

/**
 * Keyed by account as well as provider, so that each row shows its own challenge and error.
 */
export function providerAccountAuthKey(loginId: LoginIntegrationId, accountId: string): string {
  return `${loginId}:${accountId}`;
}

function withKey<T>(map: Record<string, T>, key: string, value: T | null): Record<string, T> {
  if (value === null) return Object.fromEntries(Object.entries(map).filter(([k]) => k !== key));
  return { ...map, [key]: value };
}

/** One line of a sign-in's record, for any harness. */
export interface AuthDiagnosticEntry {
  attemptId: string;
  timestamp: string;
  level: WsAgentAuthLog["level"];
  source: WsAgentAuthLog["source"];
  message: string;
}

export interface AuthDiagnostics {
  attemptId: string | null;
  message: string | null;
  entries: AuthDiagnosticEntry[];
}

export const EMPTY_AUTH_DIAGNOSTICS: AuthDiagnostics = Object.freeze({
  attemptId: null,
  message: null,
  entries: [] as AuthDiagnosticEntry[],
});

const MAX_AUTH_DIAGNOSTIC_ENTRIES = 200;

/**
 * docs/257 req 5 — an inline result or failure on a provider's accounts card.
 *
 * Two kinds, because req 5 moves both halves of what used to be a toast: a
 * failure to report, and the *result* of a successful disconnect ("moved N
 * sessions", "N sessions have no connected account").
 */
export interface ProviderAccountNotice {
  kind: "error" | "info";
  message: string;
}

export interface NonTurnModelResolved {
  serviceId: string;
  billingMode: "sub" | "key";
  modelId: string;
  serviceName: string;
  label: string;
  // Absent where background work runs as a direct provider call (docs/299 req 2).
  harnessId?: string;
  /** Which of the two ran it, so the client never reads an absent harness as a state. */
  execution?: "harness" | "direct";
  source: "pinned" | "default";
}

interface SettingsState {
  /**
   * The value of each generated row that `recordHolds` accepts, by `SettingKey`
   * (docs/308-data-driven-settings); a project value belongs to one repository and is not here.
   * The named fields below are a view over it: write both through `setSettingValue`.
   */
  settingValues: Record<string, unknown>;
  /**
   * Unsaved text of explicit-commit rows, by `SettingKey`. Here, not in the control, because
   * one Save commits a tab's shared drafts; a component that owns its write saves its own.
   * `seed` is the stored value the draft started from; it shows whether someone else changed
   * the value since.
   */
  settingDrafts: Record<string, SettingDraft>;
  /**
   * Computed by the server and replaced whole from bootstrap and `agent_list`, as are
   * `harnessOnboardingCompletedAt`, `nonTurnModelResolved`, `backgroundWorkModels`, `reviewers`
   * and `roles`; never derive these here.
   * False until bootstrap or `agent_list` lands, so gate on `bootstrapLoaded`.
   */
  canRunTurns: boolean;
  /**
   * When harness onboarding was first completed, or `null` for never. A historical fact:
   * removing every credential later leaves it set (docs/257-onboarding-non-blocking req 9).
   */
  harnessOnboardingCompletedAt: string | null;
  /**
   * A result or failure for one provider's card. In the store because some writers are outside
   * the card: the `agent_auth_failed` handler, and a cutoff saved while the card unmounts.
   */
  providerAccountNotices: Partial<Record<LoginIntegrationId, ProviderAccountNotice>>;
  /**
   * Whether the user has instructions of their own — the only thing outside the
   * Instructions tab that cares, and it only tints the settings button. The
   * instruction TEXT is a generated row's value and lives in the record.
   */
  hasSystemPrompt: boolean;
  /**
   * Default permission mode used by the pre-session (new-session) view and
   * as a fallback for any session that hasn't made an explicit choice yet.
   * Plan mode is a per-conversation choice, so this is intentionally NOT
   * persisted to localStorage — it resets to "auto" on page reload.
   */
  permissionMode: PermissionMode;

  permissionModeBySession: Record<string, PermissionMode>;
  githubStatus: { authenticated: boolean; username?: string; avatarUrl?: string };
  /** Whether GitHub was ever connected. `null` until the server says, and unknown must not block. */
  githubOnboarded: boolean | null;
  /** Counts status updates, so a slower HTTP response cannot undo a newer event. */
  githubStatusVersion: number;

  githubRateLimit: { resetAt: number | null } | null;
  pendingFiles: FileContextRef[];
  agentSystemInstructions: string;
  compactConversation: boolean;
  notifyOnFinish: boolean;
  soundOnFinish: boolean;

  keybindings: Record<string, string>;

  voiceInputEnabled: boolean;
  sttProvider: string;
  cleanupEnabled: boolean;
  voiceLanguage: string;
  voicePlaybackEnabled: boolean;
  ttsProvider: string;
  ttsVoice: string;
  ttsSpeed: number;

  voiceHandsFree: boolean;
  liveSteering: boolean;

  autoResolveConflicts: boolean;

  autoFixCi: boolean;
  sessionStatusCard: boolean;

  autoResetMergedBranch: boolean;
  /** docs/345-compaction-settings req 1. */
  compactionMinContextTokens: number;

  enableSubAgents: boolean;
  /**
   * docs/150-multiple-provider-subscriptions reqs 4-6 — per-provider proactive failover cutoffs, keyed by agent
   * id. Reaching either window's cutoff moves new work to the next eligible
   * credential. docs/252 phase 2 — keyed by `credentialModeKey(serviceId,
   * billingMode)`, with one entry per SUBSCRIPTION mode in the catalogue (keys
   * do not fail over, so they get none). The server always sends every entry,
   * so the client never has to know the 90% default.
   */
  failoverCutoffs: Record<string, { session: number; weekly: number }>;
  /**
   * docs/150-multiple-provider-subscriptions req 21 — selection mode. Same key and the same contract as
   * `failoverCutoffs`, so the client never encodes the "strict" default.
   */
  accountSelectionMode: Record<string, "strict" | "balanced">;

  authDiagnostics: Record<string, AuthDiagnostics>;
  /**
   * Which accounts' output buffers are open. Not left to `<details>`, because the panel is
   * replaced by another when the code arrives.
   */
  authOutputOpen: Record<string, boolean>;
  providerAccounts: CredentialRoute[];

  credentialRoutes: CredentialRoute[];

  /** A view over the record: written only by `setSettingValue`. */
  nonTurnModel: { serviceId: string; billingMode: "sub" | "key"; modelId: string } | null;
  /** What background work resolves to now, pin or no pin. `null` when nothing is runnable. */
  nonTurnModelResolved: NonTurnModelResolved | null;
  /**
   * Not `eligibleModelsOf(agentList)`: that lacks a model provider that is reachable only by a
   * direct call.
   */
  backgroundWorkModels: EligibleModelOption[];
  /** Both reviewer slots, in the user's order. Empty only before bootstrap lands. */
  reviewers: ReviewerSlotView[];
  /**
   * Every agent role, sorted by name, with what it resolves to or why it cannot run; what an
   * auto role resolves to is in `reviewers`.
   */
  roles: RoleView[];

  providerAccountAuths: Record<string, ProviderAccountAuth>;

  providerAccountAuthErrors: Record<string, string>;

  setCanRunTurns: (canRun: boolean) => void;

  setHarnessOnboardingCompletedAt: (at: string | null) => void;

  setProviderAccountNotice: (loginId: LoginIntegrationId, notice: ProviderAccountNotice | null) => void;
  setHasSystemPrompt: (has: boolean) => void;
  setAgentSystemInstructions: (text: string) => void;
  /** Update one generated setting's value in the browser, record and mirror alike. */
  setSettingValue: (key: SettingKey, value: unknown) => void;
  /** Hold an uncommitted edit. `seed` is used only when the draft is a new one. */
  setSettingDraft: (key: SettingKey, value: unknown, seed: unknown) => void;
  /** A committed write's effect on the drafts it wrote. */
  settleSettingDrafts: (committed: readonly { key: SettingKey; value: unknown }[]) => void;
  /** Discard every uncommitted edit, which is what closing the dialog does. */
  clearSettingDrafts: () => void;

  setKeybinding: (id: KeybindingId, chord: string) => void;

  resetKeybinding: (id: KeybindingId) => void;

  setFailoverCutoffs: (modeKey: string, cutoffs: { session: number; weekly: number }) => void;
  setAccountSelectionMode: (modeKey: string, mode: "strict" | "balanced") => void;
  setAuthProgress: (accountId: string, progress: {
    attemptId: string;
    message: string;
  }) => void;
  appendAuthLog: (accountId: string, entry: AuthDiagnosticEntry) => void;
  finishAuthDiagnostics: (
    accountId: string,
    status: "complete" | "failed",
    message?: string,
  ) => void;
  setAuthOutputOpen: (accountId: string, open: boolean) => void;
  setProviderAccounts: (accounts: CredentialRoute[]) => void;
  setCredentialRoutes: (routes: CredentialRoute[]) => void;

  setNonTurnModelResolved: (resolved: SettingsState["nonTurnModelResolved"]) => void;
  setBackgroundWorkModels: (models: EligibleModelOption[]) => void;
  /** Replaces the whole array, because the slots are resolved together. */
  setReviewers: (reviewers: ReviewerSlotView[]) => void;
  /** Replaces the whole array, because the roles are resolved together. */
  setRoles: (roles: RoleView[]) => void;

  setProviderAccountAuth: (loginId: LoginIntegrationId, accountId: string, auth: ProviderAccountAuth | null) => void;

  setProviderAccountAuthError: (loginId: LoginIntegrationId, accountId: string, message: string | null) => void;

  setPermissionMode: (sessionId: string | undefined, mode: PermissionMode) => void;

  getPermissionMode: (sessionId: string | undefined) => PermissionMode;
  setGithubStatus: (status: { authenticated: boolean; onboarded?: boolean; username?: string; avatarUrl?: string }) => void;
  setGithubRateLimit: (state: { resetAt: number | null } | null) => void;
  addPendingFile: (filePath: string) => void;
  removePendingFile: (index: number) => void;
  clearPendingFiles: () => void;
  setPendingFiles: (files: FileContextRef[]) => void;
  /** For a deleted upload, which can also have a chip here. */
  forgetPendingFile: (sessionId: string, filePath: string) => void;
  /** For leaving a session: takes the chips off screen and keeps them for its return. */
  hidePendingFiles: () => void;
  restorePendingFiles: (sessionId: string) => void;
  reset: () => void;

  submitGitHubToken: (token: string) => Promise<{
    repos: {
      fullName: string;
      description: string | null;
      private: boolean;
      defaultBranch: string;
      cloneUrl: string;
    }[];
  } | null>;
  gitHubLogout: () => Promise<void>;
}

const INITIAL_SETTING_VALUES = initialSettingValues();

/**
 * A generated setting's seeded value, for the named field that mirrors it (P1).
 *
 * The record already holds what the browser had stored, decoded by the value
 * kind's own codec, so a mirror reads it rather than the storage key a second
 * time. The narrowing is for the field's type; the codec is what makes it true.
 */
function initial(key: SettingKey): boolean {
  return INITIAL_SETTING_VALUES[key] === true;
}

function initialText(key: SettingKey): string {
  const value = INITIAL_SETTING_VALUES[key];
  return typeof value === "string" ? value : "";
}

function initialNumber(key: SettingKey): number {
  const value = INITIAL_SETTING_VALUES[key];
  return typeof value === "number" ? value : 1;
}

/** Written on every change, because some switch paths clear the session id before they clear the chips. */
const pendingFilesBySession = new Map<string, FileContextRef[]>();
/** The session whose chips are on screen; none for a new-session draft before its claim. */
let pendingFilesOwner: string | undefined;

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settingValues: INITIAL_SETTING_VALUES,
  settingDrafts: {},
  canRunTurns: false,
  harnessOnboardingCompletedAt: null,
  providerAccountNotices: {},
  hasSystemPrompt: false,
  permissionMode: "auto",
  permissionModeBySession: getSavedPermissionModeBySession(),
  githubStatus: { authenticated: false },
  githubOnboarded: null,
  githubStatusVersion: 0,
  githubRateLimit: null,
  pendingFiles: [],
  agentSystemInstructions: "",
  compactConversation: initial("advanced.compactConversation"),
  notifyOnFinish: initial("advanced.notifyOnFinish"),
  soundOnFinish: initial("advanced.soundOnFinish"),
  keybindings: getSavedKeybindings(),
  voiceInputEnabled: initial("voice.inputEnabled"),
  sttProvider: initialText("voice.sttProvider"),
  cleanupEnabled: initial("voice.cleanupEnabled"),
  voiceLanguage: initialText("voice.language"),
  voicePlaybackEnabled: initial("voice.playbackEnabled"),
  ttsProvider: initialText("voice.ttsProvider"),
  ttsVoice: initialText("voice.ttsVoice"),
  ttsSpeed: initialNumber("voice.ttsSpeed"),
  voiceHandsFree: initial("voice.handsFree"),
  liveSteering: initial("advanced.liveSteering"),
  autoResolveConflicts: initial("advanced.autoResolveConflicts"),
  autoFixCi: initial("advanced.autoFixCi"),
  sessionStatusCard: initial("advanced.sessionStatusCard"),
  autoResetMergedBranch: initial("advanced.autoResetMergedBranch"),
  compactionMinContextTokens: initialNumber("advanced.compactionMinContextTokens"),
  enableSubAgents: initial("advanced.enableSubAgents"),
  failoverCutoffs: {},
  accountSelectionMode: {},
  authDiagnostics: {},
  authOutputOpen: {},
  providerAccounts: [],
  credentialRoutes: [],
  nonTurnModel: null,
  nonTurnModelResolved: null,
  backgroundWorkModels: [],
  reviewers: [],
  roles: [],
  providerAccountAuths: {},
  providerAccountAuthErrors: {},

  setCanRunTurns: (canRun) => set({ canRunTurns: canRun }),

  setHarnessOnboardingCompletedAt: (at) => set({ harnessOnboardingCompletedAt: at }),

  setProviderAccountNotice: (loginId, notice) =>
    set((state) => ({
      providerAccountNotices: notice === null
        ? Object.fromEntries(
            Object.entries(state.providerAccountNotices).filter(([id]) => id !== loginId),
          )
        : { ...state.providerAccountNotices, [loginId]: notice },
    })),

  setHasSystemPrompt: (has) => set({ hasSystemPrompt: has }),

  setAgentSystemInstructions: (text) => set({ agentSystemInstructions: text }),

  setSettingValue: (key, value) => {
    const declaration = findSetting(key);
    if (!declaration) return;
    // A browser setting's store IS `localStorage`, so the record and the disk
    // move together and there is no second call anyone can forget to make.
    if (declaration.store.kind === "browser") writeBrowserValue(declaration, value);
    const field = mirrorFieldOf(declaration);
    set((state) => ({
      ...(recordHolds(key) ? { settingValues: { ...state.settingValues, [key]: value } } : {}),
      // Only a field the store already holds: `wire` also names payload fields
      // that other stores own, and writing one here would invent it.
      ...(field && field in state ? { [field]: value } : {}),
    }));
  },

  setSettingDraft: (key, value, seed) =>
    set((state) => ({
      settingDrafts: {
        ...state.settingDrafts,
        // The seed is whatever the FIRST edit started from: re-seeding on every
        // keystroke would make an outside change look like the user's own.
        [key]: { seed: state.settingDrafts[key]?.seed ?? seed, value },
      },
    })),

  /**
   * Drops each draft that still holds the sent value. One typed in since stays, and its seed
   * advances, because this write was the user's own.
   */
  settleSettingDrafts: (committed) =>
    set((state) => {
      const done = new Set(
        committed
          .filter(({ key, value }) => sameSettingValue(state.settingDrafts[key]?.value, value))
          .map(({ key }) => key as string),
      );
      const kept: Record<string, SettingDraft> = Object.fromEntries(
        Object.entries(state.settingDrafts).filter(([key]) => !done.has(key)),
      );
      for (const { key } of committed) {
        const draft = kept[key];
        if (draft) kept[key] = { seed: state.settingValues[key], value: draft.value };
      }
      return { settingDrafts: kept };
    }),

  clearSettingDrafts: () => { set({ settingDrafts: {} }); },

  setKeybinding: (id, chord) => {
    const next = { ...get().keybindings, [id]: chord };
    saveKeybindings(next);
    set({ keybindings: next });
  },

  resetKeybinding: (id) => {
    const next = { ...get().keybindings };
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- keyed by keybinding id
    delete next[id];
    saveKeybindings(next);
    set({ keybindings: next });
  },

  setFailoverCutoffs: (modeKey, cutoffs) =>
    set((s) => ({ failoverCutoffs: { ...s.failoverCutoffs, [modeKey]: cutoffs } })),
  setAccountSelectionMode: (modeKey, mode) =>
    set((s) => ({ accountSelectionMode: { ...s.accountSelectionMode, [modeKey]: mode } })),
  setAuthProgress: (accountId, progress) =>
    set((state) => {
      const current = state.authDiagnostics[accountId] ?? EMPTY_AUTH_DIAGNOSTICS;
      const isNewAttempt = current.attemptId !== progress.attemptId;
      return {
        authDiagnostics: {
          ...state.authDiagnostics,
          [accountId]: {
            attemptId: progress.attemptId,
            message: progress.message,
            entries: isNewAttempt ? [] : current.entries,
          },
        },
      };
    }),
  appendAuthLog: (accountId, entry) =>
    set((state) => {
      const current = state.authDiagnostics[accountId] ?? EMPTY_AUTH_DIAGNOSTICS;
      const isNewAttempt = current.attemptId !== entry.attemptId;
      const kept = isNewAttempt ? [] : current.entries;
      const entries = [...kept, entry].slice(-MAX_AUTH_DIAGNOSTIC_ENTRIES);
      return {
        authDiagnostics: {
          ...state.authDiagnostics,
          [accountId]: {
            ...current,
            attemptId: entry.attemptId,
            entries,
          },
        },
      };
    }),
  finishAuthDiagnostics: (accountId, status, message) =>
    set((state) => {
      const current = state.authDiagnostics[accountId];
      // Without a progress or log event there is no record to finish.
      if (!current) return {};
      return {
        authDiagnostics: {
          ...state.authDiagnostics,
          [accountId]: {
            ...current,
            // The provider's own wording arrives as `message`; this is the
            // fallback for a login that has none, so it names no harness.
            message: message ?? (status === "complete" ? "Sign-in completed." : "Sign-in failed."),
          },
        },
      };
    }),
  setAuthOutputOpen: (accountId, open) =>
    set((state) => ({
      authOutputOpen: { ...state.authOutputOpen, [accountId]: open },
    })),

  setProviderAccounts: (accounts) => set({ providerAccounts: accounts }),
  setCredentialRoutes: (routes) => set({ credentialRoutes: routes }),
  setNonTurnModelResolved: (resolved) => set({ nonTurnModelResolved: resolved }),
  setBackgroundWorkModels: (models) => set({ backgroundWorkModels: models }),
  setReviewers: (reviewers) => set({ reviewers }),
  setRoles: (roles) => set({ roles }),
  setProviderAccountAuth: (loginId, accountId, auth) =>
    set((state) => ({
      providerAccountAuths: withKey(
        state.providerAccountAuths,
        providerAccountAuthKey(loginId, accountId),
        auth,
      ),
    })),
  setProviderAccountAuthError: (loginId, accountId, message) =>
    set((state) => ({
      providerAccountAuthErrors: withKey(
        state.providerAccountAuthErrors,
        providerAccountAuthKey(loginId, accountId),
        message,
      ),
    })),

  setPermissionMode: (sessionId, mode) => {
    if (sessionId) {
      set((state) => {
        const next = { ...state.permissionModeBySession, [sessionId]: mode };

        savePermissionModeBySession(next);
        return { permissionModeBySession: next };
      });
    } else {
      set({ permissionMode: mode });
    }
  },

  getPermissionMode: (sessionId) => {
    const state = get();
    if (sessionId && sessionId in state.permissionModeBySession) {
      return state.permissionModeBySession[sessionId];
    }
    return state.permissionMode;
  },

  setGithubStatus: ({ onboarded, ...githubStatus }) => set((s) => ({
    githubStatus,
    githubOnboarded: onboarded ?? s.githubOnboarded,
    githubStatusVersion: s.githubStatusVersion + 1,
  })),
  setGithubRateLimit: (state) => set({ githubRateLimit: state }),

  addPendingFile: (filePath) => {
    const files = get().pendingFiles;
    if (!files.some((f) => f.path === filePath)) get().setPendingFiles([...files, { path: filePath }]);
  },

  removePendingFile: (index) => get().setPendingFiles(get().pendingFiles.filter((_, i) => i !== index)),

  clearPendingFiles: () => get().setPendingFiles([]),

  setPendingFiles: (files) => {
    const sessionId = useSessionStore.getState().sessionId;
    if (sessionId) pendingFilesBySession.set(sessionId, files);
    pendingFilesOwner = sessionId;
    set({ pendingFiles: files });
  },

  forgetPendingFile: (sessionId, filePath) => {
    const without = (files: FileContextRef[]) => files.filter((f) => f.path !== filePath);
    pendingFilesBySession.set(sessionId, without(pendingFilesBySession.get(sessionId) ?? []));
    if (pendingFilesOwner === sessionId) set({ pendingFiles: without(get().pendingFiles) });
  },

  hidePendingFiles: () => {
    pendingFilesOwner = undefined;
    set({ pendingFiles: [] });
  },

  restorePendingFiles: (sessionId) => {
    const saved = pendingFilesBySession.get(sessionId) ?? [];
    // A new-session draft keeps its files at the claim. A late claim can also find another session's chips here.
    const draft = pendingFilesOwner === undefined ? get().pendingFiles : [];
    const added = draft.filter((f) => !saved.some((s) => s.path === f.path));
    const files = [...saved, ...added];
    pendingFilesBySession.set(sessionId, files);
    pendingFilesOwner = sessionId;
    set({ pendingFiles: files });
  },

  reset: () => {
    pendingFilesBySession.clear();
    pendingFilesOwner = undefined;
    set({ pendingFiles: [] });
  },

  /*
    The address is `integrations.github.connection`'s, so this names neither the
    path nor the field the token travels in (docs/308-data-driven-settings
    req 1). It stays a store action because the first-run gate submits the same
    token as the settings row, and because the answer seeds two things the
    browser holds: the account, and the repositories the Add Repository dialog
    lists.
  */
  submitGitHubToken: async (token) => {
    const declaration = findSetting("integrations.github.connection");
    const request = declaration && settingRequest(declaration, token);
    if (!request) return null;
    const { githubStatusVersion } = get();
    const res = await fetch(request.path, {
      method: request.method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request.body),
    });
    if (!res.ok) {
      // The form reads `null` as an invalid token, so a fault of ShipIt's own must not answer it.
      if (res.status >= 500) throw await responseError(res);
      return null;
    }
    const result = await res.json() as { status: { authenticated: boolean; onboarded: boolean; username?: string; avatarUrl?: string }; repos: { fullName: string; description: string | null; private: boolean; defaultBranch: string; cloneUrl: string }[] };
    if (get().githubStatusVersion === githubStatusVersion) get().setGithubStatus(result.status);
    return result;
  },

  gitHubLogout: async () => {
    const { githubStatusVersion } = get();
    const res = await fetch("/api/github/logout", {
      method: "POST",
    });
    if (!res.ok) {
      throw await responseError(res);
    }
    const result = await res.json() as { status: { authenticated: boolean; onboarded: boolean; username?: string; avatarUrl?: string } };
    if (get().githubStatusVersion === githubStatusVersion) get().setGithubStatus(result.status);
  },
}));
