/**
 * Shown while a likely credential blocks commits or pushes
 * (docs/213-secret-scan-autocommit). No dismiss control: it is a live block, and only a clean
 * scan clears it.
 */

import { useSessionStore } from "../stores/session-store.js";
import { WarningIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";

export function SecretBlockBanner() {
  const block = useSessionStore((s) => s.secretBlock);
  if (!block || block.findings.length === 0) return null;

  const { findings } = block;
  const noun = findings.length === 1 ? "a likely secret" : `${findings.length} likely secrets`;

  return (
    <div className="mx-4 last:mb-2">
      <div
        role="status"
        className="flex items-start gap-2 px-3 py-2 rounded-lg border border-(--color-warning) bg-(--color-bg-secondary) text-xs"
      >
        <WarningIcon size={ICON_SIZE.SM} className="text-(--color-warning) shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0">
          <div className="text-(--color-text-secondary)">
            {block.committed
              ? <>Pushes are blocked — {noun} in a commit</>
              : <>Commits are blocked — {noun} in your changes</>}
          </div>
          <div className="mt-1 text-(--color-text-tertiary) font-mono text-[10px] leading-tight">
            {findings.map((f) => (
              <div key={`${f.file}:${f.line ?? ""}:${f.description}:${f.redacted}`} className="break-all">
                • {f.line ? `${f.file}:${f.line}` : f.file} — {f.description} ({f.redacted})
              </div>
            ))}
          </div>
          {block.committed ? (
            <div className="mt-1 text-(--color-text-tertiary) break-words">
              Work is still committed, but nothing is pushed — including later, unrelated work.
              A new commit that removes the credential is not enough: ask the agent to rewrite the
              commit that adds it. If it&rsquo;s a false positive, ask for a{" "}
              <code className="font-mono">gitleaks:allow</code> comment on that line in that commit.
            </div>
          ) : (
            <div className="mt-1 text-(--color-text-tertiary) break-words">
              Nothing has been committed or pushed since — including later, unrelated work.
              Remove the credential (use an environment variable or a ShipIt secret) and the
              next turn commits everything at once. If it&rsquo;s a false positive, add a{" "}
              <code className="font-mono">gitleaks:allow</code> comment to that line.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
