/** Reads and writes a setting from its declaration (docs/308-data-driven-settings). */

import { useSettingsStore } from "../../stores/settings-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import {
  GENERATED_SETTINGS,
  SETTINGS_PATH,
  sameSettingValue,
  settingRequest,
} from "../../stores/setting-values.js";
import { settingOf } from "./setting-copy.js";
import {
  isPayloadDeclaration,
  type AnySettingDeclaration,
  type OwnRouteStore,
  type SettingKey,
  type SettingTab,
} from "../../../server/shared/settings-catalogue/index.js";

type Settings = ReturnType<typeof useSettingsStore.getState>;

/**
 * A setting's current value: the record, and nothing else.
 *
 * The fall-back to the named store field is gone with the last unconverted tab
 * (slice 8). Every key that reaches here is one the record holds — it is seeded
 * with exactly those and `setSettingValue` refuses any other — so what a
 * fall-back would serve now is a declared default for a component named by a
 * declaration the record deliberately does NOT hold (`voice.providerKey`, the
 * five repository settings). `undefined` is the louder failure for that call.
 */
function currentValue(state: Settings, key: SettingKey): unknown {
  return state.settingValues[key];
}

/**
 * What is in flight for one setting, and what the server last accepted.
 *
 * A toggle is one click, so two of them overlap the moment the user changes
 * their mind — and reverting a failed save to the opposite of *its own*
 * requested value is wrong as soon as it is not the only save. Off-then-on with
 * both requests failing leaves the server on and the browser off, because the
 * second rollback reverses a value the first one had already put back. So the
 * rollback target is the last value the SERVER accepted, and only the newest
 * request may correct the display.
 *
 * That is not a complete answer, and does not have to be: an older request
 * succeeding *after* a newer one failed leaves the display behind the server,
 * and the write's own `settings_changed` broadcast is what corrects it
 * (`useServerEvents.ts` → `refreshGlobalSettings`).
 */
interface SaveState {
  /** Requests still in flight for this setting. */
  pending: number;
  /** Monotonic per setting; only the highest may correct the display. */
  seq: number;
  /** The last value the server acknowledged — the honest rollback target. */
  confirmed: unknown;
}

const SAVES = new Map<string, SaveState>();

/**
 * Put a value where its declaration says it lives, and answer whether it landed.
 *
 * A browser value is already there once the record has it, so there is nothing
 * to await and no refusal to roll back from. A stored value is written
 * optimistically and then durably, and the server's own value goes back when the
 * save does not land, so a control never shows a state the server refused.
 *
 * It answers `true` once the value is stored and `false` when the server refused
 * it — for a control that reports its own save, since the rollback is invisible
 * to one holding its own draft. A store nothing writes still THROWS: that is a
 * declaration nobody could have saved, not a refusal the user can retry.
 */
