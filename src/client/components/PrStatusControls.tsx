import { useState } from "react";
import {
  BroomIcon,
  CaretDownIcon,
  CheckCircleIcon,
  GitDiffIcon,
  GitMergeIcon,
  InfoIcon,
  WrenchIcon,
} from "@phosphor-icons/react";
import type { ReactNode } from "react";
import type { AutoMergeManagedReason, BranchSyncStatus } from "../../server/shared/types/github-types.js";
import { GitPullRequestClosedIcon } from "./GitPullRequestClosedIcon.js";
import { Button } from "./ui/button.js";
import { DropdownMenuItem } from "./ui/dropdown-menu.js";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip.js";
import { AUTO_MERGE_ICON_CLASS, ICON_SIZE } from "../design-tokens.js";
import { useGitStore } from "../stores/git-store.js";
import { usePrStore, type PrCardState } from "../stores/pr-store.js";
import { compactAfterMergeEnabled, useSessionStore } from "../stores/session-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { useUiStore } from "../stores/ui-store.js";

function ToggleSwitch({
  label,
  enabled,
  onToggle,
  title,
  className,
}: {
  label: ReactNode;
  enabled: boolean;
  onToggle: () => void;
  title: string;

  className?: string;
}) {
  return (
    <Button variant="ghost" size="sm" onClick={onToggle} title={title} className={className}>
      <span className={`inline-block w-6 h-3.5 rounded-full transition-colors ${enabled ? "bg-(--color-success)" : "bg-(--color-text-tertiary)"}`}>
        <span className={`block w-2.5 h-2.5 mt-0.5 rounded-full bg-(--color-text-inverse) transition-transform ${enabled ? "translate-x-3" : "translate-x-0.5"}`} />
      </span>
      {label}
    </Button>
  );
}

/**
 * The tooltip shell shared by the "ShipIt is deliberately holding this" cases —
 * same trigger, same box, different words. Extracted when the second such case
 * arrived so the two cannot drift apart visually.
 */
