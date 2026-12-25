import { useCallback, useState } from "react";
import { BrainIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { getSavedReasoning, saveReasoning } from "../utils/local-storage.js";
import { Picker, PickerOption } from "./pickers/Picker.js";
import { useBoundModelSelection } from "./ModelPicker.js";
import { reasoningOptionsFor } from "../../server/shared/catalogue/index.js";
import type { AgentOption } from "../agent-types.js";
import type { AgentId } from "../../server/shared/types.js";

export function useReasoningPickerState({
  agent,
  sessionReasoning,
  onChange,
  seedFromHistory = false,
}: {
  agent: AgentOption | undefined;
  sessionReasoning: string | undefined;
  onChange: (effort: string | null) => void;
  seedFromHistory?: boolean;
}) {
  const [pending, setPending] = useState<string | null | undefined>(undefined);

  const select = useCallback(
    (effort: string | null) => {
      if (!agent) return;
      setPending(effort);
      saveReasoning(agent.id, effort);
      onChange(effort);
    },
    [agent, onChange],
  );

  // docs/274-grok-build-harness req 14: the levels this selection honours, not the harness's raw
  // list.
  const selection = useBoundModelSelection(seedFromHistory);
  const reasoning = agent?.reasoning;
  const options = agent ? reasoningOptionsFor(agent.id as AgentId, selection) : [];
  if (!agent || !reasoning || options.length === 0) return null;

  const current =
    pending !== undefined
      ? pending ?? undefined
      : sessionReasoning ?? (seedFromHistory ? getSavedReasoning(agent.id) : undefined);

  return {

    label: reasoning.label,

    options: [{ value: null as string | null, label: "Default" }, ...options],
    current,
    currentLabel: options.find((o) => o.value === current)?.label ?? "Default",
    select,
  };
}

/**
 * docs/217-per-agent-reasoning: reasoning is per session. The localStorage seed is only for
 * the new-session composer (`seedFromHistory`); an active session at Default must show
 * Default.
 * Key this component on the session id, so an optimistic pick cannot linger across a switch.
 */
export function ReasoningSelector({
  agent,
  sessionReasoning,
  onChange,
  disabled,
  seedFromHistory = false,
}: {
  agent: AgentOption | undefined;
  sessionReasoning: string | undefined;

  onChange: (effort: string | null) => void;
  disabled?: boolean;

  seedFromHistory?: boolean;
}) {
  const state = useReasoningPickerState({ agent, sessionReasoning, onChange, seedFromHistory });
  if (!state) return null;
  const { label, options, current, currentLabel, select: handleSelect } = state;

  return (
    <div data-testid="reasoning-selector">
      <Picker
        label={currentLabel}
        icon={<BrainIcon size={ICON_SIZE.XS} className="text-(--color-text-tertiary)" />}
        ariaLabel={`${label} selector`}
        title={`${label}: ${currentLabel}`}
        triggerTestId="reasoning-trigger"
        menuTestId="reasoning-dropdown"
        menuLabel={label}
        menuWidth="w-44"
        side="top"
        align="end"
        disabled={disabled}
      >
        {options.map((opt) => (
          <PickerOption
            key={opt.value ?? "__default__"}
            label={opt.label}
            selected={(opt.value ?? undefined) === (current ?? undefined)}
            onSelect={() => handleSelect(opt.value)}
            testId={`reasoning-option-${opt.value ?? "default"}`}
            indent
          />
        ))}
      </Picker>
    </div>
  );
}
