import { useUiStore } from "../../stores/ui-store.js";
import { settingCopy } from "../Settings/setting-copy.js";
import { sendsKeyUnencrypted, type FormState } from "./utils/payload.js";

/** docs/358-private-mcp-servers — chosen when the server is added, so an edit only shows it. */
export function ViaShipItField({
  form,
  onUpdate,
}: {
  form: FormState;
  onUpdate: (patch: Partial<FormState>) => void;
}) {
  const { label, description } = settingCopy("mcp.servers[].viaShipIt");
  const isNew = form.editingId === "";
  // Local mode has no session worker to pass a call on.
  const available = useUiStore((s) => s.runtimeMode) !== "local";
  if (!form.viaShipIt && !(isNew && available)) return null;
  return (
    <div className="flex flex-col gap-2">
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-0.5 accent-(--color-accent)"
          checked={form.viaShipIt}
          disabled={!isNew}
          onChange={(e) => onUpdate({ viaShipIt: e.target.checked })}
        />
        <span className="flex flex-col gap-1">
          <span className="text-sm text-(--color-text-primary)">{label}</span>
          <span className="text-[11px] text-(--color-text-tertiary)">{description}</span>
        </span>
      </label>
      {form.viaShipIt && (
        <ul className="list-disc pl-8 text-xs text-(--color-text-secondary) flex flex-col gap-1">
          {isNew && <li>After you save, ShipIt shows a key once. Enter it on the server.</li>}
          <li>
            The server must refuse a call without the key. Otherwise anything on your network can claim to be ShipIt.
          </li>
          <li>Do not enter ShipIt&apos;s own address.</li>
          {sendsKeyUnencrypted(form.url) && (
            <li className="text-(--color-warning)">
              This address uses plain http, so the key is sent unencrypted. Use https or a Tailscale address.
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
