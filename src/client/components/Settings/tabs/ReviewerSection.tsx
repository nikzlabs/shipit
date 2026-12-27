/**
 * The two ranked reviewer slots (docs/261), rendered by `RolesSettings`.
 * The server sends each slot's resolution; never re-derive the harness, level or ranking
 * here.
 * Pinning is atomic: editing any control pins the whole tuple. Reset to auto and the
 * Auto-configured menu row undo it.
 */

import { useRef, useState, type ReactNode } from "react";
import { ArrowCounterClockwiseIcon, BrainIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../../design-tokens.js";
import { Badge } from "../../ui/badge.js";
import { Button } from "../../ui/button.js";
import { Picker, PickerOption } from "../../pickers/Picker.js";
import { ServiceSelector } from "../../pickers/ServiceSelector.js";
import {
  eligibleModelsOf,
  modelAfterServiceChange,
  modelsOfService,
  servicesOf,
  canonicalKeyOf,
  type ServiceChoice,
} from "../../pickers/model-choice.js";
import { BillingModePill } from "../../BillingModePill.js";
import { reasoningOptionsFor } from "../../../../server/shared/catalogue/index.js";
import { useSettingsStore } from "../../../stores/settings-store.js";
import { useUiStore } from "../../../stores/ui-store.js";
import { settingCopy } from "../declared.js";
import type { AgentOption, EligibleModelOption } from "../../../agent-types.js";
import type {
  ReviewerPinPatch,
  ReviewerResolved,
  ReviewerSlotView,
} from "../../../../server/shared/types/agent-types.js";

/**
 * Re-read the reviewer slots from the server.
 *
 * Used only after an ambiguous write failure: a dropped connection cannot say
 * whether the server committed, so the tab asks rather than keeping a value
 * that may already be wrong. Failing quietly is right here — this runs behind a
 * toast that already reported the real problem, and a second toast about the
 * reconciliation would name a symptom rather than a cause.
 */
async function refetchReviewers(): Promise<void> {
  try {
    const res = await fetch("/api/bootstrap");
    if (!res.ok) return;
    const data = (await res.json()) as { settings?: { reviewers?: ReviewerSlotView[] } };
    if (data.settings?.reviewers) useSettingsStore.getState().setReviewers(data.settings.reviewers);
  } catch {
    // Still offline. The next `agent_list` push or reload reconciles.
  }
}

function reportEffortChange(
  slot: string,
  requested: ReviewerPinPatch | null,
  views: ReviewerSlotView[],
): void {
  const asked = requested?.reasoningEffort;
  if (!asked) return;
  const view = views.find((v) => v.slot === slot);
  const stored = view?.pin?.reasoningEffort;
  if (!view || stored === asked) return;
  const where = view.resolved?.harnessName ?? "the harness it derives";
  const model = view.resolved?.label ?? view.pin?.modelId ?? "that model";
  const level = view.resolved?.reasoningLabel ?? stored;
  useUiStore.getState().setToast({
    message: level
      ? `${where} does not offer ${asked} on ${model} — pinned at ${level} instead.`
      : `${where} sends no reasoning level on ${model} — pinned without one.`,
  });
}

const SLOT_TITLE: Record<string, string> = {
  first: "Reviewer 1",
  second: "Reviewer 2",
};

function reasoningFor(agents: AgentOption[], harnessId: string | undefined) {
  if (!harnessId) return undefined;
  return agents.find((a) => a.id === harnessId)?.reasoning;
}

export function ReviewerSection({
  agentList = [],
  metadata,
}: {
  agentList?: AgentOption[];
  /** The reviewer's description and standing instructions, edited by `RolesSettings`. */
  metadata?: ReactNode;
}) {
  const reviewers = useSettingsStore((s) => s.reviewers);
  /** A set, not one id: both slots can have a write in flight. */
  const [saving, setSaving] = useState<ReadonlySet<string>>(() => new Set());

  const latestWrite = useRef(0);

  const models = eligibleModelsOf(agentList);
  const services = servicesOf(models);

  /** Not optimistic: slot 2 is ranked against slot 1, so one edit can change both. */
  const save = async (slot: string, value: ReviewerPinPatch | null) => {
    const write = ++latestWrite.current;
    setSaving((prev) => new Set(prev).add(slot));
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reviewers: { [slot]: value } }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const result = (await res.json()) as { reviewers?: ReviewerSlotView[] };
      if (result.reviewers && write === latestWrite.current) {
        useSettingsStore.getState().setReviewers(result.reviewers);
        reportEffortChange(slot, value, result.reviewers);
      }
    } catch (err) {
      useUiStore.getState().setToast({
        message: err instanceof Error ? err.message : "Failed to update the reviewer",
        variant: "error",
      });
      console.error("[settings] set reviewer failed:", err);

      if (write === latestWrite.current) void refetchReviewers();
    } finally {
      setSaving((prev) => {
        const next = new Set(prev);
        next.delete(slot);
        return next;
      });
    }
  };

  return (
    <div className="flex flex-col gap-4" data-testid="reviewer-tab">
      <div>
        <h3 className="text-sm font-medium text-(--color-text-primary)">
          {settingCopy("reviewers").label}
        </h3>
        <p className="mt-0.5 text-xs text-(--color-text-tertiary)">
          {settingCopy("reviewers").description}
        </p>
        {/* Not the setting's own words: how ShipIt ranks the two, which is a
            rule of the feature rather than of the stored value. */}
        <p className="mt-0.5 text-xs text-(--color-text-tertiary)">
          ShipIt uses whichever is furthest from the model that wrote the work, preferring a
          different model family above everything else. Left alone, a reviewer follows this
          install: add a provider and it improves on its own.
        </p>
      </div>

      {metadata}

      {reviewers.length === 0 ? (
        <div
          className="rounded-md border border-dashed border-(--color-border-secondary) p-6 text-center"
          data-testid="reviewer-loading"
        >
          <p className="text-sm text-(--color-text-secondary)">Loading reviewers…</p>
        </div>
      ) : (
        reviewers.map((view) => (
          <ReviewerSlotCard
            key={view.slot}
            view={view}
            models={models}
            services={services}
            reasoning={reasoningFor(agentList, view.resolved?.harnessId)}
            busy={saving.has(view.slot)}
            onSave={(value) => void save(view.slot, value)}
          />
        ))
      )}
    </div>
  );
}

