/**
 * Trust consent as the Preview tab's empty state (docs/178-repo-trust-gate). Not the only
 * consent surface: local mode renders no Preview tab, so `RepoTrustNotice` must also offer
 * the grant.
 */

import { ShieldWarningIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { useRepoTrust } from "../hooks/useRepoTrust.js";
import { Button } from "./ui/button.js";

export function RepoTrustBanner({ repoUrl }: { repoUrl: string | undefined }) {
  const { untrusted, trusting, trust } = useRepoTrust(repoUrl);

  if (!untrusted) return null;

  return (
    <div
      role="alert"
      aria-live="polite"
      className="absolute inset-0 z-10 flex items-center justify-center p-6 bg-(--color-bg-secondary)"
      data-testid="repo-trust-banner"
    >
      <div className="max-w-md w-full flex flex-col items-center text-center gap-3">
        <div className="flex items-center justify-center w-12 h-12 rounded-full bg-(--color-warning-subtle) text-(--color-warning)">
          <ShieldWarningIcon size={ICON_SIZE.LG} weight="fill" className="shrink-0" />
        </div>
        <h2 className="text-base font-semibold text-(--color-text-primary)">
          This repository is not trusted yet
        </h2>
        <p className="text-sm text-(--color-text-secondary)">
          Agent messages, the preview, setup commands, and services stay blocked
          until you trust it. You can still browse files and diffs while the
          repository is restricted.
        </p>
        <Button
          size="md"
          onClick={() => void trust()}
          disabled={trusting}
          data-testid="repo-trust-accept"
          className="mt-1"
        >
          {trusting ? "Trusting…" : "Trust this repository"}
        </Button>
        <p className="text-xs text-(--color-text-tertiary)">
          Trusting is remembered for this repository — you won't be asked again.
        </p>
      </div>
    </div>
  );
}
