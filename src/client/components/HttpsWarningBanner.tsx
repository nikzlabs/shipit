import { WarningCircleIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { useUiStore } from "../stores/ui-store.js";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.js";
import type { HttpsNotice } from "../../server/shared/types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function headline(notice: HttpsNotice, compact: boolean): string {
  if (notice.problem === "access") return compact ? "Https problem" : "The https address does not work";
  const days = Math.floor((Date.parse(notice.endsAt) - Date.now()) / DAY_MS);
  if (days < 0) return compact ? "Https ended" : "The https certificate has ended";
  const left = days === 0 ? "in less than a day" : `in ${days} ${days === 1 ? "day" : "days"}`;
  return compact ? `Https ends ${left}` : `The https certificate ends ${left}`;
}

/** Https over Tailscale stops, or has stopped, unless the user acts (docs/353-tailnet-https-previews). */
export function HttpsWarningBanner({ compact = false }: { compact?: boolean }) {
  const notice = useUiStore((s) => s.httpsNotice);
  if (!notice) return null;

  return (
    <Popover>
      <div role="status" className="inline-flex">
        <PopoverTrigger asChild>
          <button
            type="button"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-(--color-warning) bg-(--color-bg-elevated) text-xs font-medium whitespace-nowrap text-(--color-warning) shadow-lg hover:bg-(--color-bg-hover) transition-colors"
            data-testid="https-warning-banner"
          >
            <WarningCircleIcon size={ICON_SIZE.XS} weight="fill" className="shrink-0" />
            {headline(notice, compact)}
          </button>
        </PopoverTrigger>
      </div>
      <PopoverContent className="w-[26rem] max-w-[calc(100vw-1.5rem)] p-3 space-y-2 text-xs text-(--color-text-primary)">
        <p>
          {notice.problem === "access"
            ? `ShipIt cannot be reached at https://${notice.name}. The http address keeps working.`
            : `ShipIt could not renew the certificate of ${notice.name}. After ${new Date(notice.endsAt).toLocaleDateString()}, browsers refuse to open ShipIt and its previews there. The http address keeps working.`}
        </p>
        {notice.reason && (
          <p className="text-(--color-text-secondary) break-words">Last error: {notice.reason}</p>
        )}
        <p>Run this on the server. It says what is wrong, or repairs it:</p>
        <code className="block rounded bg-(--color-bg-secondary) p-2 overflow-x-auto whitespace-nowrap">
          bash /opt/shipit/deployment/vps/tailnet-https.sh
        </code>
      </PopoverContent>
    </Popover>
  );
}
