/**
 * Chrome shared by every credential card in Settings → Model providers
 * (docs/252-custom-models). It names the service, never the harness, and holds no credential
 * logic.
 */

import type { ReactNode } from "react";
import { ServiceLogo } from "../ServiceLogo.js";
import { Badge } from "../ui/badge.js";
import { WithTooltip } from "../ui/tooltip.js";
import { BillingModePill, MODE_LABEL } from "../BillingModePill.js";
import type { BillingMode, ServiceDef } from "../../../server/shared/catalogue/index.js";

export { MODE_LABEL };

function ServiceAvatar({ service }: { service: ServiceDef }) {
  return (
    <span
      className="flex h-5 w-5 shrink-0 items-center justify-center rounded border border-(--color-border-secondary) bg-(--color-bg-secondary) text-(--color-text-primary)"
      aria-hidden="true"
      data-testid={`service-avatar-${service.id}`}
    >
      <ServiceLogo service={service} />
    </span>
  );
}

function ModelsControl({
  count,
  serviceName,
  onOpen,
  testId,
}: {
  count: number;
  serviceName: string;
  onOpen: () => void;
  testId: string;
}) {
  return (
    <WithTooltip side="left" label={`Every model ${serviceName} offers, and what can run them`}>
      <button
        type="button"
        onClick={onOpen}
        /* The visible text is a count; the accessible name is what it opens,
           which is also how `exclusions.ts` names it. */
        aria-label="Supported models"
        className="shrink-0 rounded px-1 py-0.5 text-[10px] text-(--color-text-tertiary) hover:bg-(--color-bg-hover) hover:text-(--color-text-secondary) focus:outline-none focus-visible:bg-(--color-bg-hover)"
        data-testid={`service-models-${testId}`}
      >
        {count} model{count === 1 ? "" : "s"}
      </button>
    </WithTooltip>
  );
}

export function ServiceCard({
  service,
  billingMode,
  credentialCount,
  countNoun,
  modelCount,
  onShowModels,
  routing,
  children,
  testId,
}: {
  service: ServiceDef;
  billingMode: BillingMode;

  credentialCount: number;

  countNoun: string;
  /** How many models this `(service, mode)` offers — the count, never the ids. */
  modelCount: number;

  onShowModels: () => void;
  /** The shaded band under the body. */
  routing?: ReactNode;
  children: ReactNode;
  testId: string;
}) {
  return (
    <div
      // Keep `shrink-0`: the panel is a flex column, and `overflow-hidden` would let the card
      // collapse.
      className="shrink-0 overflow-hidden rounded-md border border-(--color-border-secondary)"
      data-testid={testId}
    >
      <div className="space-y-1.5 p-2">
        {/* One line: avatar, name, mode, count — and the models control pinned
            to the far corner, which is the only thing on the card that is about
            ShipIt's catalogue rather than about the user's setup. */}
        <div className="flex items-center gap-2">
          <ServiceAvatar service={service} />
          {/* The card's name wraps rather than truncating — a card whose name
              reads "Vercel AI Gate…" in a narrow panel says less than the pill
              beside it. The pill, count and models control are all `shrink-0`,
              so the line grows in height and keeps its order. */}
          <h3 className="min-w-0 break-words text-xs font-medium text-(--color-text-primary)">
            {service.name}
          </h3>
          <BillingModePill
            billingMode={billingMode}
            data-testid={`service-mode-pill-${testId}`}
          />
          {credentialCount > 1 && (
            <Badge className="px-1.5 text-[10px]" data-testid={`service-count-pill-${testId}`}>
              {credentialCount} {countNoun}s
            </Badge>
          )}
          <span className="flex-1" />
          {modelCount > 0 && (
            <ModelsControl
              count={modelCount}
              serviceName={service.name}
              onOpen={onShowModels}
              testId={testId}
            />
          )}
        </div>

        {children}
      </div>

      {routing && (
        <div
          className="border-t border-(--color-border-secondary) bg-(--color-bg-secondary) px-2 py-1.5"
          data-testid={`service-routing-${testId}`}
        >
          {routing}
        </div>
      )}
    </div>
  );
}
