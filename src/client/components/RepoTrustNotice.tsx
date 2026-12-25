/**
 * Trust consent beside the composer (docs/178-repo-trust-gate), because local mode has no
 * Preview tab. With an unknown remote it still explains the block, without a button.
 * Render it as a sibling of `MessageInput`, not in the bottom stack: the empty-state rocket
 * is anchored to that stack and would fly over it.
 */

import { ShieldWarningIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { useRepoTrust } from "../hooks/useRepoTrust.js";
import { Button } from "./ui/button.js";

export function RepoTrustNotice({ repoUrl }: { repoUrl: string | undefined }) {
  const { untrusted, trusting, trust } = useRepoTrust(repoUrl);

  return (
    <div
      className="mx-4 mb-2 rounded-xl border border-(--color-border-primary) bg-(--color-bg-secondary)/20 px-4 py-2 flex flex-wrap items-center justify-center gap-x-3 gap-y-2"
      role="status"
      data-testid="repo-trust-notice"
    >
      <span className="flex items-start gap-1.5 text-xs text-center text-(--color-warning)">
        <ShieldWarningIcon size={ICON_SIZE.XS} weight="fill" className="mt-0.5 shrink-0" />
        <span>This repository isn&rsquo;t trusted yet, so messages to the agent are blocked.</span>
      </span>
      {untrusted && (
        <Button
          size="sm"
          onClick={() => void trust()}
          disabled={trusting}
          data-testid="repo-trust-notice-accept"
        >
          {trusting ? "Trusting…" : "Trust this repository"}
        </Button>
      )}
    </div>
  );
}