function ManagedWaitInfo({ label, body }: { label: string; body: ReactNode }) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="inline-flex h-5 w-5 items-center justify-center rounded text-(--color-text-secondary) hover:text-(--color-text-primary) focus:outline-none focus:ring-2 focus:ring-(--color-border-focus)"
            aria-label={label}
            onClick={(event) => event.preventDefault()}
          >
            <InfoIcon size={ICON_SIZE.XS} />
          </button>
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          align="end"
          collisionPadding={12}
          className="z-[60] w-[min(calc(100vw-2rem),16rem)] whitespace-normal p-2.5 text-(--color-text-secondary)"
        >
          <div>
            <span className="block font-medium text-(--color-text-primary)">
              ShipIt will merge this PR itself.
            </span>
            <span className="block mt-0.5">{body}</span>
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function ManagedMergeInfo({
  settingsUrl,
  reason,
  managedReason,
}: {
  settingsUrl?: string;
  reason?: string;
  managedReason?: AutoMergeManagedReason;
}) {
  if (managedReason === "session-live") {
    return (
      <ManagedWaitInfo
        label="Auto-merge is waiting for this session"
        body={<>
          This session is still working, so the merge waits until it finishes and CI
          passes — otherwise the agent&rsquo;s remaining changes would land after the
          PR closed.
        </>}
      />
    );
  }

  if (managedReason === "branch-unsynced") {
    return (
      <ManagedWaitInfo
        label="Auto-merge is waiting for this branch to reach GitHub"
        body={<>
          This session has commits GitHub has not got yet, so the merge waits until they
          land — GitHub&rsquo;s own auto-merge would ship the branch without them, and
          ShipIt cannot call it back once it is armed.
        </>}
      />
    );
  }

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="inline-flex h-5 w-5 items-center justify-center rounded text-(--color-text-secondary) hover:text-(--color-text-primary) focus:outline-none focus:ring-2 focus:ring-(--color-border-focus)"
            aria-label="Auto-merge requirements"
            onClick={(event) => event.preventDefault()}
          >
            <InfoIcon size={ICON_SIZE.XS} />
          </button>
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          align="end"
          collisionPadding={12}
          className="z-[60] w-[min(calc(100vw-2rem),16rem)] whitespace-normal p-2.5 text-(--color-text-secondary)"
        >
          <div>
            {reason ? (
              <>
                <span className="block font-medium text-(--color-text-primary)">GitHub couldn’t enable native auto-merge:</span>
                <span className="block mt-0.5 italic">“{reason}”</span>
                <span className="block mt-1">ShipIt will merge this PR itself when CI passes.</span>
              </>
            ) : (
              "GitHub auto-merge requires branch protection rules. ShipIt will merge this PR when CI passes."
            )}
            {settingsUrl && (
              <a href={settingsUrl} target="_blank" rel="noopener noreferrer"
                className="block mt-1 underline hover:opacity-80 text-(--color-text-link)">
                Configure in GitHub settings
              </a>
            )}
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function useAutoFixPaused(sessionId: string): boolean {
  return useSessionStore(
    (s) => s.sessions.find((sess) => sess.id === sessionId)?.autoFixCiPaused ?? false,
  );
}

/** Why auto-fix will not start a fix turn for this session: paused here, or off for the workspace. */
export type AutoFixHalt = "paused" | "off";

export function useAutoFixHalt(sessionId: string): AutoFixHalt | undefined {
  const enabled = useSettingsStore((s) => s.autoFixCi);
  const paused = useAutoFixPaused(sessionId);
  if (!enabled) return "off";
  return paused ? "paused" : undefined;
}

/** Stopping auto-fix lets a fix turn that already runs finish, so "running" can outlast it. */
export function autoFixRunningLabel(
  autoFix: { attemptCount: number; maxAttempts: number },
  halt: AutoFixHalt | undefined,
): string {
  if (halt === "paused") return "Auto-fix paused — the current fix turn will finish";
  if (halt === "off") return "Auto-fix off — the current fix turn will finish";
  return `Auto-fixing (attempt ${autoFix.attemptCount}/${autoFix.maxAttempts})...`;
}

export function AutoFixPauseToggle({ sessionId }: { sessionId: string }) {
  const paused = useAutoFixPaused(sessionId);
  const setAutoFixCiPaused = useSessionStore((s) => s.setAutoFixCiPaused);

  return (
    <ToggleSwitch
      label={<span className="inline-flex items-center gap-1"><WrenchIcon size={ICON_SIZE.XS} />Auto-fix CI</span>}
      enabled={!paused}
      onToggle={() => void setAutoFixCiPaused(sessionId, !paused)}
      title={paused ? "Resume CI auto-fixing for this session" : "Pause CI auto-fixing for this session"}
    />
  );
}

export function useAutoResolvePaused(sessionId: string): boolean {
  return useSessionStore(
    (s) => s.sessions.find((sess) => sess.id === sessionId)?.autoResolveConflictsPaused ?? false,
  );
}

/** docs/338-pause-conflict-resolve-per-session — the conflict counterpart of {@link AutoFixPauseToggle}. */
export function AutoResolvePauseToggle({ sessionId }: { sessionId: string }) {
  const paused = useAutoResolvePaused(sessionId);
  const setAutoResolveConflictsPaused = useSessionStore((s) => s.setAutoResolveConflictsPaused);

  return (
    <ToggleSwitch
      label={<span className="inline-flex items-center gap-1"><GitDiffIcon size={ICON_SIZE.XS} />Auto-resolve conflicts</span>}
      enabled={!paused}
      onToggle={() => void setAutoResolveConflictsPaused(sessionId, !paused)}
      title={paused ? "Resume auto-resolving conflicts for this session" : "Pause auto-resolving conflicts for this session"}
    />
  );
}

/** docs/295-compact-context-on-merge req 16 — the composer's "Compact the context" choice, kept for the session. */
export function CompactAfterMergeToggle({ sessionId }: { sessionId: string }) {
  const enabled = useSessionStore((s) => compactAfterMergeEnabled(s, sessionId));
  const setCompactAfterMerge = useSessionStore((s) => s.setCompactAfterMerge);

  return (
    <ToggleSwitch
      label={<span className="inline-flex items-center gap-1"><BroomIcon size={ICON_SIZE.XS} />Compact after merge</span>}
      enabled={enabled}
      onToggle={() => void setCompactAfterMerge(sessionId, !enabled)}
      title={enabled
        ? "Stop compacting the context when this session continues after a merge"
        : "Compact the context when this session continues after a merge"}
    />
  );
}

export function AutoMergeToggle({
  sessionId,
  autoMerge,
  className,
}: {
  sessionId: string;
  autoMerge?: PrCardState["autoMerge"];

  className?: string;
}) {
  const toggleAutoMerge = usePrStore((s) => s.toggleAutoMerge);
  const enabled = autoMerge?.enabled ?? false;

  return (
    <span className="flex items-center gap-1">
      <ToggleSwitch
        label={<span className="inline-flex items-center gap-1"><GitMergeIcon size={ICON_SIZE.XS} className={AUTO_MERGE_ICON_CLASS} />Auto-merge</span>}
        enabled={enabled}
        onToggle={() => toggleAutoMerge(sessionId, !enabled)}
        title={enabled ? "Disable auto-merge" : "Enable auto-merge"}
        className={className}
      />
      {autoMerge?.managed && (
        <ManagedMergeInfo
          settingsUrl={autoMerge.settingsUrl}
          reason={autoMerge.reason}
          managedReason={autoMerge.managedReason}
        />
      )}
    </span>
  );
}

const MERGE_METHOD_LABELS: Record<string, string> = {
  squash: "Squash and merge",
  merge: "Create a merge commit",
  rebase: "Rebase and merge",
};

/**
 * Shared close-PR state machine, used by every place the action appears: the
 * merge dropdown (regular, mergeable case) and the card / detail-panel overflow
 * menus (which keep close reachable when the merge button is hidden — most
 * importantly during merge conflicts). Owns the two-step-confirm + in-flight
 * state and the actual `closePr` call so the destructive logic lives in exactly
 * one place.
 *
 * `handleClose()` resolves to `true` only when the PR was actually closed, so a
 * caller can dismiss its own dropdown on success. `reset()` clears the armed
 * confirm — callers invoke it when their menu closes so it never reopens armed.
 */
export function useClosePr(sessionId: string) {
  const closePr = usePrStore((s) => s.closePr);
  const setToast = useUiStore((s) => s.setToast);

  const [confirmClose, setConfirmClose] = useState(false);
  const [closing, setClosing] = useState(false);

  const reset = () => setConfirmClose(false);

  const handleClose = async (): Promise<boolean> => {
    if (closing) return false;
    if (!confirmClose) {
      setConfirmClose(true);
      return false;
    }
    setClosing(true);
    const error = await closePr(sessionId);
    if (error) {
      setToast({ message: `Close failed: ${error}` });
      setClosing(false);
      setConfirmClose(false);
      return false;
    }
    setClosing(false);
    setConfirmClose(false);
    return true;
  };

  return { confirmClose, closing, handleClose, reset };
}

function closePrLabel(confirmClose: boolean, closing: boolean): string {
  return closing ? "Closing..." : confirmClose ? "Click again to confirm" : "Close pull request";
}

function ClosePrMenuItem({
  confirmClose,
  closing,
  onClick,
}: {
  confirmClose: boolean;
  closing: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      disabled={closing}
      className="flex items-center gap-2 w-full px-3 py-1.5 text-xs text-(--color-error) hover:bg-(--color-bg-hover) transition-colors text-left disabled:opacity-50 disabled:cursor-not-allowed"
    >
      <span className="w-3 flex justify-center"><GitPullRequestClosedIcon size={12} /></span>
      {closePrLabel(confirmClose, closing)}
    </button>
  );
}

export function ClosePrDropdownItem({ state }: { state: ReturnType<typeof useClosePr> }) {
  const { confirmClose, closing, handleClose } = state;
  return (
    <DropdownMenuItem
      onSelect={(e) => {
        if (!confirmClose) e.preventDefault();
        void handleClose();
      }}
      disabled={closing}
      className="text-(--color-error) hover:text-(--color-error) focus:text-(--color-error)"
    >
      <GitPullRequestClosedIcon size={ICON_SIZE.SM} className="shrink-0" />
      {closePrLabel(confirmClose, closing)}
    </DropdownMenuItem>
  );
}

/**
 * Why the merge button is disabled because of the branch's sync state, or
 * undefined when the state is no reason to disable it.
 *
 * A merge merges what is on GitHub. When the session holds commits that never
 * reached it — a push still pending, or one that was rejected and stayed
 * rejected — the pull request is mergeable and OBSOLETE at the same time, and
 * every other gate on this button reads it as ready. `behind` is deliberately
 * not a reason: the remote then carries everything local does and more.
 *
 * The server refuses the same two states independently (it re-resolves them
 * against the live remote, so a stale tab cannot slip past), which is why this
 * can afford to be a plain disabled state rather than a hard block.
 */
function branchSyncBlockReason(sync: BranchSyncStatus | undefined): string | undefined {
  if (sync?.state === "ahead") {
    return `Waiting for ${sync.ahead} local commit${sync.ahead === 1 ? "" : "s"} to reach GitHub`
      + " — merging now would ship the branch without them";
  }
  if (sync?.state === "diverged") {
    return "This session's branch has diverged from its remote — merging now would ship the"
      + " remote's history, not this session's work";
  }
  return undefined;
}

export function MergeButton({ sessionId, autoMerge }: { sessionId: string; autoMerge?: PrCardState["autoMerge"] }) {
  const merge = usePrStore((s) => s.merge);
  const setMergeMethod = usePrStore((s) => s.setMergeMethod);
  const setToast = useUiStore((s) => s.setToast);
  const isAgentRunning = useSessionStore((s) => s.activeRunnerSessions.has(sessionId));
  const branchSync = usePrStore((s) => s.statusBySession[sessionId]?.branchSync);
  const isDraft = usePrStore((s) => s.cardBySession[sessionId]?.pr?.isDraft === true);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [merging, setMerging] = useState(false);
  const { confirmClose, closing, handleClose, reset } = useClosePr(sessionId);

  const method = autoMerge?.mergeMethod ?? "squash";
  const label = MERGE_METHOD_LABELS[method] ?? "Squash and merge";
  const unsyncedReason = branchSyncBlockReason(branchSync);
  const disabled = merging || isAgentRunning || isDraft || unsyncedReason !== undefined;
  const title = isAgentRunning
    ? "Agent is still working; merge will be available when the turn finishes"
    : unsyncedReason;
  const mergeTitle = isDraft ? "Mark the pull request ready for review in the PR tab to merge it" : title;

  // Reset the armed-confirm state whenever the menu closes so it never reopens

  const closeDropdown = () => {
    setDropdownOpen(false);
    reset();
  };

  const handleMerge = async () => {
    if (disabled) return;
    setMerging(true);
    const error = await merge(sessionId, method);
    if (error) {
      setToast({ message: `Merge failed: ${error}` });
      setMerging(false);
    }
  };

  const onCloseClick = async () => {
    if (await handleClose()) closeDropdown();
  };

  return (
    <div className="relative inline-flex">
      <button
        onClick={handleMerge}
        disabled={disabled}
        title={mergeTitle}
        className="h-6 px-2 text-xs font-medium whitespace-nowrap bg-(--color-success) hover:opacity-90 text-(--color-text-inverse) rounded-l transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {merging ? "Merging..." : isDraft ? "Draft can't be merged" : label}
      </button>
      <button
        onClick={() => (dropdownOpen ? closeDropdown() : setDropdownOpen(true))}

        disabled={merging || isAgentRunning}
        title={title}
        className="h-6 px-1 text-xs font-medium bg-(--color-success) hover:opacity-90 text-(--color-text-inverse) rounded-r border-l border-black/20 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        aria-label="Select merge method"
      >
        <CaretDownIcon size={12} />
      </button>
      {dropdownOpen && (
        <>
          <div className="fixed inset-0 z-40" onClick={closeDropdown} />
          <div className="absolute top-full right-0 mt-1 bg-(--color-bg-elevated) border border-(--color-border-secondary) rounded-md shadow-lg z-50 min-w-45">
            {(["squash", "merge", "rebase"] as const).map((m) => (
              <button
                key={m}
                onClick={() => { void setMergeMethod(sessionId, m); closeDropdown(); }}
                className="flex items-center gap-2 w-full px-3 py-1.5 text-xs text-(--color-text-secondary) hover:bg-(--color-bg-hover) transition-colors text-left"
              >
                <span className="w-3 text-(--color-success)">{m === method ? <CheckCircleIcon size={12} /> : ""}</span>
                {MERGE_METHOD_LABELS[m]}
              </button>
            ))}
            {/* docs/064 — close lives here for the regular (mergeable) case
                where it's most discoverable, right under the merge methods. The
                card / detail-panel overflow menu (ClosePrDropdownItem) carries
                the same action for the states where this whole button is hidden
                (conflicts, failing CI, review required, auto-merge armed). */}
            <div className="my-1 h-px bg-(--color-border-secondary)" />
            <ClosePrMenuItem
              confirmClose={confirmClose}
              closing={closing}
              onClick={() => void onCloseClick()}
            />
          </div>
        </>
      )}
    </div>
  );
}

export function FixCIButton({ sessionId }: { sessionId: string }) {
  const fixCI = usePrStore((s) => s.fixCI);
  const setToast = useUiStore((s) => s.setToast);

  const isAgentRunning = useSessionStore((s) => s.activeRunnerSessions.has(sessionId));
  const [fixingCI, setFixingCI] = useState(false);

  const handleFixCI = async () => {
    if (isAgentRunning || fixingCI) return;
    setFixingCI(true);
    const error = await fixCI(sessionId);
    if (error) {
      setToast({ message: `Fix CI failed: ${error}` });
    }
    setFixingCI(false);
  };

  const busy = fixingCI || isAgentRunning;
  const label = fixingCI ? "Fixing..." : "Fix CI";
  const title = isAgentRunning ? "Wait for the agent to finish" : fixingCI ? "Fixing CI" : "Fix CI";

  return (
    <Button
      variant="destructive"
      size="sm"
      onClick={handleFixCI}
      disabled={busy}
      title={title}
      aria-label={title}
      className="shrink-0 h-6"
    >
      {label}
    </Button>
  );
}

export function ResolveConflictsButton({ sessionId, baseBranch }: { sessionId: string; baseBranch: string }) {
  const startRebase = useGitStore((s) => s.startRebase);
  const isAgentRunning = useSessionStore((s) => s.activeRunnerSessions.has(sessionId));
  const [starting, setStarting] = useState(false);

  const handleClick = async () => {
    if (isAgentRunning || starting) return;
    setStarting(true);
    try {
      await startRebase(sessionId, baseBranch);
    } finally {
      setStarting(false);
    }
  };

  const title = isAgentRunning
    ? "Wait for the agent to finish before resolving conflicts"
    : "Rebase onto the base branch and let the agent resolve conflicts";

  return (
    <Button
      variant="secondary"
      size="sm"
      disabled={isAgentRunning || starting}
      title={title}
      onClick={handleClick}
      className="shrink-0 h-6"
    >
      {starting ? "Starting..." : "Resolve conflicts"}
    </Button>
  );
}