export async function saveSetting(key: SettingKey, value: unknown): Promise<boolean> {
  const declaration = settingOf(key);
  const apply = (next: unknown) => { useSettingsStore.getState().setSettingValue(key, next); };

  if (declaration.store.kind === "browser") {
    apply(value);
    return true;
  }
  const request = settingRequest(declaration, value);
  if (!request) {
    throw new Error(`Cannot save "${key}": nothing writes a ${declaration.store.kind} store yet`);
  }

  const existing = SAVES.get(key);
  // With nothing in flight the displayed value IS the server's, so re-seed from
  // it: a `settings_changed` refetch since the last save would otherwise leave
  // `confirmed` describing a value nobody holds any more.
  const state: SaveState = existing && existing.pending > 0
    ? existing
    : {
        pending: 0,
        seq: existing?.seq ?? 0,
        confirmed: currentValue(useSettingsStore.getState(), key),
      };
  SAVES.set(key, state);

  const mine = ++state.seq;
  state.pending += 1;
  apply(value);
  try {
    const res = await fetch(request.path, {
      method: request.method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request.body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.confirmed = value;
    return true;
  } catch (err) {
    if (state.seq === mine) apply(state.confirmed);
    // The declaration's own label, so the toast names the control the user just
    // used rather than a second phrasing of it written beside the fetch.
    useUiStore.getState().setToast({ message: `Failed to update ${declaration.label}`, variant: "error" });
    console.error(`[settings] saving ${key} failed:`, err);
    return false;
  } finally {
    state.pending -= 1;
  }
}

/**
 * A declared setting's current value and the only write it needs.
 *
 * `set` hands back {@link saveSetting}'s outcome rather than swallowing it, so
 * there is one place to read whether a write landed rather than two.
 */
export function useSetting(key: SettingKey): {
  value: unknown;
  set: (next: unknown) => Promise<boolean>;
} {
  const value = useSettingsStore((state) => currentValue(state, key));
  return { value, set: (next) => saveSetting(key, next) };
}

export interface SettingDraftView {
  /** What the control shows: the draft while there is one, otherwise the stored value. */
  value: unknown;
  /** The stored value moved since this edit began (inventory.md P14). */
  changedElsewhere: boolean;
  set: (next: unknown) => void;
}

/**
 * A draft lives until its write lands or the dialog closes. Never drop it for equalling the
 * stored value: the next edit after an outside change would be lost. An untouched row has no
 * draft and follows the stored value.
 */
export function useSettingDraft(key: SettingKey): SettingDraftView {
  const stored = useSettingsStore((state) => currentValue(state, key));
  const draft = useSettingsStore((state) => state.settingDrafts[key]);
  return {
    value: draft ? draft.value : stored,
    changedElsewhere: draft !== undefined && !sameSettingValue(stored, draft.seed),
    set: (next) => { useSettingsStore.getState().setSettingDraft(key, next, stored); },
  };
}

export interface PendingEdit {
  declaration: AnySettingDeclaration;
  key: SettingKey;
  value: unknown;
}

/**
 * Every uncommitted edit on one tab that the tab's Save owns, in declaration
 * order.
 *
 * A row naming a COMPONENT is not one: that component saves its own drafts, at
 * its own address, so collecting them here would hand `commitSettings` two
 * destinations and it refuses those by name.
 */
export function useTabDrafts(tab: SettingTab): readonly PendingEdit[] {
  const drafts = useSettingsStore((state) => state.settingDrafts);
  return GENERATED_SETTINGS.flatMap((declaration) => {
    const draft = drafts[declaration.key];
    if (declaration.tab !== tab || declaration.component !== undefined || !draft) return [];
    return [{ declaration, key: declaration.key as SettingKey, value: draft.value }];
  });
}

/** Where a value is stored, as the one string that says two settings share a write. */
function destinationOf(declaration: AnySettingDeclaration): { method: string; path: string } {
  if (isPayloadDeclaration(declaration)) return { method: "PUT", path: SETTINGS_PATH };
  if (declaration.store.kind === "own-route") {
    return { method: declaration.store.method, path: declaration.store.path };
  }
  throw new Error(
    `Cannot commit "${declaration.key}": ${declaration.store.kind} has no shared write`,
  );
}

/** The field this setting occupies in the request body, and answers under. */
function fieldOf(declaration: AnySettingDeclaration): string {
  return declaration.wire ?? (declaration.store as OwnRouteStore).bodyField;
}

/** The newest commit of each setting; only its response may move that setting's record. */
const COMMITS = new Map<SettingKey, number>();
let commitSeq = 0;

/**
 * Store several settings in one write; resolves to whether it landed. Every entry must share
 * one destination.
 * No optimistic write: the record takes the value the server echoed, because the writers
 * trim. A field the answer omits is left alone, since nothing echoes the webhook token. A
 * failure keeps every draft.
 * `COMMITS` is module-level because a remounted Save button is enabled again and can start a
 * second commit while the first is in flight.
 */
export async function commitSettings(
  entries: readonly (readonly [SettingKey, unknown])[],
): Promise<boolean> {
  if (entries.length === 0) return true;
  const pending = entries.map(([key, value]) => {
    const declaration = settingOf(key);
    return { key, value, declaration, field: fieldOf(declaration) };
  });
  const first = pending[0];
  if (!first) return true;
  const { method, path } = destinationOf(first.declaration);
  const elsewhere = pending.find((p) => destinationOf(p.declaration).path !== path);
  if (elsewhere) {
    throw new Error(
      `Cannot commit "${elsewhere.key}" with "${first.key}": different destinations`,
    );
  }

  const mine = ++commitSeq;
  for (const { key } of pending) COMMITS.set(key, mine);
  try {
    const res = await fetch(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.fromEntries(pending.map((p) => [p.field, p.value]))),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const stored = await res.json() as Record<string, unknown>;
    // An older write's answer describes a state nobody is in any more: the newer
    // one is what the server holds, and the drafts belong to whatever is newest.
    const newest = pending.filter(({ key }) => COMMITS.get(key) === mine);
    const { setSettingValue, settleSettingDrafts } = useSettingsStore.getState();
    for (const { key, field } of newest) {
      if (stored[field] !== undefined) setSettingValue(key, stored[field]);
    }
    settleSettingDrafts(newest.map(({ key, value }) => ({ key, value })));
    return true;
  } catch (err) {
    useUiStore.getState().setToast({
      message: `Failed to save ${pending.map((p) => p.declaration.label).join(" and ")}`,
      variant: "error",
    });
    console.error(`[settings] committing ${entries.map(([key]) => key).join(", ")} failed:`, err);
    return false;
  }
}

/** Test seam: the in-flight bookkeeping is process-wide and outlives a render. */
export function resetDeclaredSaves(): void {
  SAVES.clear();
  COMMITS.clear();
}
