import { useState } from "react";
import { VideoCameraIcon } from "@phosphor-icons/react";
import { PREVIEW_MEDIA, type PreviewMediaKind } from "../../../server/shared/preview-media.js";
import { ICON_SIZE } from "../../design-tokens.js";
import { useRepoStore } from "../../stores/repo-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import { parseRepoLabel } from "../../utils/repo-label.js";
import { Button } from "../ui/button.js";

/** The page chooses when the bar appears, so it could put Allow under a click already on its way. */
export const ALLOW_CLICK_DELAY_MS = 500;

/**
 * An app in the preview tried to use the camera, the microphone or screen
 * capture (docs/351-preview-browser-permissions req 3). Mount it with a key
 * naming `kinds`, so a changed question starts the click delay again.
 */
export function MediaRequestBar({
  kinds,
  repoUrl,
  onDismiss,
}: {
  kinds: PreviewMediaKind[];
  repoUrl: string | undefined;
  onDismiss: () => void;
}) {
  const [shownAt] = useState(() => Date.now());
  const known = useRepoStore((s) => s.repos.some((r) => r.url === repoUrl));
  const asked = PREVIEW_MEDIA.filter(({ kind }) => kinds.includes(kind));
  const names = new Intl.ListFormat("en").format(asked.map(({ noun }) => noun));

  const allow = async () => {
    if (!repoUrl || Date.now() - shownAt < ALLOW_CLICK_DELAY_MS) return;
    const grants = Object.fromEntries(asked.map(({ field }) => [field, true]));
    if (!await useRepoStore.getState().setRepoPreviewMedia(repoUrl, grants)) {
      useUiStore.getState().setToast({ message: "Could not save the permission. Try again.", variant: "error" });
    }
  };

  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-2 px-3 py-1.5 border-b border-(--color-border-secondary) bg-(--color-accent-subtle) text-xs text-(--color-text-primary)"
      data-testid="media-request-bar"
    >
      <VideoCameraIcon size={ICON_SIZE.SM} className="text-(--color-accent) shrink-0" />
      <span className="flex-1 min-w-48">
        This app wants to use {names}.
        <span className="ml-1 text-(--color-text-secondary)">
          {repoUrl && known
            ? `Allow it for every session of ${parseRepoLabel(repoUrl)}? The preview reloads.`
            : "ShipIt saves this per repository, and this session has none. It works in a tab of its own."}
        </span>
      </span>
      <span className="flex items-center gap-2 ml-auto">
        <Button variant="secondary" size="md" onClick={onDismiss}>
          {repoUrl && known ? "Not now" : "Dismiss"}
        </Button>
        {repoUrl && known && (
          <Button variant="primary" size="md" onClick={() => void allow()}>Allow</Button>
        )}
      </span>
    </div>
  );
}
