import { create } from "zustand";
import type { TemplateInfo } from "../utils/template-info.js";
import type { AgentOption } from "../agent-types.js";
import type { SessionUsage, UsageStats } from "../../server/shared/types.js";
import type { ModelInfo } from "../utils/model-info.js";
import type { ToastData } from "../components/Toast.js";
import type { AgentId, DockerMemoryStats, HostCpuStats, SubscriptionLimitsMap, RuntimeMode, HttpsNotice, UpdateNotice, VersionInfo } from "../../server/shared/types.js";
import {
  getSavedAgentId,
  getSavedSidebarCollapsed,
  saveSidebarCollapsed,
  getSavedSidebarView,
  saveSidebarView,
  getSavedRightTab,
  saveRightTab,
} from "../utils/local-storage.js";
import type { SidebarView } from "../utils/local-storage.js";
import { newSessionAgentId } from "../utils/new-session-agent.js";

// Such a toast (the unsaved-comment recovery) may hold the only copy of the user's text.
function staysUntilDismissed(toast: ToastData): boolean {
  return toast.duration === Infinity && !dismissedToasts.has(toast);
}

// Toasts the user dismissed, or acted on, while they fade out: they must not be put aside and come back.
const dismissedToasts = new WeakSet<ToastData>();

export function markToastDismissed(toast: ToastData): void {
  dismissedToasts.add(toast);
}

export type RightTab =
  | "preview"
  | "docs"
  | "issues"
  | "files"
  | "plugins"
  | "terminal"
  | "history"
  | "pr"
  | "host"
  | "present";

type MobilePanel = "chat" | "preview";

type SettingsTab =

  | "services"
  | "roles"
  | "schedules"
  | "integrations"
  | "git"
  | "instructions"
  | "skills"
  | "keyboard"
  | "voice"
  | "network"
  | "advanced"
  | undefined;

type ProjectSettingsTab = "deployments" | "secrets";

interface UiState {

  rightTab: RightTab;
  mobilePanel: MobilePanel;
  showTemplates: boolean;
  templates: TemplateInfo[];
  agentList: AgentOption[];
  activeAgentId: AgentId;
  showUsageModal: boolean;

  currentSessionUsage: SessionUsage | null;
  allUsageStats: UsageStats | null;
  modelInfo: ModelInfo | null;

  contextTokens: number;

  cumulativeInputTokens: number;

  cumulativeOutputTokens: number;
  settingsOpen: boolean;

  sandboxDialogOpen: boolean;

  sessionSettingsDialogOpen: boolean;
  quickCaptureOpen: boolean;

  /** `"hotkey"` when a held key opened the overlay, so that its release stops the recording. */
  quickCaptureAutoMic: boolean | "hotkey";
  settingsTab: SettingsTab;
  /** docs/324-scheduled-sessions — the schedule Settings → Schedules opens at (`openScheduleSettings`). */
  settingsScheduleId: string | null;

  projectSettingsRepoUrl: string | null;

  projectSettingsTab: ProjectSettingsTab;
  sidebarCollapsed: boolean;

  sidebarView: SidebarView;
  mobileSidebarOpen: boolean;
  /** A session that a chat link asks to open; the app, which holds the router, consumes it. */
  sessionLinkTarget: string | null;
  toast: ToastData | null;
  /** Toasts that stay until dismissed, put aside while another one shows; they return when that one clears. */
  stashedToasts: ToastData[];
  bootstrapLoaded: boolean;
  dockerMemory: DockerMemoryStats | null;
  hostCpu: HostCpuStats | null;

  processStartedAt: number | null;

  version: VersionInfo | null;
  updateMode: "managed" | "manual";

  /** The background update check's latest word; null until one has run (docs/304). */
  updateNotice: UpdateNotice | null;
  httpsNotice: HttpsNotice | null;

  subscriptionLimits: SubscriptionLimitsMap;

  runtimeMode: RuntimeMode;

  tailnetPreviewHost: string | null;

