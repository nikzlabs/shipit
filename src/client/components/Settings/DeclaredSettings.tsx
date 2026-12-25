/**
 * The generated half of a settings tab: rows, order and headings come from the catalogue
 * (docs/308-data-driven-settings).
 */

import { Fragment, type ReactNode } from "react";
import {
  placedOnTab,
  type AnySettingDeclaration,
  type SettingKey,
  type SettingTab,
} from "../../../server/shared/settings-catalogue/index.js";
import { GENERATED_SETTINGS } from "../../stores/setting-values.js";
import { controlOf } from "./declared-controls.js";
import { DeclaredCommit } from "./DeclaredCommit.js";
import { SETTING_COMPONENTS } from "./components/registry.js";

/**
 * A component is rendered once, at the first declaration naming it: two renders would be two
 * Saves over one credential.
 */
export function controlFor(declaration: AnySettingDeclaration): ReactNode {
  const key = declaration.key as SettingKey;
  const name = declaration.component;
  if (name === undefined) return controlOf(declaration)?.render(key);
  const Component = SETTING_COMPONENTS[name];
  return Component ? <Component settingKey={key} /> : null;
}

interface Group {
  section: string;
  rows: AnySettingDeclaration[];
}

/**
 * Whether this tab has a row the tab's Save owns. A row naming a component is
 * excluded whatever its kind, which is the exclusion `useTabDrafts` makes too.
 */
function needsCommit(tab: SettingTab): boolean {
  return GENERATED_SETTINGS.some(
    (declaration) =>
      declaration.tab === tab
      && declaration.component === undefined
      && controlOf(declaration)?.commitsOnButton === true,
  );
}

/**
 * Rows grouped by `section`, each group placed where its first declaration is —
 * with a shared component appearing only at the first declaration that names it.
 *
 * "First" is `placedOnTab`'s order, not the registry's: a row may state an
 * `order`, and a section moves with the first of its rows.
 */
function groupsOf(tab: SettingTab): Group[] {
  const groups: Group[] = [];
  const rendered = new Set<string>();
  for (const declaration of placedOnTab(tab, GENERATED_SETTINGS)) {
    if (declaration.component !== undefined) {
      if (rendered.has(declaration.component)) continue;
      rendered.add(declaration.component);
    }
    const section = declaration.section ?? "";
    const group = groups.find((g) => g.section === section);
    if (group) group.rows.push(declaration);
    else groups.push({ section, rows: [declaration] });
  }
  return groups;
}

export function DeclaredSettings({
  tab,
  notes,
  rowNotes,
}: {
  tab: SettingTab;
  /** Prose a section carries, keyed by section name. */
  notes?: Readonly<Record<string, ReactNode>>;
  /** Status for one row, keyed by setting key and rendered beneath its control. */
  rowNotes?: Readonly<Record<string, ReactNode>>;
}) {
  const groups = groupsOf(tab);
  return (
    <>
      {groups.map((group, index) => (
        <Fragment key={group.section || index}>
          {index > 0 && <div className="border-t border-(--color-border-secondary)" />}
          <section className="space-y-3" aria-label={group.section || undefined}>
            {group.section && (
              <h3 className="text-sm font-medium text-(--color-text-primary)">{group.section}</h3>
            )}
            {notes?.[group.section]}
            <div className="space-y-2">
              {group.rows.map((declaration) => (
                <Fragment key={declaration.key}>
                  {controlFor(declaration)}
                  {rowNotes?.[declaration.key]}
                </Fragment>
              ))}
            </div>
          </section>
        </Fragment>
      ))}
      {needsCommit(tab) && (
        /*
          The offsets are NEGATIVE so the bar bleeds through the tab's padding
          and reads as the pinned footer it replaces: a sticky `bottom-0` stops
          at the content box, leaving that padding of content showing under it.
        */
        <div className="sticky -bottom-4 -mx-5 -mb-4 flex items-center justify-end border-t border-(--color-border-secondary) bg-(--color-bg-elevated) px-5 py-3">
          <DeclaredCommit tab={tab} />
        </div>
      )}
    </>
  );
}
