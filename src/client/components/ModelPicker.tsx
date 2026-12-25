import { useState, useRef, useCallback } from "react";
import { formatModelName, resolveModelAlias } from "../utils/format-model.js";
import { getSavedModelId, getSavedModelSelection } from "../utils/local-storage.js";
import { newSessionAgentId } from "../utils/new-session-agent.js";
import { modelRowsFor, type ModelRow } from "../utils/model-rows.js";
import { useSessionStore } from "../stores/session-store.js";
import { DropdownMenuLabel } from "./ui/dropdown-menu.js";
import { Picker, PickerOption } from "./pickers/Picker.js";
import { BillingModePill } from "./BillingModePill.js";
import { ServiceLogo } from "./ServiceLogo.js";
import type { BillingMode, ModelSelection } from "../../server/shared/catalogue/index.js";
import type { AgentId, SessionInfo } from "../../server/shared/types.js";
import type { AgentOption, ModelChoice } from "../agent-types.js";
import type { ModelInfo } from "../utils/model-info.js";

/**
 * Two controls, because the harness is pinned at the first turn while models stay switchable
 * (docs/252-custom-models/plan.md).
 */

interface ModelGroup {
  key: string;

  serviceId: string;
  serviceName: string;
  billingMode: "sub" | "key";
  rows: ModelRow[];
}

/** Shared with the composer's settings menu and the schedule editor. */
export function ModelGroupHeader({
  serviceId,
  serviceName,
  billingMode,
}: {
  /**
   * Drawn as the vendor's mark. A bare id rather than a `ServiceDef` because a
   * model row on the wire carries exactly this and a name — which is what
   * `ServiceLogo`'s `ServiceIdentity` asks for, and all it asks for.
   */
  serviceId: string;
  serviceName: string;
  billingMode: BillingMode;
}) {
  return (
    <DropdownMenuLabel className="flex items-center gap-2">
      {/* The same 12px box the rows' `leading` slot uses, so a header's mark and
          the option glyphs below it share one left edge. */}
      <span className="flex w-3 shrink-0 justify-center">
        <ServiceLogo service={{ id: serviceId, name: serviceName }} />
      </span>
      <span className="min-w-0 flex-1 truncate">{serviceName}</span>
      <BillingModePill billingMode={billingMode} data-testid={`model-group-mode-${billingMode}`} />
    </DropdownMenuLabel>
  );
}

function groupRows(rows: ModelRow[]): ModelGroup[] {
  const groups: ModelGroup[] = [];
  for (const row of rows) {
    let group = groups.find((g) => g.key === row.groupKey);
    if (!group) {
      group = {
        key: row.groupKey,
        serviceId: row.serviceId,
        serviceName: row.serviceName,
        billingMode: row.billingMode,
        rows: [],
      };
      groups.push(group);
    }
    group.rows.push(row);
  }
  return groups;
}

/**
 * The selection the reasoning picker narrows its levels by (docs/274-grok-build-harness
 * req 14): the bound session's stored selection, else the saved one. `undefined` means the
 * harness's full vocabulary.
 */
export function useBoundModelSelection(seedFromHistory: boolean): ModelSelection | undefined {
  const session = useSessionStore((s) => boundSession(s.sessions, s.sessionId, seedFromHistory));
  if (session?.serviceId && session.billingMode && session.model) {
    return { serviceId: session.serviceId, billingMode: session.billingMode, modelId: session.model };
  }
  return getSavedModelSelection() ?? undefined;
}

/**
 * The session this composer is bound to. `seedFromHistory` is not the same as `hasActiveSession`:
 * the new-session route has a bound warm session while `hasActiveSession` is false.
 */
function boundSession(
  sessions: SessionInfo[],
  storeSessionId: string | undefined,
  seedFromHistory: boolean,
): SessionInfo | undefined {
  if (seedFromHistory || !storeSessionId) return undefined;
  return sessions.find((s) => s.id === storeSessionId);
}

function displayedHarness(
  agents: AgentOption[],
  activeAgentId: AgentId,
  session: SessionInfo | undefined,
  seedFromHistory: boolean,
): string {
  if (seedFromHistory) return newSessionAgentId(agents);
  return session?.agentId ?? activeAgentId;
}

interface HarnessSelectorProps {
  agents: AgentOption[];
  activeAgentId: AgentId;
  onAgentChange: (agentId: AgentId) => void;

  hasActiveSession?: boolean;

  seedFromHistory?: boolean;
  disabled?: boolean;
}

/**
 * The harness state this control and docs/260's composer settings menu both
 * render. Extracted so the menu's Harness panel cannot drift from the standalone
 * selector — in particular the pinned-session rule, which is the one fact about
 * a session that is irreversible.
 */
