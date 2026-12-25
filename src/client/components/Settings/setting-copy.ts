/**
 * A declaration's own words, for the control that shows them
 * (docs/299-agent-settings-access req 7).
 *
 * The words the dialog renders and the words the agent reads are the same
 * strings, because there is only one of them. A control reaches them through a
 * `SettingKey`, so one nobody declared has nothing it can name.
 */

import {
  findSetting,
  type AnySettingDeclaration,
  type SettingKey,
} from "../../../server/shared/settings-catalogue/index.js";

/** The declaration behind a key. Present by construction — `SettingKey` is its key set. */
export function settingOf(key: SettingKey): AnySettingDeclaration {
  const declaration = findSetting(key);
  if (!declaration) throw new Error(`No setting is declared for "${key}"`);
  return declaration;
}

export function settingCopy(key: SettingKey): { label: string; description: string } {
  const { label, description } = settingOf(key);
  return { label, description };
}

export interface DeclaredOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export function settingOptions(key: SettingKey): DeclaredOption[] {
  const { shape } = settingOf(key).type;
  return Array.isArray(shape.options) ? (shape.options as DeclaredOption[]) : [];
}
