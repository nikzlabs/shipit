/**
 * Which model runs ShipIt's own background work (docs/252-custom-models req 9). The harness
 * is derived and only shown.
 * Options come from the server's `backgroundWorkModels`, not `eligibleModelsOf(agentList)`: a
 * direct provider call needs no installed harness (docs/299-direct-provider-calls req 3).
 * There is no reasoning control on purpose: background work has no level to set.
 */

import { useSettingsStore } from "../../stores/settings-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import { Picker, PickerOption } from "../pickers/Picker.js";
import { ServiceSelector } from "../pickers/ServiceSelector.js";
import {
  modelAfterServiceChange,
  modelsOfService,
  servicesOf,
  serviceKeyOf,
  type ServiceChoice,
} from "../pickers/model-choice.js";

import type { SettingKey } from "../../../server/shared/settings-catalogue/index.js";
import { SettingCopy } from "./declared.js";
import { useSetting } from "./declared-setting.js";

interface Pin {
  serviceId: string;
  billingMode: "sub" | "key";
  modelId: string;
}

function pinOf(value: unknown): Pin | null {
  const row = value as Partial<Pin> | null | undefined;
  return row && typeof row.serviceId === "string" && typeof row.modelId === "string"
    && (row.billingMode === "sub" || row.billingMode === "key")
    ? { serviceId: row.serviceId, billingMode: row.billingMode, modelId: row.modelId }
    : null;
}

export function BackgroundWorkSection({ settingKey }: { settingKey: SettingKey }) {
  // The pin is the declared value: optimistic, sequenced per setting, and rolled
  // back to the last value the SERVER accepted rather than the one this component
  // last saw (inventory.md P6).
  const { value, set } = useSetting(settingKey);
  const pinned = pinOf(value);
  const resolved = useSettingsStore((s) => s.nonTurnModelResolved);
  const models = useSettingsStore((s) => s.backgroundWorkModels);
  const agentList = useUiStore((s) => s.agentList);
  const services = servicesOf(models);

  /**
   * The pin leads, because the resolution arrives one settings refresh after a save. The
   * resolution shows only when there is no pin, or the pin names nothing this install can
   * run.
   */
  const pinnedOption = pinned
    && models.find(
      (m) =>
        m.serviceId === pinned.serviceId
        && m.billingMode === pinned.billingMode
        && m.modelId === pinned.modelId,
    );
  const pinnedIsStale = !!pinned && !pinnedOption;

  const current = pinnedOption ?? resolved ?? undefined;
  const serviceModels = modelsOfService(models, current);

  const currentModel = serviceModels.find((m) => m.modelId === current?.modelId)
    ?? current
    ?? pinned
    ?? undefined;

  // Read the resolution only while it describes the selection: never name a harness for a
  // model the user has just replaced.
  const resolution = resolved && current && serviceKeyOf(resolved) === serviceKeyOf(current)
    && resolved.modelId === current.modelId
    ? resolved
    : undefined;
  const executionLine = !resolution
    ? undefined
    : resolution.execution === "direct"
      ? "Called directly · no harness, no container"
      : resolution.harnessId
        ? `Runs on ${agentList.find((a) => a.id === resolution.harnessId)?.name ?? resolution.harnessId}`
        : undefined;

  const changeService = (service: ServiceChoice) => {
    const next = modelAfterServiceChange(currentModel, modelsOfService(models, service));
    if (!next) return;
    void set({ serviceId: next.serviceId, billingMode: next.billingMode, modelId: next.modelId });
  };

  return (
    <div className="space-y-2.5 py-1" data-testid="background-work-section">
        <div className="min-w-0">
          <SettingCopy settingKey={settingKey} heading />
          {executionLine && (
            <p
              className="mt-1 text-[11px] text-(--color-text-tertiary)"
              data-testid="background-work-execution"
            >
              {executionLine}
            </p>
          )}
          {!resolved && pinnedIsStale && pinned && (
            /* The server still holds this pin and fails it on every job, and no control
               names the model. */
            <p className="mt-1 text-[11px] text-(--color-warning)">
              {/* No cause is named: a pin can go stale with its credential and harness
                  present (docs/299-direct-provider-calls req 3). */}
              {pinned.modelId} can no longer run background work on this install.
              Background work is failing until you pick another provider.
            </p>
          )}
          {!resolved && !pinnedIsStale && (
            <p className="mt-1 text-[11px] text-(--color-text-tertiary)">
              {/* No direction: declarations decide where the provider list sits
                  (docs/308-data-driven-settings req 11). */}
              Nothing to run it on yet — add a model provider.
            </p>
          )}
        </div>
        {(services.length > 0 || (pinnedIsStale && pinned)) && (
        <div className="flex flex-wrap items-center gap-2">
          <ServiceSelector
            services={services}
            selected={current}
            onChange={changeService}
            idPrefix="background-work"
            fallbackLabel={pinnedIsStale && pinned ? pinned.serviceId : "No provider"}
          />
          {serviceModels.length > 0 && (
            <Picker
              label={
                current ? current.label : pinnedIsStale && pinned ? pinned.modelId : "Unavailable"
              }
              ariaLabel="Model for background work"
              triggerTestId="background-work-model"
              menuTestId="background-work-model-menu"
              menuWidth="w-72"
              align="start"
            >
              {serviceModels.map((model) => (
                <PickerOption
                  key={`${serviceKeyOf(model)}:${model.modelId}`}
                  label={model.label}

                  selected={current?.modelId === model.modelId}
                  onSelect={() =>
                    { void set({
                      serviceId: model.serviceId,
                      billingMode: model.billingMode,
                      modelId: model.modelId,
                    }); }
                  }
                  testId={`background-work-model-option-${model.modelId}`}
                />
              ))}
            </Picker>
          )}
        </div>
      )}
    </div>
  );
}