function ReviewerSlotCard({
  view,
  models,
  services,
  reasoning,
  busy,
  onSave,
}: {
  view: ReviewerSlotView;
  models: EligibleModelOption[];
  services: ServiceChoice[];
  reasoning: AgentOption["reasoning"];
  busy: boolean;
  onSave: (value: ReviewerPinPatch | null) => void;
}) {
  const { resolved } = view;
  const pinned = view.source === "pinned";
  /**
   * docs/274 req 14 — the levels this reviewer's SELECTION honours.
   *
   * Not `reasoning.options`, which is the harness's vocabulary: a harness can
   * declare levels and send none on a given row (grok, key-billed), and
   * `resolveReviewerPinPatch` re-derives a level in exactly that case — so
   * reading the vocabulary here renders a menu whose every value is discarded on
   * arrival, offering a choice that cannot be made.
   */
  const reviewerLevels = () =>
    resolved
      ? reasoningOptionsFor(resolved.harnessId, {
          serviceId: resolved.serviceId,
          billingMode: resolved.billingMode,
          modelId: resolved.modelId,
        })
      : [];

  const serviceModels = modelsOfService(models, resolved);

  const currentModel =
    serviceModels.find((m) => m.modelId === resolved?.modelId) ?? resolved ?? view.pin;

  const changeService = (service: ServiceChoice) => {
    const next = modelAfterServiceChange(currentModel, modelsOfService(models, service));
    if (!next) return;
    const currentKey = canonicalKeyOf(currentModel);
    const keptModel = !!currentKey && next.canonicalModelKey === currentKey;
    onSave({
      serviceId: next.serviceId,
      billingMode: next.billingMode,
      modelId: next.modelId,
      ...(keptModel && resolved?.reasoningEffort
        ? { reasoningEffort: resolved.reasoningEffort }
        : {}),
    });
  };

  const pinnedEffortLabel =
    view.pin?.reasoningEffort !== undefined
    && resolved?.reasoningEffort === view.pin.reasoningEffort
      ? (resolved?.reasoningLabel ?? view.pin.reasoningEffort)
      : view.pin?.reasoningEffort;

  const autoDetail = pinned
    ? "follow this install again"
    : resolved
      ? `${resolved.serviceName} · ${resolved.label}`
      : "nothing runnable yet";

  return (
    <div
      className="shrink-0 overflow-hidden rounded-md border border-(--color-border-secondary)"
      data-testid={`reviewer-slot-${view.slot}`}
    >
      <div className="space-y-3 p-3">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-medium text-(--color-text-primary)">
                {SLOT_TITLE[view.slot] ?? view.slot}
              </h3>
              <Badge
                variant={pinned ? "info" : "default"}
                className="px-1.5 text-[10px]"
                data-testid={`reviewer-state-${view.slot}`}
              >
                {pinned ? "Pinned" : "Auto-configured"}
              </Badge>
            </div>
            {/* The harness is a prediction, because a review prefers another harness than the
                implementer's, which this view does not know. Each harness that replaces the
                pinned level is listed after it. */}
            <div
              className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-(--color-text-tertiary)"
              data-testid={`reviewer-resolution-${view.slot}`}
            >
              {resolved ? (
                <>
                  <span>Currently {resolved.serviceName}</span>
                  <BillingModePill
                    billingMode={resolved.billingMode}
                    data-testid={`reviewer-mode-pill-${view.slot}`}
                  />
                  <span>
                    · {resolved.label}
                    {resolved.reasoningEffort && ` at ${resolved.reasoningLabel ?? resolved.reasoningEffort}`}
                  </span>
                  {/* "Preferring", because the avoided harness is still used when it is the
                      only routable one. */}
                  <span data-testid={`reviewer-harness-${view.slot}`}>
                    · harness selected per review, preferring one the reviewed session is
                    not on — {resolved.harnessName} with no session to avoid
                  </span>
                  {pinnedEffortLabel
                    && resolved.effortSubstitutions?.map((sub) => (
                      <EffortSubstitutionNote
                        key={sub.harnessId}
                        slot={view.slot}
                        pinnedEffort={pinnedEffortLabel}
                        substitution={sub}
                      />
                    ))}
                </>
              ) : view.unavailableReason === "pin_unavailable" ? (
                <span className="text-(--color-warning)">
                  {view.pin?.modelId} is no longer available — its credential or its harness is
                  gone. Reviews fall through to the other reviewer until you pick another.
                </span>
              ) : (
                <span>Nothing to review with yet — add a credential under Model providers.</span>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ServiceSelector
            services={services}
            selected={resolved}
            onChange={changeService}
            disabled={busy}
            idPrefix={`reviewer-${view.slot}`}
          />
          {/* No models, no control; Reset to auto below still un-pins a stranded slot. */}
          {serviceModels.length > 0 && (
            <ModelMenu
              slot={view.slot}
              models={serviceModels}
              autoDetail={autoDetail}
              pinned={pinned}
              triggerLabel={resolved ? resolved.label : (view.pin?.modelId ?? "Unavailable")}
              disabled={busy}
              selected={pinned ? resolved?.modelId : undefined}
              onPick={(model) =>
                onSave({
                  serviceId: model.serviceId,
                  billingMode: model.billingMode,
                  modelId: model.modelId,
                })
              }
              onReset={() => onSave(null)}
            />
          )}

          {reasoning && reviewerLevels().length > 0 && (
            <ReasoningMenu
              slot={view.slot}
              label={reasoning.label}
              options={reviewerLevels()}
              current={resolved?.reasoningEffort}
              disabled={busy || !resolved}
              onPick={(effort) => {
                if (!resolved) return;

                onSave({
                  serviceId: resolved.serviceId,
                  billingMode: resolved.billingMode,
                  modelId: resolved.modelId,
                  reasoningEffort: effort,
                });
              }}
            />
          )}

          {pinned && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onSave(null)}
              data-testid={`reviewer-reset-${view.slot}`}
              aria-label={`Reset ${SLOT_TITLE[view.slot] ?? view.slot} to auto`}
            >
              <ArrowCounterClockwiseIcon size={ICON_SIZE.XS} />
              Reset to auto
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function EffortSubstitutionNote({
  slot,
  pinnedEffort,
  substitution,
}: {
  slot: string;
  pinnedEffort: string;
  substitution: NonNullable<ReviewerResolved["effortSubstitutions"]>[number];
}) {
  const instead = substitution.reasoningLabel ?? substitution.reasoningEffort;
  return (
    <span
      className="text-(--color-warning)"
      data-testid={`reviewer-effort-substituted-${slot}-${substitution.harnessId}`}
    >
      · {substitution.harnessName} does not offer {pinnedEffort} here —{" "}
      {instead ? `a review there runs at ${instead}` : "a review there sets no level"}
    </span>
  );
}

function ModelMenu({
  slot,
  models,
  autoDetail,
  pinned,
  triggerLabel,
  selected,
  disabled,
  onPick,
  onReset,
}: {
  slot: string;
  models: EligibleModelOption[];
  autoDetail: string;
  pinned: boolean;
  triggerLabel: string;

  selected: string | undefined;
  disabled: boolean;
  onPick: (model: EligibleModelOption) => void;
  onReset: () => void;
}) {
  return (
    <Picker
      label={triggerLabel}
      ariaLabel={`Model for ${SLOT_TITLE[slot] ?? slot}`}
      triggerTestId={`reviewer-model-trigger-${slot}`}
      menuTestId={`reviewer-model-menu-${slot}`}
      menuWidth="w-72"
      disabled={disabled}
    >
      {/* `detail` gives the resolved value its own line, so it has the full row width. */}
      <PickerOption
        label="Auto-configured"
        detail={autoDetail}
        selected={!pinned}
        onSelect={onReset}
        testId={`reviewer-model-auto-${slot}`}
      />
      {models.map((model) => (
        <PickerOption
          key={`${model.serviceId}:${model.billingMode}:${model.modelId}`}
          label={model.label}
          selected={selected === model.modelId}
          onSelect={() => onPick(model)}
          testId={`reviewer-model-option-${slot}-${model.modelId}`}
        />
      ))}
    </Picker>
  );
}

function ReasoningMenu({
  slot,
  label,
  options,
  current,
  disabled,
  onPick,
}: {
  slot: string;
  label: string;
  options: { value: string; label: string }[];
  current: string | undefined;
  disabled: boolean;
  onPick: (value: string) => void;
}) {
  const currentLabel = options.find((o) => o.value === current)?.label ?? current ?? label;
  return (
    <Picker
      label={currentLabel}
      icon={<BrainIcon size={ICON_SIZE.XS} className="text-(--color-text-tertiary)" />}
      ariaLabel={`${label} for ${SLOT_TITLE[slot] ?? slot}`}
      triggerTestId={`reviewer-reasoning-trigger-${slot}`}
      menuTestId={`reviewer-reasoning-menu-${slot}`}
      menuLabel={label}
      menuWidth="w-48"
      disabled={disabled}
    >
      {options.map((option) => (
        <PickerOption
          key={option.value}
          label={option.label}
          selected={option.value === current}
          onSelect={() => onPick(option.value)}
          testId={`reviewer-reasoning-option-${slot}-${option.value}`}
          indent
        />
      ))}
    </Picker>
  );
}
