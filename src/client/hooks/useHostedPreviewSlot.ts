// eslint-disable-next-line no-restricted-imports -- useEffect: mirror the active hosted preview into the iframe pool, an external DOM-backed store
import { useEffect } from "react";
import { previewAllowAttribute } from "../utils/preview-permissions.js";
import type { HostedPreview } from "../../server/shared/shipit-config.js";
import type { IframePool } from "./useIframePool.js";

/** The address is part of the key, so an edited `url` gets a frame of its own. */
export function hostedSlotKey(sessionId: string | undefined, hosted: HostedPreview): string {
  // Encoded: `#` ends the slot key in an iframe's React key.
  return `${sessionId ?? "_"}:hosted:${encodeURIComponent(hosted.url)}`;
}

/** Browsers refuse an `http:` frame in an `https:` page, except from the user's own machine. */
export function isMixedContentBlocked(url: string, pageProtocol: string = window.location.protocol): boolean {
  if (pageProtocol !== "https:") return false;
  const { protocol, hostname } = new URL(url);
  return protocol === "http:" && !/^(localhost|.*\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(hostname);
}

// Kept after a frame is removed: a message it sent before can arrive later.
const hostedWindows = new WeakSet<Window>();

export function registerHostedFrame(frame: HTMLIFrameElement): void {
  if (frame.contentWindow) hostedWindows.add(frame.contentWindow);
}

/** True for a message from a hosted app's frame, or from a frame inside it. */
export function isFromHostedPreview(source: MessageEventSource | null): boolean {
  for (let win = source as Window | null; win; win = win.parent === win ? null : win.parent) {
    if (hostedWindows.has(win)) return true;
  }
  return false;
}

/** Creates the iframe slot of the active hosted preview, and again after it was dropped. */
export function useHostedPreviewSlot({
  slotKey,
  url,
  slots,
  setSlot,
  promoteSlot,
}: { slotKey: string | null; url: string | undefined }
  & Pick<IframePool, "slots" | "setSlot" | "promoteSlot">): void {
  const present = !!slotKey && slots.has(slotKey);
  // eslint-disable-next-line no-restricted-syntax -- external system sync: the slot must exist before the iframe it owns is rendered
  useEffect(() => {
    if (!slotKey || !url) return;
    if (!present) {
      setSlot(slotKey, { url, containerMode: false, hosted: true, allow: previewAllowAttribute(undefined) });
    }
    promoteSlot(slotKey);
  }, [slotKey, url, present, setSlot, promoteSlot]);
}
