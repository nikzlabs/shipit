import { writeRaw } from "../utils/local-storage.js";
import { loadRememberedMap, withRememberedEntry } from "./remembered-map.js";

/** Session id → the name of the hosted preview the user chose there (docs/356-hosted-previews). */
export type HostedPreviewMemory = Record<string, string>;

const KEY = "shipit:hosted-preview";

export function loadHostedPreviewMemory(): HostedPreviewMemory {
  return loadRememberedMap(KEY, (raw) => (typeof raw === "string" && raw ? raw : null));
}

export function saveHostedPreviewMemory(memory: HostedPreviewMemory): void {
  writeRaw(KEY, JSON.stringify(memory));
}

export const withHostedPreviewEntry = withRememberedEntry<string>;
