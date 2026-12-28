import type { ReactNode } from "react";
import { Button } from "../ui/button.js";
import type { SettingKey } from "../../../server/shared/settings-catalogue/index.js";
import { settingCopy } from "../Settings/setting-copy.js";
import { inputClass } from "./shared.js";
import { McpTypeSelector } from "./McpTypeSelector.js";
import { KvEditor } from "./KvEditor.js";
import { ViaShipItField } from "./ViaShipItField.js";
import type { FormState } from "./utils/payload.js";

/**
 * Give each field its own setting key: the label and description come from that declaration,
 * so the user and the agent read the same text (docs/299-agent-settings-access req 7).
 */
function McpField({
  settingKey,
  children,
}: {
  settingKey: SettingKey;
  children: ReactNode;
}) {
  const { label, description } = settingCopy(settingKey);
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs text-(--color-text-secondary)">
        {label}
      </span>
      <span className="text-[11px] text-(--color-text-tertiary)">
        {description}
      </span>
      {children}
    </label>
  );
}
export function McpServerForm({
  form,
  formError,
  saving,
  onUpdate,
  onSave,
  onCancel,
}: {
  form: FormState;
  formError: string | null;
  saving: boolean;
  onUpdate: (patch: Partial<FormState>) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      className="rounded-lg border border-(--color-border-secondary) bg-(--color-bg-secondary) p-3 flex flex-col gap-3"
      data-testid="mcp-server-form"
    >
      <h4 className="text-sm font-medium text-(--color-text-primary)">
        {form.editingId ? `Edit "${form.editingId}"` : "Add MCP Server"}
      </h4>

      <McpField settingKey="mcp.servers[].name">
        <input
          className={inputClass}
          value={form.name}
          placeholder="sentry"
          onChange={(e) => onUpdate({ name: e.target.value })}
        />
      </McpField>

      <McpTypeSelector value={form.type} onChange={(type) => onUpdate({ type })} />

      {form.type === "stdio" ? (
        <>
          <McpField settingKey="mcp.servers[].command">
            <input
              className={inputClass}
              value={form.command}
              placeholder="npx"
              onChange={(e) => onUpdate({ command: e.target.value })}
            />
          </McpField>
          <McpField settingKey="mcp.servers[].args">
            <input
              className={inputClass}
              value={form.args}
              placeholder="-y @sentry/mcp-server"
              onChange={(e) => onUpdate({ args: e.target.value })}
            />
          </McpField>
          <McpField settingKey="mcp.servers[].npmPackage">
            <input
              className={inputClass}
              value={form.npmPackage}
              placeholder="@sentry/mcp-server"
              onChange={(e) => onUpdate({ npmPackage: e.target.value })}
            />
          </McpField>
        </>
      ) : (
        <>
          <McpField settingKey="mcp.servers[].url">
            <input
              className={inputClass}
              value={form.url}
              placeholder={form.viaShipIt ? "http://100.101.102.103:8080/mcp" : "https://mcp.sentry.dev/mcp"}
              onChange={(e) => onUpdate({ url: e.target.value })}
            />
          </McpField>
          <ViaShipItField form={form} onUpdate={onUpdate} />
        </>
      )}

      {!(form.type === "http" && form.viaShipIt) && (
        <KvEditor
          type={form.type}
          editingId={form.editingId}
          kv={form.kv}
          onChange={(kv) => onUpdate({ kv })}
        />
      )}

      {formError && <p className="text-xs text-(--color-error)">{formError}</p>}

      <div className="flex gap-2">
        {/* Save writes the whole entry, which is the collection's add/update
            operation — plan.md → The unit of a change is the declared operation. */}
        <Button
          size="md"
          variant="primary"
          onClick={onSave}
          disabled={saving}
          aria-label={saving ? "Saving MCP server" : "Save MCP server"}
        >
          {saving ? "Saving…" : "Save"}
        </Button>
        <Button size="md" variant="ghost" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