  setRightTab: (tab: RightTab) => void;
  setMobilePanel: (panel: MobilePanel) => void;
  setShowTemplates: (show: boolean) => void;
  setTemplates: (templates: TemplateInfo[]) => void;
  setAgentList: (agents: AgentOption[]) => void;
  setActiveAgentId: (id: AgentId) => void;
  setShowUsageModal: (show: boolean) => void;
  setCurrentSessionUsage: (usage: SessionUsage | null) => void;
  setModelInfo: (info: ModelInfo | null) => void;
  setContextTokens: (tokens: number) => void;
  setCumulativeTokens: (input: number, output: number) => void;
  setSettingsOpen: (open: boolean) => void;
  setSandboxDialogOpen: (open: boolean) => void;
  setSessionSettingsDialogOpen: (open: boolean) => void;
  setQuickCaptureOpen: (open: boolean, autoMic?: boolean | "hotkey") => void;
  setQuickCaptureAutoMic: (active: boolean) => void;
  setSettingsTab: (tab: SettingsTab) => void;
  setSettingsScheduleId: (id: string | null) => void;

  setProjectSettingsRepoUrl: (url: string | null, tab?: ProjectSettingsTab) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setSidebarView: (view: SidebarView) => void;

  toggleSidebarView: () => void;
  setMobileSidebarOpen: (open: boolean) => void;
  setSessionLinkTarget: (sessionId: string | null) => void;
  setToast: (toast: ToastData | null) => void;
  setDockerMemory: (stats: DockerMemoryStats | null) => void;
  setHostCpu: (stats: HostCpuStats | null) => void;
  setProcessStartedAt: (epochMs: number | null) => void;
  setVersion: (version: VersionInfo | null) => void;
  setUpdateMode: (updateMode: "managed" | "manual") => void;
  setUpdateNotice: (updateNotice: UpdateNotice | null) => void;
  setHttpsNotice: (httpsNotice: HttpsNotice | null) => void;
  setSubscriptionLimits: (limits: SubscriptionLimitsMap) => void;
  setBootstrapLoaded: (loaded: boolean) => void;
  setRuntimeMode: (mode: RuntimeMode) => void;
  setTailnetPreviewHost: (host: string | null) => void;
  reset: () => void;

  fetchUsageStats: (sessionId: string) => Promise<void>;
}

const initialState = {
  rightTab: getSavedRightTab(),
  mobilePanel: "chat" as MobilePanel,
  showTemplates: false,
  templates: [] as TemplateInfo[],
  agentList: [] as AgentOption[],
  activeAgentId: getSavedAgentId(),
  showUsageModal: false,
  currentSessionUsage: null as SessionUsage | null,
  allUsageStats: null as UsageStats | null,
  modelInfo: null as ModelInfo | null,
  contextTokens: 0,
  cumulativeInputTokens: 0,
  cumulativeOutputTokens: 0,
  settingsOpen: false,
  sandboxDialogOpen: false,
  sessionSettingsDialogOpen: false,
  quickCaptureOpen: false,
  quickCaptureAutoMic: false,
  settingsTab: undefined as SettingsTab,
  settingsScheduleId: null as string | null,
  projectSettingsRepoUrl: null as string | null,
  projectSettingsTab: "secrets" as ProjectSettingsTab,
  sidebarCollapsed: getSavedSidebarCollapsed(),
  sidebarView: getSavedSidebarView(),
  mobileSidebarOpen: false,
  sessionLinkTarget: null as string | null,
  toast: null as ToastData | null,
  stashedToasts: [] as ToastData[],
  bootstrapLoaded: false,
  dockerMemory: null as DockerMemoryStats | null,
  hostCpu: null as HostCpuStats | null,
  processStartedAt: null as number | null,
  version: null as VersionInfo | null,
  updateMode: "manual" as "managed" | "manual",
  updateNotice: null as UpdateNotice | null,
  httpsNotice: null as HttpsNotice | null,
  subscriptionLimits: {} as SubscriptionLimitsMap,
  runtimeMode: "containerized" as RuntimeMode,
  tailnetPreviewHost: null as string | null,
};

