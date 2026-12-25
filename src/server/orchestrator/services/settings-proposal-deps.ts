import type { AgentRegistry } from "../../shared/agent-registry.js";
import type { EgressEnforcementStatus, VersionInfo } from "../../shared/types.js";
import type { AgentMergeClaimStore } from "../agent-merge-claims.js";
import type { ChatHistoryManager } from "../chat-history.js";
import type { CredentialStore } from "../credential-store.js";
import type { EgressAllowlistStore } from "../egress-allowlist-store.js";
import {
  egressEnforcementActive,
  egressEnforcementStatus,
} from "../egress-firewall-install.js";
import type { ProviderAccountManager } from "../provider-account-manager.js";
import type { RepoStore } from "../repo-store.js";
import type { SecretStore } from "../secret-store.js";
import type { ServiceManager } from "../service-manager.js";
import type { SessionManager } from "../sessions.js";
import type { SessionContainerManager } from "../session-container.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import type { SettingsProposalStore } from "../settings-proposal-store.js";
import type { SettingsDecisionDeps } from "./settings-decision.js";
import type { SettingsProposeDeps } from "./settings-propose.js";

export interface SettingsProposalSource {
  sseBroadcast: (event: string, data: unknown) => void;
  workspaceDir: string;
  /** The running build, for the update notice's anchor (docs/304-daily-update-banner). */
  version: VersionInfo | undefined;
  agentRegistry: AgentRegistry;
  sessionManager: SessionManager;
  chatHistoryManager: ChatHistoryManager;
  settingsProposals?: SettingsProposalStore | undefined;
  credentialStore?: CredentialStore | undefined;
  providerAccountManager?: ProviderAccountManager | undefined;
  egressAllowlistStore?: EgressAllowlistStore | undefined;
  repoStore?: RepoStore | undefined;
  secretStore?: SecretStore | undefined;
  containerManager?: SessionContainerManager | undefined;
  serviceManagers?: Map<string, ServiceManager> | undefined;
  agentMergeClaims?: AgentMergeClaimStore | undefined;
  prStatusPoller?: { broadcastAllSnapshots(): void; withdrawAllAutoFix(): void } | undefined;
  /** Supplied by the HTTP deps; the WebSocket context reads the environment. */
  egressEnforcementStatus?: EgressEnforcementStatus | undefined;
  egressEnforcementActive?: boolean | undefined;
  runnerRegistry?: SessionRunnerRegistry | undefined;
  getRunnerRegistry?: (() => SessionRunnerRegistry | undefined) | undefined;
}

function assemble(src: SettingsProposalSource, proposals: SettingsProposalStore) {
  const registry = src.runnerRegistry;
  return {
    proposals,
    chatHistoryManager: src.chatHistoryManager,
    getRunnerRegistry: src.getRunnerRegistry ?? (() => registry),
    read: {
      agentRegistry: src.agentRegistry,
      appWorkspaceDir: src.workspaceDir,
      sessionManager: src.sessionManager,
      credentialStore: src.credentialStore,
      providerAccountManager: src.providerAccountManager,
      egressAllowlistStore: src.egressAllowlistStore,
      repoStore: src.repoStore,
      secretStore: src.secretStore,
      containerManager: src.containerManager,
      egressEnforcementStatus: src.egressEnforcementStatus ?? egressEnforcementStatus(),
      egressEnforcementActive: src.egressEnforcementActive ?? egressEnforcementActive(),
      proposals,
    },
    baseline: {
      appWorkspaceDir: src.workspaceDir,
      credentialStore: src.credentialStore,
      egressAllowlistStore: src.egressAllowlistStore,
      repoStore: src.repoStore,
    },
    operations: {
      sseBroadcast: src.sseBroadcast,
      version: src.version,
      appWorkspaceDir: src.workspaceDir,
      agentRegistry: src.agentRegistry,
      credentialStore: src.credentialStore,
      providerAccountManager: src.providerAccountManager,
      egressAllowlistStore: src.egressAllowlistStore,
      repoStore: src.repoStore,
      chatHistoryManager: src.chatHistoryManager,
      runnerRegistry: src.getRunnerRegistry?.() ?? registry,
      agentMergeClaims: src.agentMergeClaims,
      serviceManagers: src.serviceManagers,
      containerManager: src.containerManager,
      prStatusPoller: src.prStatusPoller,
      sessionManager: src.sessionManager,
    },
  };
}

/**
 * Propose (HTTP) and the decision (WebSocket) must resolve the same stores, so both
 * build their deps here (docs/299-agent-settings-access req 4). Null when the install
 * has no proposal store.
 */
export function settingsProposalDeps(
  src: SettingsProposalSource,
): (SettingsProposeDeps & SettingsDecisionDeps) | null {
  return src.settingsProposals ? assemble(src, src.settingsProposals) : null;
}
