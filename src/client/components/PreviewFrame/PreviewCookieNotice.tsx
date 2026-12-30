import { WarningIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../design-tokens.js";
import { Button } from "../ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.js";

const LINK = "text-(--color-text-link) hover:underline";

export function PreviewCookieNotice({
  shipitUrl,
  previewUrl,
}: {
  /** ShipIt at the address where the pane keeps cookies. */
  shipitUrl: string;
  previewUrl: string | null;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          title="Cookies do not work in this pane"
          aria-label="Cookies do not work in this pane"
          className="h-7 w-7 p-0 text-(--color-warning) hover:text-(--color-warning)"
        >
          <WarningIcon size={ICON_SIZE.SM} />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="p-3 text-xs text-(--color-text-secondary) space-y-2">
        <p className="font-medium text-(--color-text-primary)">Cookies do not work in this pane</p>
        <p>
          At this Tailscale address the browser drops every cookie of the previewed app, so signing in to it fails.
        </p>
        <p>
          To keep them,{" "}
          {previewUrl && (
            <>
              <a href={previewUrl} target="_blank" rel="noopener noreferrer" className={LINK}>open the preview in a new tab</a>
              {", or "}
            </>
          )}
          <a href={shipitUrl} target="_blank" rel="noopener noreferrer" className={LINK}>
            open ShipIt at {new URL(shipitUrl).host}
          </a>.
        </p>
      </PopoverContent>
    </Popover>
  );
}