export const useUiStore = create<UiState>((set) => ({
  ...initialState,

  setRightTab: (rightTab) => {
    saveRightTab(rightTab);
    set({ rightTab });
  },

  setMobilePanel: (mobilePanel) => set({ mobilePanel }),

  setShowTemplates: (showTemplates) => set({ showTemplates }),

  setTemplates: (templates) => set({ templates }),

  setAgentList: (agentList) => set({ agentList }),

  setActiveAgentId: (id) => {

    set({ activeAgentId: id });
  },

  setShowUsageModal: (showUsageModal) => set({ showUsageModal }),

  setCurrentSessionUsage: (currentSessionUsage) =>
    set({ currentSessionUsage }),

  setModelInfo: (modelInfo) => set({ modelInfo }),

  setContextTokens: (contextTokens) => set({ contextTokens }),

  setCumulativeTokens: (cumulativeInputTokens, cumulativeOutputTokens) =>
    set({ cumulativeInputTokens, cumulativeOutputTokens }),

  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  setSandboxDialogOpen: (sandboxDialogOpen) => set({ sandboxDialogOpen }),
  setSessionSettingsDialogOpen: (sessionSettingsDialogOpen) => set({ sessionSettingsDialogOpen }),

  setQuickCaptureOpen: (quickCaptureOpen, autoMic = false) =>
    set({ quickCaptureOpen, quickCaptureAutoMic: quickCaptureOpen ? autoMic : false }),

  setQuickCaptureAutoMic: (quickCaptureAutoMic) => set({ quickCaptureAutoMic }),

  setSettingsTab: (settingsTab) => set({ settingsTab }),
  setSettingsScheduleId: (settingsScheduleId) => set({ settingsScheduleId }),

  setProjectSettingsRepoUrl: (projectSettingsRepoUrl, tab = "secrets") =>
    set({ projectSettingsRepoUrl, projectSettingsTab: tab }),

  setSidebarCollapsed: (collapsed) => {
    saveSidebarCollapsed(collapsed);
    set({ sidebarCollapsed: collapsed });
  },

  setSidebarView: (sidebarView) => {
    saveSidebarView(sidebarView);
    set({ sidebarView });
  },

  toggleSidebarView: () =>
    set((state) => {
      const sidebarView: SidebarView = state.sidebarView === "attention" ? "all" : "attention";
      saveSidebarView(sidebarView);
      return { sidebarView };
    }),

  setMobileSidebarOpen: (mobileSidebarOpen) => set({ mobileSidebarOpen }),

  setSessionLinkTarget: (sessionLinkTarget) => set({ sessionLinkTarget }),

  setToast: (toast) =>
    set((s) => {
      if (toast === null) return { toast: s.stashedToasts[0] ?? null, stashedToasts: s.stashedToasts.slice(1) };
      const kept = s.toast && staysUntilDismissed(s.toast) ? [s.toast, ...s.stashedToasts] : s.stashedToasts;
      const replaces = staysUntilDismissed(toast);
      return { toast, stashedToasts: kept.filter((k) => k !== toast && !(replaces && k.key === toast.key)) };
    }),

  setDockerMemory: (dockerMemory) => set({ dockerMemory }),
  setHostCpu: (hostCpu) => set({ hostCpu }),

  setProcessStartedAt: (processStartedAt) => set({ processStartedAt }),
  setVersion: (version) => set({ version }),
  setUpdateMode: (updateMode) => set({ updateMode }),
  setUpdateNotice: (updateNotice) => set({ updateNotice }),
  setHttpsNotice: (httpsNotice) => set({ httpsNotice }),

  setSubscriptionLimits: (subscriptionLimits) => set({ subscriptionLimits }),

  setBootstrapLoaded: (bootstrapLoaded) => set({ bootstrapLoaded }),

  setRuntimeMode: (runtimeMode) => set({ runtimeMode }),
  setTailnetPreviewHost: (tailnetPreviewHost) => set({ tailnetPreviewHost }),

  reset: () =>
    set((s) => ({
      settingsOpen: false,
      settingsScheduleId: null,
      quickCaptureOpen: false,
      quickCaptureAutoMic: false,
      projectSettingsRepoUrl: null,
      currentSessionUsage: null,
      allUsageStats: null,
      modelInfo: null,
      contextTokens: 0,
      cumulativeInputTokens: 0,
      cumulativeOutputTokens: 0,
      // docs/252: back to the seed. This field follows the bound session, and that sync must
      // not move the new-session default.
      activeAgentId: newSessionAgentId(s.agentList),
      // A session opens on its conversation; `rightTab` (desktop) is kept on purpose.
      mobilePanel: "chat" as MobilePanel,
    })),

  fetchUsageStats: async (sessionId) => {
    const res = await fetch(`/api/sessions/${sessionId}/usage`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    const data = await res.json() as { stats: UsageStats };
    set({ allUsageStats: data.stats });
  },
}));
