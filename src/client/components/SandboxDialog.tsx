import { useState } from "react";
import { CubeIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { SandboxCapabilityToggles } from "./SandboxCapabilityToggles.js";
import { DEFAULT_SANDBOX_CAPABILITIES, type SessionCapabilities } from "../../server/shared/types.js";

/**
 * Grants are chosen here because they must be set before the first container boots; Session
 * settings edits them later (docs/211, docs/279).
 */
export function SandboxDialog({
  open,
  onOpenChange,
  onCreate,
  creating,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (capabilities: SessionCapabilities) => void;
  creating: boolean;
}) {
  const [caps, setCaps] = useState<SessionCapabilities>(DEFAULT_SANDBOX_CAPABILITIES);

  // The dialog stays mounted while closed, so grants from an earlier opening must not carry over.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setCaps(DEFAULT_SANDBOX_CAPABILITIES);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[460px] max-w-[92vw] p-0">
        <div className="flex items-center gap-2.5 px-5 pt-4.5 pb-1.5">
          <span className="w-8.5 h-8.5 rounded-lg bg-(--color-sandbox-subtle) text-(--color-sandbox) flex items-center justify-center shrink-0">
            <CubeIcon size={ICON_SIZE.MD} weight="fill" />
          </span>
          <div>
            <DialogTitle className="text-base">New Sandbox session</DialogTitle>
            <DialogDescription className="text-xs">
              Starts with an empty workspace. Choose what the agent may use — you can change this later.
            </DialogDescription>
          </div>
        </div>

        <div className="px-5 pt-1.5">
          <SandboxCapabilityToggles capabilities={caps} onChange={setCaps} disabled={creating} />
        </div>

        <div className="flex items-center justify-between gap-2.5 px-5 pt-3.5 pb-4.5">
          <p className="text-[11px] text-(--color-text-tertiary) max-w-[230px]">
            No live preview or PR card — manage branches &amp; PRs with{" "}
            <code className="text-[10px]">gh</code>.
          </p>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={creating}>
              Cancel
            </Button>
            <Button
              onClick={() => onCreate(caps)}
              disabled={creating}
              className="bg-(--color-sandbox) text-(--color-text-inverse) hover:brightness-110 border-(--color-sandbox)"
            >
              {creating ? "Creating…" : "Create sandbox"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
