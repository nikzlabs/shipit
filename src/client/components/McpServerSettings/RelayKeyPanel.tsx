import { Button } from "../ui/button.js";
import { CopyButton } from "../ui/copy-button.js";
import { inputClass } from "./shared.js";

/** The only place the key is ever shown (docs/358-private-mcp-servers). */
export function RelayKeyPanel({
  name,
  relayKey,
  onDone,
}: {
  name: string;
  relayKey: string;
  onDone: () => void;
}) {
  return (
    <div
      role="status"
      className="rounded-md border border-(--color-border-secondary) bg-(--color-bg-tertiary) p-3 flex flex-col gap-2"
      data-testid={`mcp-relay-key-${name}`}
    >
      <p className="text-sm text-(--color-text-primary)">
        Enter this key on the server. ShipIt sends it with every call and does not show it again.
      </p>
      <div className="flex gap-2 items-center">
        <input
          className={`${inputClass} font-mono`}
          readOnly
          value={relayKey}
          aria-label={`Key for ${name}`}
          onFocus={(e) => e.target.select()}
        />
        <CopyButton text={relayKey} size="md" variant="secondary" />
        <Button size="md" variant="ghost" onClick={onDone} aria-label={`Hide the key for ${name}`}>
          Done
        </Button>
      </div>
      <p className="text-xs text-(--color-text-secondary)">
        It arrives as <span className="font-mono">Authorization: Bearer …</span>. When the server has it, press Test.
      </p>
    </div>
  );
}
