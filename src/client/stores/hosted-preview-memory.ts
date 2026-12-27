import { getLocalStorageObject } from "../utils/local-storage.js";

/** Session id → the name of the hosted preview the user chose there (docs/356-hosted-previews). */
export type HostedPreviewMemory = Record<string, string>;

const KEY = "shipit:hosted-preview";
const MAX_REMEMBERED = 100;

export function loadHostedPreviewMemory(): HostedPreviewMemory {
  return getLocalStorageObject<HostedPreviewMemory>(KEY, {}, (parsed) => {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""),
    );
  });
}

export function saveHostedPreviewMemory(memory: HostedPreviewMemory): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(memory));
  } catch {
    /* localStorage unavailable — memory degrades to per-tab */
  }
}

export function withHostedPreviewEntry(
  memory: HostedPreviewMemory,
  sessionId: string,
  name: string | null,
): HostedPreviewMemory {
  const { [sessionId]: _dropped, ...rest } = memory;
  if (name === null) return rest;
  return Object.fromEntries([...Object.entries(rest).slice(1 - MAX_REMEMBERED), [sessionId, name]]);
}
