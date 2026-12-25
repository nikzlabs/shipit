/**
 * What every service can run, over the whole catalogue and before any credential exists
 * (docs/252-custom-models reqs 23-24).
 * The columns are every harness ShipIt integrates; one this deployment lacks is marked, not
 * dropped. A model's support is a set, so each row has one glyph per harness.
 * Ask {@link eligibleEntriesForHarness}, never a second style join: the style and the
 * credential shape must be satisfied by the same credential.
 */

import { useMemo, useRef, useState } from "react";
import { CheckIcon, MinusIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../design-tokens.js";
import type { AgentId } from "../../../server/shared/types.js";
import type { AgentOption } from "../../agent-types.js";
import {
  allHarnesses,
  allServices,
  eligibleEntriesForHarness,
  type BillingMode,
  type FlatPrice,
  type HarnessDef,
  type ModelDef,
  type ModelPrice,
  type ServiceDef,
} from "../../../server/shared/catalogue/index.js";
import { credentialModeKey } from "../../../server/shared/types/domain-types/credential-route.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog.js";
import { ServiceLogo } from "../ServiceLogo.js";
import { MODE_LABEL } from "./ServiceCard.js";

function rowKey(serviceId: string, billingMode: BillingMode, modelId: string): string {
  return `${credentialModeKey(serviceId, billingMode)}:${modelId}`;
}

/**
 * Which harnesses can run each row, asked about a hypothetical credential. Built once: each
 * eligibility query walks the catalogue.
 */
function buildSupport(): Map<string, Set<AgentId>> {
  const support = new Map<string, Set<AgentId>>();
  for (const harness of allHarnesses()) {
    for (const service of allServices()) {
      for (const mode of service.modes) {

        for (const credential of mode.credentials) {
          for (const entry of eligibleEntriesForHarness(harness.id, [
            { serviceId: service.id, billingMode: mode.kind, via: credential.via },
          ])) {
            const key = rowKey(
              entry.selection.serviceId,
              entry.selection.billingMode,
              entry.selection.modelId,
            );
            const set = support.get(key) ?? new Set<AgentId>();
            set.add(harness.id);
            support.set(key, set);
          }
        }
      }
    }
  }
  return support;
}

/** `1M` / `200K` — the window as the user says it, never 1000000. */
function formatContext(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

function formatPrice(rate: number): string {
  if (rate === 0) return "$0";
  if (rate < 1) return `$${Number(rate.toFixed(3))}`;
  return `$${Number(rate.toFixed(2))}`;
}

const RATE_FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const satisfies readonly (keyof FlatPrice)[];

/** docs/329-tiered-model-pricing req 6 — "5× above 100K" when every rate scales alike, else the higher input / output. */
export function formatLongPrompt(price: ModelPrice): string | undefined {
  const tier = price.longPrompt;
  if (!tier) return undefined;
  const above = `above ${formatContext(tier.aboveTokens)}`;
  // A zero rate that stays zero says nothing about the multiple.
  const ratios = RATE_FIELDS
    .filter((f) => price[f] !== 0 || tier[f] !== 0)
    .map((f) => (price[f] === 0 ? Number.NaN : tier[f] / price[f]));
  const multiple = ratios[0];
  if (multiple !== undefined && ratios.every((r) => Math.abs(r - multiple) < 1e-9)) {
    return `${Number(multiple.toFixed(2))}× ${above}`;
  }
  return `${formatPrice(tier.input)} / ${formatPrice(tier.output)} ${above}`;
}

/**
 * The answer is `sr-only` text, not an `aria-label`, which is unreliable on a generic role.
 * It names both sides, because the cell sits away from the model name.
 */
function SupportCell({
  harness,
  model,
  runs,
  installed,
}: {
  harness: HarnessDef;
  model: ModelDef;
  runs: boolean;
  installed: boolean;
}) {
  const answer = !runs
    ? `${harness.name} cannot run ${model.label}`
    : installed
      ? `${harness.name} runs ${model.label}`
      : `${harness.name} runs ${model.label}, but ${harness.name} is not installed here`;
  return (
    <td
      className="px-1 py-1.5 text-center"
      data-testid={`supported-models-cell-${model.id}-${harness.id}`}
      data-runs={runs ? "yes" : "no"}
    >
      <span className="sr-only">{answer}</span>
      {runs ? (
        <CheckIcon
          aria-hidden
          size={ICON_SIZE.SM}
          weight="bold"
          className={`mx-auto text-(--color-success) ${installed ? "" : "opacity-40"}`}
        />
      ) : (
        <MinusIcon aria-hidden size={ICON_SIZE.SM} className="mx-auto text-(--color-text-tertiary)" />
      )}
    </td>
  );
}

function ModeTable({
  service,
  billingMode,
  models,
  harnesses,
  installedIds,
  support,
  narrowedTo,
  onNarrow,
}: {
  service: ServiceDef;
  billingMode: BillingMode;
  models: ModelDef[];
  harnesses: readonly HarnessDef[];
  installedIds: Set<string>;
  support: Map<string, Set<AgentId>>;
  narrowedTo: AgentId | undefined;

  onNarrow: (harnessId: AgentId) => void;
}) {
  const visible = narrowedTo
    ? models.filter((m) => support.get(rowKey(service.id, billingMode, m.id))?.has(narrowedTo))
    : models;
  if (visible.length === 0) return null;

  return (
    <div className="mb-3" data-testid={`supported-models-mode-${credentialModeKey(service.id, billingMode)}`}>
      <div className="mb-1 flex items-center gap-2">
        <span className="rounded-full border border-(--color-border-secondary) bg-(--color-bg-secondary) px-1.5 py-px text-[10px] text-(--color-text-secondary)">
          {MODE_LABEL[billingMode]}
        </span>
        <span className="text-[10px] text-(--color-text-tertiary)">
          {visible.length} model{visible.length === 1 ? "" : "s"}
        </span>
      </div>
      {/* Narrow viewports scroll the grid rather than crushing the columns —
          the harness columns are the part that cannot usefully shrink. */}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[30rem] border-collapse text-xs">
          <thead>
            <tr className="text-[10px] uppercase tracking-wider text-(--color-text-tertiary)">
              <th className="border-b border-(--color-border-secondary) px-1 py-1 text-left font-medium">
                Model
              </th>
              <th className="border-b border-(--color-border-secondary) px-1 py-1 text-right font-medium">
                Context
              </th>
              <th className="border-b border-(--color-border-secondary) px-1 py-1 text-right font-medium">
                In / out per M
              </th>
              {harnesses.map((harness) => (
                <th
                  key={harness.id}
                  className="w-20 border-b border-(--color-border-secondary) px-1 py-1 text-center align-bottom font-medium"
                >
                  <button
                    type="button"
                    onClick={() => onNarrow(harness.id)}
                    aria-pressed={narrowedTo === harness.id}
                    /* Names the action and the service: the head repeats in every mode
                       table. */
                    aria-label={
                      narrowedTo === harness.id
                        ? "Show every model again"
                        : `Show only the models ${harness.name} can run — ${service.name}, ${MODE_LABEL[billingMode]}`
                    }
                    title={
                      narrowedTo === harness.id
                        ? "Show every model again"
                        : `Show only the models ${harness.name} can run`
                    }
                    className={`w-full rounded px-1 py-0.5 text-[10px] uppercase tracking-wider ${
                      narrowedTo === harness.id
                        ? "bg-(--color-bg-hover) text-(--color-text-primary) ring-1 ring-(--color-border-focus)"
                        : "hover:bg-(--color-bg-hover) hover:text-(--color-text-primary)"
                    }`}
                    data-testid={`supported-models-narrow-${credentialModeKey(service.id, billingMode)}-${harness.id}`}
                  >
                    {harness.name}
                    {!installedIds.has(harness.id) && (
                      <span className="block text-[8.5px] normal-case tracking-normal text-(--color-text-tertiary)">
                        not installed
                      </span>
                    )}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map((model) => (
              <tr
                key={model.id}
                className="hover:bg-(--color-bg-secondary)"
                data-testid={`supported-models-row-${credentialModeKey(service.id, billingMode)}-${model.id}`}
              >
                <td className="border-b border-(--color-border-secondary) px-1 py-1.5">
                  <div className="text-(--color-text-primary)">{model.label}</div>
                  <div className="font-mono text-[10px] text-(--color-text-tertiary)">{model.id}</div>
                </td>
                <td className="border-b border-(--color-border-secondary) px-1 py-1.5 text-right whitespace-nowrap text-(--color-text-secondary)">
                  {formatContext(model.contextWindow.default)}
                </td>
                <td className="border-b border-(--color-border-secondary) px-1 py-1.5 text-right whitespace-nowrap text-(--color-text-secondary)">
                  {formatPrice(model.price.input)}
                  <span className="text-(--color-text-tertiary)"> / </span>
                  {formatPrice(model.price.output)}
                  {model.price.longPrompt && (
                    <div className="text-[10px] text-(--color-text-tertiary)">
                      {formatLongPrompt(model.price)}
                    </div>
                  )}
                </td>
                {harnesses.map((harness) => (
                  <SupportCell
                    key={harness.id}
                    harness={harness}
                    model={model}
                    runs={
                      support.get(rowKey(service.id, billingMode, model.id))?.has(harness.id) ?? false
                    }
                    installed={installedIds.has(harness.id)}
                  />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function SupportedModelsDialog({
  agentList = [],

  initialServiceId,
  onClose,
}: {
  agentList?: AgentOption[];
  initialServiceId?: string;
  onClose: () => void;
}) {
  const services = allServices();
  const harnesses = allHarnesses();
  const support = useMemo(buildSupport, []);
  /** An empty agent list means not loaded yet, so nothing is marked as not installed. */
  const installedIds = useMemo(
    () =>
      agentList.length === 0
        ? new Set(harnesses.map((h) => h.id as string))
        : new Set(agentList.filter((a) => a.installed).map((a) => a.id)),
    [agentList, harnesses],
  );

  const [narrowedTo, setNarrowedTo] = useState<AgentId | undefined>(undefined);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const sectionRefs = useRef<Record<string, HTMLElement | null>>({});
  /**
   * The inline ref callback re-attaches on every render, so scroll only once: narrowing must
   * not move the pane back.
   */
  const landed = useRef(false);

  const scrollTo = (serviceId: string): void => {
    const section = sectionRefs.current[serviceId];
    const pane = paneRef.current;
    if (!section || !pane) return;
    pane.scrollTop += section.getBoundingClientRect().top - pane.getBoundingClientRect().top;
  };

  const rows = services.flatMap((service) =>
    service.modes.flatMap((mode) =>
      mode.models.map((model) => rowKey(service.id, mode.kind, model.id)),
    ),
  );
  const shown = narrowedTo
    ? rows.filter((key) => support.get(key)?.has(narrowedTo)).length
    : rows.length;
  const narrowedHarness = harnesses.find((h) => h.id === narrowedTo);

  const keepsSomething = (service: ServiceDef): boolean =>
    !narrowedTo
    || service.modes.some((mode) =>
      mode.models.some((model) => support.get(rowKey(service.id, mode.kind, model.id))?.has(narrowedTo)),
    );

  return (
    <Dialog open onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <DialogContent
        className="flex max-h-[85vh] w-full max-w-[54rem] flex-col overflow-hidden p-0"
        data-testid="supported-models-dialog"
      >
        <div className="shrink-0 border-b border-(--color-border-secondary) p-4 pr-10">
          <DialogTitle className="text-sm font-semibold">Supported models</DialogTitle>
          <p className="mt-1.5 text-xs text-(--color-text-secondary)">
            Every model ShipIt&rsquo;s catalogue offers, per provider and billing mode. The harness
            columns are every harness ShipIt integrates &mdash; a model needs one that speaks its
            API style, and several may. A column marked <em>not installed</em> is a harness this
            deployment does not have. Prices are the provider&rsquo;s own rate per million tokens and
            are estimates; under a subscription they are what the tokens would have cost, not an
            extra charge.
          </p>
          {narrowedHarness && (
            <div
              className="mt-2.5 flex items-center gap-2 rounded-md border border-(--color-border-focus) bg-(--color-bg-secondary) px-2 py-1.5 text-xs text-(--color-text-primary)"
              data-testid="supported-models-narrowed"
            >
              <span>
                Showing only what <strong>{narrowedHarness.name}</strong> can run
              </span>
              <span className="text-(--color-text-tertiary)">
                {shown} of {rows.length} rows
              </span>
              <span className="flex-1" />
              <Button
                variant="ghost"
                size="sm"
                className="rounded"
                onClick={() => setNarrowedTo(undefined)}
                data-testid="supported-models-clear"
              >
                Clear
              </Button>
            </div>
          )}
        </div>

        <div className="flex min-h-0 flex-1">
          <nav
            className="w-44 shrink-0 overflow-y-auto border-r border-(--color-border-secondary) bg-(--color-bg-secondary) p-2 max-md:hidden"
            data-testid="supported-models-nav"
          >
            <p className="px-1.5 pb-1.5 text-[10px] uppercase tracking-wider text-(--color-text-tertiary)">
              Providers
            </p>
            {services.map((service) => (
              <button
                key={service.id}
                type="button"
                onClick={() => scrollTo(service.id)}

                className={`flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs hover:bg-(--color-bg-hover) ${
                  keepsSomething(service)
                    ? "text-(--color-text-secondary)"
                    : "text-(--color-text-tertiary) opacity-50"
                }`}
                data-testid={`supported-models-nav-${service.id}`}
              >
                <span className="flex w-3 shrink-0 justify-center">
                  <ServiceLogo service={service} />
                </span>
                {/* Wraps inside the nav's fixed width rather than cutting: the
                    name is the whole row, so a clipped one is a row you cannot
                    read. */}
                <span className="min-w-0 break-words">{service.name}</span>
              </button>
            ))}
          </nav>

          <div
            className="min-w-0 flex-1 overflow-y-auto p-4"

            ref={(el) => {
              paneRef.current = el;
              if (el && initialServiceId && !landed.current) {
                landed.current = true;
                scrollTo(initialServiceId);
              }
            }}
          >
            {services.map((service) => (
              <section
                key={service.id}
                ref={(el) => {
                  sectionRefs.current[service.id] = el;
                }}
                className="mb-4"
                data-testid={`supported-models-service-${service.id}`}
              >
                <h3 className="sticky top-0 z-10 mb-1.5 flex items-center gap-2 bg-(--color-bg-elevated) py-1 text-xs font-semibold text-(--color-text-primary)">
                  <span className="flex w-3 shrink-0 justify-center">
                    <ServiceLogo service={service} />
                  </span>
                  {service.name}
                </h3>
                {keepsSomething(service) ? (
                  service.modes.map((mode) => (
                    <ModeTable
                      key={mode.kind}
                      service={service}
                      billingMode={mode.kind}
                      models={mode.models}
                      harnesses={harnesses}
                      installedIds={installedIds}
                      support={support}
                      narrowedTo={narrowedTo}
                      onNarrow={(harnessId) =>
                        setNarrowedTo((current) => (current === harnessId ? undefined : harnessId))
                      }
                    />
                  ))
                ) : (
                  <p
                    className="text-[11px] text-(--color-text-tertiary)"
                    data-testid={`supported-models-none-${service.id}`}
                  >
                    Nothing here for {narrowedHarness?.name}.
                  </p>
                )}
              </section>
            ))}
          </div>
        </div>

        <div className="shrink-0 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-(--color-border-secondary) px-4 py-2 text-[11px] text-(--color-text-tertiary)">
          {/* Not "click": the column head is a button, so it is pressed by
              keyboard too, and naming one input method excludes the other. */}
          <span>Choose a harness column to show only what it runs</span>
          <span className="flex-1" />
          <span className="flex items-center gap-1">
            <CheckIcon aria-hidden size={ICON_SIZE.XS} weight="bold" className="text-(--color-success)" />
            runs it
          </span>
          <span className="flex items-center gap-1">
            <CheckIcon
              aria-hidden
              size={ICON_SIZE.XS}
              weight="bold"
              className="text-(--color-success) opacity-40"
            />
            not installed here
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
