/**
 * Where a generated row's value comes from on a page load
 * (docs/308-data-driven-settings req 1, plan.md → One reader).
 *
 * Two reads, both keyed off the declarations rather than off a list of settings
 * anyone maintains: the settings payload carries a row's value under its `wire`,
 * and a row the payload does not carry is read from its own route, at the path
 * and under the field its store names (inventory.md P2).
 */

import { OWN_ROUTE_SETTINGS, GENERATED_SETTINGS, ownRouteOf } from "./setting-values.js";
import { useSettingsStore } from "./settings-store.js";
import type {
  AnySettingDeclaration,
  SettingKey,
} from "../../server/shared/settings-catalogue/index.js";

/**
 * An omitted field is left alone, except for an `omitWhenNull` row, where it means null. So
 * pass a whole payload only.
 */
export function hydrateSettingValues(payload: Readonly<Record<string, unknown>>): void {
  const { setSettingValue } = useSettingsStore.getState();
  for (const declaration of GENERATED_SETTINGS) {
    const wire = declaration.wire;
    if (!wire) continue;
    const value = payload[wire];
    if (value === undefined && !declaration.omitWhenNull) continue;
    setSettingValue(declaration.key as SettingKey, value ?? null);
  }
}

/** Monotonic per own-route address; only the newest read may move the record. */
const READS = new Map<string, number>();

/**
 * Reads the rows that the settings payload does not carry. A failed read keeps the last value.
 * An answer is dropped when a newer read of that address started, or when the record moved
 * meanwhile: the read sequence cannot see a save.
 */
export async function refreshOwnRouteSettings(): Promise<void> {
  const byPath = new Map<string, AnySettingDeclaration[]>();
  for (const declaration of OWN_ROUTE_SETTINGS) {
    const route = ownRouteOf(declaration);
    if (!route) continue;
    byPath.set(route.path, [...byPath.get(route.path) ?? [], declaration]);
  }

  await Promise.all([...byPath].map(async ([path, declarations]) => {
    // Settings that share an address share the read, because the answer is one
    // object carrying a field each — the voice webhook's url and token are one
    // credential, and asking twice would be two requests for one answer.
    const before = declarations.map(
      (d) => useSettingsStore.getState().settingValues[d.key as SettingKey],
    );
    const mine = (READS.get(path) ?? 0) + 1;
    READS.set(path, mine);
    try {
      const res = await fetch(path);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json() as Record<string, unknown>;
      if (READS.get(path) !== mine) return;
      for (const [index, declaration] of declarations.entries()) {
        const key = declaration.key as SettingKey;
        const value = body[ownRouteOf(declaration)?.bodyField ?? ""];
        if (value === undefined) continue;
        if (useSettingsStore.getState().settingValues[key] !== before[index]) continue;
        useSettingsStore.getState().setSettingValue(key, value);
      }
    } catch (err) {
      console.error(
        `[settings] reading ${declarations.map((d) => d.key).join(", ")} from ${path} failed:`,
        err,
      );
    }
  }));
}