export function useHarnessPickerState({
  agents,
  activeAgentId,
  hasActiveSession = false,
  seedFromHistory = false,
}: {
  agents: AgentOption[];
  activeAgentId: AgentId;
  hasActiveSession?: boolean;
  seedFromHistory?: boolean;
}) {
  const currentSession = useSessionStore((s) => boundSession(s.sessions, s.sessionId, seedFromHistory));
  const pinnedAgentId =
    hasActiveSession && currentSession?.agentPinned ? currentSession.agentId : undefined;

  const installed = agents.filter((a) => a.installed);
  const currentAgentId = displayedHarness(agents, activeAgentId, currentSession, seedFromHistory);
  const displayAgent = agents.find((a) => a.id === currentAgentId);
  return {
    installed,
    displayAgent,
    currentAgentId,
    locked: !!pinnedAgentId,
    /** Never empty — the settings-menu anchor has no other text to fall back on. */
    harnessName: displayAgent?.name ?? "Loading...",
  };
}

function lockedHarnessReason(harnessName: string): string {
  return `${harnessName}: fixed for this session after the first message. Models stay switchable.`;
}

export function HarnessSelector({
  agents,
  activeAgentId,
  onAgentChange,
  hasActiveSession = false,
  seedFromHistory = false,
  disabled,
}: HarnessSelectorProps) {
  const { installed, currentAgentId, locked, harnessName } = useHarnessPickerState({
    agents,
    activeAgentId,
    hasActiveSession,
    seedFromHistory,
  });

  return (
    <div data-testid="harness-selector">
      <Picker
        label={harnessName}
        locked={locked}
        lockedTitle={lockedHarnessReason(harnessName)}
        ariaLabel={`Harness selector: ${harnessName}`}
        triggerTestId="harness-trigger"
        menuTestId="harness-dropdown"
        menuWidth="w-56"

        whenEmpty="readout"
        side="top"
        align="end"
        disabled={disabled}
      >
        {installed.map((agent) => {
          const rows = modelRowsFor(agent);
          return (

            <PickerOption
              key={agent.id}
              label={agent.name}
              detail={
                agent.hasRunnableModels
                  ? `${rows.length} model${rows.length === 1 ? "" : "s"} available`
                  : "needs a credential"
              }
              selected={agent.id === currentAgentId}
              disabled={!agent.hasRunnableModels}
              onSelect={() => onAgentChange(agent.id as AgentId)}
              testId={`harness-option-${agent.id}`}
            />
          );
        })}
      </Picker>
    </div>
  );
}

interface ModelSelectorProps {
  agents: AgentOption[];
  activeAgentId: AgentId;
  /** Called with the whole selection — a bare id cannot say who is billing you. */
  onModelChange?: (selection: ModelChoice) => void;
  modelInfo: ModelInfo | null;

  hasActiveSession?: boolean;

  seedFromHistory?: boolean;
  disabled?: boolean;
}

/**
 * Everything needed to render the model choice, shared with the composer's settings menu
 * (docs/260). A pending pick is the whole `(service, mode, model)` triple, not an id.
 */
