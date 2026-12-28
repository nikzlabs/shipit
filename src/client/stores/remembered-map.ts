import { getLocalStorageObject } from "../utils/local-storage.js";

/** Browser-storage maps by session. The cap stops them growing with every session opened. */
export const MAX_REMEMBERED = 100;

/** `sanitize` narrows one untrusted entry; `null` drops it. */
export function loadRememberedMap<T>(storageKey: string, sanitize: (raw: unknown) => T | null): Record<string, T> {
  return getLocalStorageObject<Record<string, T>>(storageKey, {}, (parsed) => {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, T> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>).slice(-MAX_REMEMBERED)) {
      const entry = sanitize(value);
      if (entry !== null) out[key] = entry;
    }
    return out;
  });
}

/** Inserts `entry` last, so the cap drops the oldest; `null` forgets the key. */
export function withRememberedEntry<T>(map: Record<string, T>, key: string, entry: T | null): Record<string, T> {
  const { [key]: _dropped, ...rest } = map;
  if (entry === null) return rest;
  return { ...Object.fromEntries(Object.entries(rest).slice(1 - MAX_REMEMBERED)), [key]: entry };
}
