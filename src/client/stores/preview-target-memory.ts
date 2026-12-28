import { writeRaw } from "../utils/local-storage.js";
import { loadRememberedMap, MAX_REMEMBERED, withRememberedEntry } from "./remembered-map.js";

export interface PersistedPreviewTarget {

  service?: string;

  port: number;
}

export const PREVIEW_TARGET_MEMORY_KEY = "shipit:preview-target";

export const MAX_REMEMBERED_TARGETS = MAX_REMEMBERED;

function isValidPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value < 65_536;
}

export function sanitizePreviewTargetEntry(raw: unknown): PersistedPreviewTarget | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as { service?: unknown; port?: unknown };
  if (!isValidPort(entry.port)) return null;
  if (entry.service !== undefined && (typeof entry.service !== "string" || !entry.service)) return null;
  return entry.service ? { service: entry.service, port: entry.port } : { port: entry.port };
}

export function loadPreviewTargetMemory(): Record<string, PersistedPreviewTarget> {
  return loadRememberedMap(PREVIEW_TARGET_MEMORY_KEY, sanitizePreviewTargetEntry);
}

export function savePreviewTargetMemory(map: Record<string, PersistedPreviewTarget>): void {
  writeRaw(PREVIEW_TARGET_MEMORY_KEY, JSON.stringify(map));
}

export const withPreviewTargetEntry = withRememberedEntry<PersistedPreviewTarget>;
