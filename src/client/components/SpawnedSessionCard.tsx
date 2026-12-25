/**
 * In-chat card for a child session (docs/117). Title and branch are fixed at spawn; status is
 * read live from the session store.
 */

import { ArrowSquareOutIcon, GitBranchIcon, GitCommitIcon, PlusCircleIcon, WrenchIcon } from "@phosphor-icons/react";
import { Spinner } from "./Spinner.js";
import { ICON_SIZE } from "../design-tokens.js";
import { Button } from "./ui/button.js";
import { useSessionStore } from "../stores/session-store.js";

export interface SpawnedSessionShipitFix {

  sourceRef: string;

  sourceExact: boolean;

  refSource?: "build-id" | "checkout-head";

  targetRepo?: string;

  diagnosis?: string;
}

export interface SpawnedSessionCardProps {

  childSessionId: string;

  title: string;

  branch?: string;

  shipitFix?: SpawnedSessionShipitFix;

  onOpen?: (childSessionId: string) => void;
}

export function SpawnedSessionCard({
  childSessionId,
  title,
  branch,
  shipitFix,
  onOpen,
}: SpawnedSessionCardProps) {

  const childRow = useSessionStore((s) =>
    s.sessions.find((row) => row.id === childSessionId),
  );
  const isAgentRunning = useSessionStore((s) =>
    s.activeRunnerSessions.has(childSessionId),
  );

  const sessionMissing = !childRow;
  const sessionArchived = childRow?.archived === true;

  const handleOpen = () => {
    if (sessionMissing) return;
    if (onOpen) {
      onOpen(childSessionId);
      return;
    }
    useSessionStore.getState().setSessionId(childSessionId);
  };

  return (
    <div
      data-testid="spawned-session-card"
      className="rounded-lg border border-(--color-border-secondary) bg-(--color-bg-secondary) px-3 py-2.5 text-xs flex flex-col gap-2"
    >
      <div className="flex items-start gap-2">
        <span className="shrink-0 text-(--color-success) mt-0.5">
          {shipitFix ? (
            <WrenchIcon size={ICON_SIZE.SM} weight="fill" />
          ) : (
            <PlusCircleIcon size={ICON_SIZE.SM} weight="fill" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-(--color-text-tertiary) text-[10px] uppercase tracking-wide font-medium">
            {shipitFix ? "ShipIt fix session" : "Spawned session"}
          </div>
          <div className="text-(--color-text-primary) font-medium truncate" title={title}>
            {title}
          </div>
          {branch && (
            <div className="mt-1 flex items-center gap-1 text-(--color-text-tertiary) text-[11px]">
              <GitBranchIcon size={ICON_SIZE.XS} className="shrink-0" />
              <span className="truncate font-mono" title={branch}>{branch}</span>
            </div>
          )}
        </div>
        <Button
          variant="ghost"
          size="md"
          onClick={handleOpen}
          disabled={sessionMissing}
          className="shrink-0"
          aria-label={`Open spawned session ${title}`}
        >
          <ArrowSquareOutIcon size={ICON_SIZE.XS} />
          Open
        </Button>
      </div>

      {/* docs/162 — Ops remediation context: which commit the fix branched
          from, where the PR opens, and the diagnosis that prompted it. Only
          rendered for `--shipit-source` spawns. */}
      {shipitFix && (
        <div
          className="flex flex-col gap-1.5 rounded border border-(--color-border-secondary) bg-(--color-bg-primary) px-2 py-1.5"
          data-testid="spawned-session-shipit-fix"
        >
          <div className="flex items-center gap-1.5 text-[11px] text-(--color-text-tertiary)">
            <GitCommitIcon size={ICON_SIZE.XS} className="shrink-0" />
            <span className="font-mono truncate" title={shipitFix.sourceRef}>
              {shipitFix.sourceRef.slice(0, 12)}
            </span>
            <span
              className={
                shipitFix.sourceExact
                  ? "text-[9px] font-semibold uppercase tracking-wide text-(--color-success) shrink-0"
                  : "text-[9px] font-semibold uppercase tracking-wide text-(--color-warning) shrink-0"
              }
              data-testid="spawned-session-source-exactness"
            >
              {shipitFix.sourceExact ? "exact" : "approximate"}
            </span>
          </div>
          {shipitFix.targetRepo && (
            <div className="flex items-center gap-1.5 text-[11px] text-(--color-text-tertiary)">
              <GitBranchIcon size={ICON_SIZE.XS} className="shrink-0" />
              <span className="font-mono truncate" title={shipitFix.targetRepo}>
                {shipitFix.targetRepo}
              </span>
            </div>
          )}
          {shipitFix.diagnosis && (
            <div
              className="text-[11px] text-(--color-text-secondary) italic line-clamp-2"
              title={shipitFix.diagnosis}
            >
              “{shipitFix.diagnosis}”
            </div>
          )}
        </div>
      )}

      {/* Status pill. Mirrors the sidebar's SessionStatusDot semantics so the
          two surfaces stay in sync without duplicating its full priority
          ladder — for an inline card, "running / idle / missing" is enough. */}
      <div className="flex items-center gap-1.5 text-[11px]">
        {sessionMissing ? (
          <span className="text-(--color-text-tertiary)" data-testid="spawned-session-status">
            Session not found
          </span>
        ) : sessionArchived ? (
          <span className="text-(--color-text-tertiary)" data-testid="spawned-session-status">
            Archived
          </span>
        ) : isAgentRunning ? (
          <span
            className="flex items-center gap-1 text-(--color-success)"
            data-testid="spawned-session-status"
          >
            <Spinner size={ICON_SIZE.XS} />
            Running
          </span>
        ) : (
          <span
            className="flex items-center gap-1 text-(--color-text-tertiary)"
            data-testid="spawned-session-status"
          >
            <span className="w-2 h-2 rounded-full bg-(--color-text-tertiary)" />
            Idle
          </span>
        )}
      </div>
    </div>
  );
}
