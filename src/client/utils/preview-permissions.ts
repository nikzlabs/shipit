import { PREVIEW_MEDIA, type PreviewMediaGrants } from "../../server/shared/preview-media.js";

const ALWAYS_ALLOWED = ["xr-spatial-tracking", "fullscreen", "autoplay", "clipboard-write"];

/**
 * The preview frame's `allow` attribute (docs/351-preview-browser-permissions).
 * An entry without an origin list covers the frame's own `src` origin only, so a
 * page that navigates the frame elsewhere passes nothing on.
 */
export function previewAllowAttribute(grants: PreviewMediaGrants | undefined): string {
  const granted = PREVIEW_MEDIA.filter(({ field }) => grants?.[field] === true).map(({ policy }) => policy);
  return [...ALWAYS_ALLOWED, ...granted].join("; ");
}
