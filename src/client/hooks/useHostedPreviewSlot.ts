// eslint-disable-next-line no-restricted-imports -- useEffect: mirror the active hosted preview into the iframe pool, an external DOM-backed store
import { useEffect } from "react";
import { previewAllowAttribute } from "../utils/preview-permissions.js";
import type { HostedPreview } from "../../server/shared/shipit-config.js";
import type { IframePool } from "./useIframePool.js";

/** The address is part of the key, so an edited `url` gets a frame of its own. */
export function hostedSlotKey(sessionId: string | undefined, hosted: HostedPreview): string {
  return `${sessionId ?? "_"}:hosted:${hosted.url}`;
}

/** Browsers refuse an `http:` frame in an `https:` page, except from the user's own machine. */
export function isMixedContentBlocked(url: string, pageProtocol: string = window.location.protocol): boolean {
  if (pageProtocol !== "https:") return false;
  const { protocol, hostname } = new URL(url);
  return protocol === "http:" && !/^(localhost|.*\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(hostname);
}

/** Creates the iframe slot of the active hosted preview, and again after it was dropped. */
export function useHostedPreviewSlot({
  slotKey,
  url,
  slots,
  createdSlotsRef,
  setSlot,
  promoteSlot,
}: { slotKey: string | null; url: string | undefined }
  & Pick<IframePool, "slots" | "createdSlotsRef" | "setSlot" | "promoteSlot">): void {
  const present = !!slotKey && slots.has(slotKey);
  // eslint-disable-next-line no-restricted-syntax -- external system sync: the slot must exist before the iframe it owns is rendered
  useEffect(() => {
    if (!slotKey || !url) return;
    if (!present) {
      createdSlotsRef.current.add(slotKey);
      setSlot(slotKey, { url, containerMode: false, hosted: true, allow: previewAllowAttribute(undefined) });
    }
    promoteSlot(slotKey);
  }, [slotKey, url, present, createdSlotsRef, setSlot, promoteSlot]);
}
