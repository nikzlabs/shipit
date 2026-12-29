import { InfoIcon, SlidersHorizontalIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { useUiStore } from "../stores/ui-store.js";
import { ScheduledRunLine, useScheduledRunLineShown } from "./ScheduledRunBanner.js";
import type { SessionCapabilities, SessionListRow } from "../../server/shared/types.js";

/**
 * Derived from the session's capabilities (docs/211-sandbox-sessions). Never persist it as a
 * chat card; a granted change has its own card (`SessionSettingsChangeCard`).
 */
export function SandboxBanner({
  capabilities,
  run,
}: {
  capabilities?: SessionCapabilities;
  /** docs/324-scheduled-sessions — a scheduled run's line, which shares this bar (`ScheduledRunLine`). */
  run?: SessionListRow;
}) {
  const runShown = useScheduledRunLineShown(run);
  const granted: string[] = [];
  if (capabilities?.git) granted.push("GitHub");
  if (capabilities?.docker) granted.push("Docker");
  if (capabilities?.network) granted.push("Network");
  if (capabilities?.sessions) granted.push("Start sessions");

  return (
    <div className="px-3 pt-1.5 pb-1">
      <div className="rounded-lg border border-(--color-sandbox-border) bg-(--color-sandbox-subtle) px-3.5 py-2.5">
        {runShown && run && (
          <div className="mb-2 border-b border-(--color-sandbox-border) pb-2">
            <ScheduledRunLine session={run} />
          </div>
        )}
        <div className="flex items-start gap-2.5 text-[12.5px]">
          <InfoIcon size={ICON_SIZE.SM} weight="fill" className="shrink-0 mt-0.5 text-(--color-sandbox)" />
          <div className="min-w-0 flex-1 text-(--color-text-secondary)">
            <span className="font-semibold text-(--color-sandbox)">Sandbox session — no repository bound.</span>{" "}
            The agent clones and pushes repos itself, so there&apos;s no live preview or PR card here.
            {" "}Granted:{" "}
            <span className="font-semibold text-(--color-text-primary)">
              {granted.length > 0 ? granted.join(" · ") : "nothing"}
            </span>.
          </div>
          <button
            type="button"
            onClick={() => useUiStore.getState().setSessionSettingsDialogOpen(true)}
            data-testid="sandbox-banner-edit-capabilities"
            className="shrink-0 flex items-center gap-1 rounded-md border border-(--color-sandbox-border) px-1.5 py-0.5 text-[11px] font-medium text-(--color-sandbox) hover:bg-(--color-bg-hover)"
          >
            <SlidersHorizontalIcon size={ICON_SIZE.XS} />
            Change
          </button>
        </div>
      </div>
    </div>
  );
}
