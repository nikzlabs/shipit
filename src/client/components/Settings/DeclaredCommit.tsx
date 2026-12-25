/**
 * One Save commits a tab's shared drafts together; a component that owns its own write is
 * left out (docs/308-data-driven-settings, plan.md slice 3).
 */

import { useState } from "react";
import { Button } from "../ui/button.js";
import { useEventListener } from "../../hooks/useEventListener.js";
import type { SettingTab } from "../../../server/shared/settings-catalogue/index.js";
import { commitSettings, useTabDrafts } from "./declared-setting.js";

export function DeclaredCommit({ tab }: { tab: SettingTab }) {
  const pending = useTabDrafts(tab);
  const [saved, setSaved] = useState(false);
  const [writing, setWriting] = useState(false);
  const refused = pending.some(
    ({ declaration, value }) => !declaration.type.validate(value, declaration.label).ok,
  );
  const disabled = writing || pending.length === 0 || refused;

  const commit = async () => {
    if (disabled) return;
    setWriting(true);
    try {
      if (await commitSettings(pending.map(({ key, value }) => [key, value]))) setSaved(true);
    } finally {
      setWriting(false);
    }
  };

  useEventListener(document, "keydown", (event) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    void commit();
  });

  return (
    <Button
      variant="primary"
      size="md"
      onClick={() => { void commit(); }}
      disabled={disabled}
      className="rounded-md"
    >
      {saved && pending.length === 0 ? "Saved" : "Save"}
    </Button>
  );
}