export function useModelPickerState({
  agents,
  activeAgentId,
  onModelChange,
  modelInfo,
  hasActiveSession = false,
  seedFromHistory = false,
}: {
  agents: AgentOption[];
  activeAgentId: AgentId;
  onModelChange?: (selection: ModelChoice) => void;
  modelInfo: ModelInfo | null;
  hasActiveSession?: boolean;
  seedFromHistory?: boolean;
}) {

  const [pendingSelection, setPendingSelection] = useState<ModelChoice | undefined>(
    undefined,
  );

  const sessionId = useSessionStore((s) => s.sessionId);
  const pendingSessionRef = useRef<string | undefined>(sessionId);
  const pendingEchoRef = useRef<number>(0);
  const selectionEcho = useSessionStore((s) => (sessionId ? (s.modelSelectionEcho[sessionId] ?? 0) : 0));
  const currentSession = useSessionStore((s) => boundSession(s.sessions, sessionId, seedFromHistory));
  const sessionModel = currentSession?.model;

  const displayAgent = agents.find(
    (a) => a.id === displayedHarness(agents, activeAgentId, currentSession, seedFromHistory),
  );

  const rows = modelRowsFor(displayAgent);
  const groups = groupRows(rows);

  const savedSelection = getSavedModelSelection();
  const savedModel = savedSelection?.modelId ?? getSavedModelId();

  // Honour the seed only when the displayed harness offers it.
  const seededRow =
    !hasActiveSession && savedSelection
      ? rows.find(
          (r) =>
            r.serviceId === savedSelection.serviceId
            && r.billingMode === savedSelection.billingMode
            && r.modelId === savedSelection.modelId,
        )
      : undefined;
  const seededModel =
    hasActiveSession || !savedModel
      ? undefined
      : savedSelection
        ? seededRow?.modelId
        : (rows.some((r) => r.modelId === savedModel) ? savedModel : undefined);
  const pendingForCurrentSession =
    pendingSessionRef.current === sessionId ? pendingSelection : undefined;
  const pendingModelForCurrentSession = pendingForCurrentSession?.modelId;

  const liveModel = seedFromHistory ? undefined : (modelInfo?.model ?? undefined);
  const liveModelAlias = liveModel ? resolveModelAlias(liveModel) : undefined;
  const knownIds = rows.map((r) => r.modelId);
  const liveModelRow =
    liveModel
      ? (knownIds.includes(liveModel)
          ? liveModel
          : liveModelAlias && knownIds.includes(liveModelAlias)
            ? liveModelAlias
            : undefined)
      : undefined;
  const scopedLiveModel = liveModelRow ? liveModel : undefined;

  // One precedence for the label and the checkmark: pending pick, session row, live model,
  // saved seed, first row.
  const displayedModel =
    pendingModelForCurrentSession ?? sessionModel ?? scopedLiveModel ?? seededModel ?? rows[0]?.modelId;
  const selectedModel =
    pendingModelForCurrentSession ?? sessionModel ?? liveModelRow ?? seededModel ?? rows[0]?.modelId;

  const chosenGroupKey =
    pendingForCurrentSession?.serviceId
      ? `${pendingForCurrentSession.serviceId}:${pendingForCurrentSession.billingMode}`
      : hasActiveSession && currentSession?.serviceId && currentSession.billingMode
        ? `${currentSession.serviceId}:${currentSession.billingMode}`
        : seededRow
          ? seededRow.groupKey
          : undefined;

  const selectedGroupKey =
    chosenGroupKey ?? rows.find((r) => r.modelId === selectedModel)?.groupKey;

  /**
   * Never empty. With no model to name, an empty agent list means the agents are still loading.
   */
  const displayName =
    formatModelName(displayedModel ?? "") || (agents.length > 0 ? "No model" : "Loading...");

  const handleModelSelect = useCallback(
    (row: ModelRow) => {
      pendingSessionRef.current = sessionId;
      pendingEchoRef.current = selectionEcho;
      const selection: ModelChoice = {
        serviceId: row.serviceId,
        serviceName: row.serviceName,
        billingMode: row.billingMode,
        modelId: row.modelId,
        label: row.label,
      };
      setPendingSelection(selection);
      onModelChange?.(selection);
    },
    [onModelChange, sessionId, selectionEcho],
  );

  // The echo clears the pick whether the server accepted or refused it; a refusal leaves the
  // row unchanged. The live-model clear is for a pick the server never answered.
  const prevLiveRef = useRef(liveModel);
  const sessionMatchesPending =
    !!pendingSelection
    && sessionModel === pendingSelection.modelId
    && (!pendingSelection.serviceId
      || (currentSession?.serviceId === pendingSelection.serviceId
        && currentSession.billingMode === pendingSelection.billingMode));
  if (pendingSelection && selectionEcho > pendingEchoRef.current) {
    setPendingSelection(undefined);
  } else if (sessionMatchesPending) {
    setPendingSelection(undefined);
  } else if (pendingSelection && liveModel && liveModel !== prevLiveRef.current) {
    setPendingSelection(undefined);
  }
  prevLiveRef.current = liveModel;

  return {
    groups,
    /** The name on the trigger / anchor. Never empty — see its definition above. */
    displayName,

    selectedModel,
    selectedGroupKey,
    handleModelSelect,
  };
}

export function ModelSelector({
  agents,
  activeAgentId,
  onModelChange,
  modelInfo,
  hasActiveSession = false,
  seedFromHistory = false,
  disabled,
}: ModelSelectorProps) {
  const {
    groups,
    displayName,
    selectedModel,
    selectedGroupKey,
    handleModelSelect,
  } = useModelPickerState({
    agents,
    activeAgentId,
    onModelChange,
    modelInfo,
    hasActiveSession,
    seedFromHistory,
  });

  return (
    <div data-testid="model-selector">
      <Picker
        label={displayName}
        ariaLabel="Model selector"
        triggerTestId="model-trigger"
        menuTestId="model-dropdown"
        menuWidth="w-60"

        whenEmpty="readout"
        side="top"
        align="end"
        disabled={disabled}
      >
        {groups.map((group) => (
          <div key={group.key || "__ungrouped__"}>
            {group.serviceName && (
              <ModelGroupHeader
                serviceId={group.serviceId}
                serviceName={group.serviceName}
                billingMode={group.billingMode}
              />
            )}
            {group.rows.map((row) => (
              <PickerOption
                key={`${row.groupKey}-${row.modelId}`}
                label={row.label || formatModelName(row.modelId)}
                selected={
                  selectedModel === row.modelId
                  && (!selectedGroupKey || !row.groupKey || row.groupKey === selectedGroupKey)
                }
                onSelect={() => handleModelSelect(row)}
                testId={`model-option-${row.modelId}`}
                indent
              />
            ))}
          </div>
        ))}
      </Picker>
    </div>
  );
}
