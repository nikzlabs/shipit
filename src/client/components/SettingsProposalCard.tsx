/**
 * One ShipIt setting the agent proposes to change (docs/299-agent-settings-access req 4).
 * Once acted on, it shows the outcome in place, with any details and, where it applies, the
 * MCP sign-in.
 * ShipIt supplies the setting's description and validates the proposed value. The agent's
 * `reason` is shown quoted and attributed.
 * A prose change opens in a dialog (req 9). Phases ride on the message row; only the MCP
 * sign-in step reads live state.
 */

import { useState } from "react";
import {
  ArrowsOutSimpleIcon,
  CheckCircleIcon,
  CircleHalfIcon,
  QuestionIcon,
  SlidersHorizontalIcon,
  WarningCircleIcon,
  WarningIcon,
  XCircleIcon,
  type Icon,
} from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { Button } from "./ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.js";
import { Spinner } from "./Spinner.js";
import { McpSignInOnCard } from "./McpServerSettings/McpSignInOnCard.js";
import type {
  SettingsProposalCard as SettingsProposalCardData,
  SettingsProposalDiffLine,
  SettingsProposalPhase,
  SettingsProposalTextChange,
} from "../../server/shared/types.js";

export interface SettingsProposalCardProps {
  card: SettingsProposalCardData;
  onDecide?: (cardId: string, action: "apply" | "dismiss") => void;
}

interface ResolvedLook {
  /** Absent while the apply is in flight, where the shared spinner stands in. */
  icon?: Icon;
  tone: string;
  headline: string;
}

const RESOLVED: Record<Exclude<SettingsProposalPhase, "pending">, ResolvedLook> = {
  applying: { tone: "text-(--color-text-tertiary)", headline: "Applying…" },
  applied: { icon: CheckCircleIcon, tone: "text-(--color-success)", headline: "Applied" },
  partial: { icon: CircleHalfIcon, tone: "text-(--color-warning)", headline: "Partly applied" },
  uncertain: { icon: QuestionIcon, tone: "text-(--color-text-tertiary)", headline: "Result not verified" },
  stale: { icon: WarningIcon, tone: "text-(--color-warning)", headline: "Not applied" },
  refused: { icon: WarningIcon, tone: "text-(--color-warning)", headline: "Not applied" },
  failed: { icon: WarningCircleIcon, tone: "text-(--color-error)", headline: "Failed" },
  dismissed: { icon: XCircleIcon, tone: "text-(--color-text-tertiary)", headline: "Dismissed" },
  unknown: { icon: QuestionIcon, tone: "text-(--color-text-tertiary)", headline: "Outcome unknown" },
};

/** What the line says when the server wrote no `outcome` of its own. */
function standardClause(card: SettingsProposalCardData): string {
  switch (card.phase) {
    case "applied":
      return `${card.label} is ${card.to}`;
    case "stale":
      return "the setting changed after this was proposed";
    case "refused":
      return "the change is no longer valid";
    case "failed":
      return "the change could not be saved";
    case "uncertain":
      return "the write could not confirm what it did";
    case "unknown":
      return "ShipIt restarted while applying this";
    default:
      return card.label;
  }
}

/**
 * The MCP server an applied card created or changed, when there is one: the
 * card then offers the sign-in the agent cannot do (issue #3440).
 */
function mcpServerSignInTarget(card: SettingsProposalCardData): string | undefined {
  if (!["applied", "partial", "uncertain"].includes(card.phase) || !card.target.item) return undefined;
  const { key } = card.target;
  const createdOrChanged = key === "mcp.servers" ? card.operation === "add" : key.startsWith("mcp.servers[].");
  return createdOrChanged ? card.target.item : undefined;
}

/** The two phases whose sub-line is always the same sentence. */
const STANDARD_DETAIL: Partial<Record<SettingsProposalPhase, string>> = {
  stale: "Its value moved after this card was written. Nothing was applied.",
  unknown: "Check the setting. It is never retried on its own — the write may already have run.",
};

/** Both lines: `outcomeDetail` is about the write, and `effect` is about this session. */
function subLines(card: SettingsProposalCardData): string[] {
  const lines = [card.outcomeDetail, card.effect?.state !== "live" ? card.effect?.detail : undefined]
    .filter((line): line is string => Boolean(line));
  if (lines.length > 0) return lines;
  const standard = STANDARD_DETAIL[card.phase];
  return standard ? [standard] : [];
}

const DIFF_TONE: Record<SettingsProposalDiffLine["kind"], string> = {
  added: "bg-(--color-success)/10 text-(--color-success)",
  removed: "bg-(--color-error)/10 text-(--color-error)",
  context: "text-(--color-text-secondary)",
};

const DIFF_MARK: Record<SettingsProposalDiffLine["kind"], string> = {
  added: "+",
  removed: "−",
  context: " ",
};

/**
 * Colour and a `+`/`−` glyph are the whole distinction on screen, so a reader
 * that reports neither would hear "Always run the tests" and "Never run the
 * tests" with nothing saying which one Apply writes.
 */
const DIFF_LABEL: Partial<Record<SettingsProposalDiffLine["kind"], string>> = {
  added: "Added:",
  removed: "Removed:",
};

function sizeOf(side: { chars: number; lines: number }): string {
  return `${side.chars.toLocaleString()} characters, ${side.lines.toLocaleString()} ${
    side.lines === 1 ? "line" : "lines"}`;
}

/** Lines are plain text, never markdown, so a value cannot render as ShipIt's own chrome. */
function DiffLines({ change }: { change: SettingsProposalTextChange }) {
  return (
    <pre
      tabIndex={0}
      aria-label="Proposed text, as a diff"
      className="max-h-[60vh] overflow-auto rounded border border-(--color-border-secondary) bg-(--color-bg-tertiary) p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words"
    >
      {change.lines.map((line, index) => (
        <div key={index} className={`flex ${DIFF_TONE[line.kind]}`}>
          {DIFF_LABEL[line.kind] && <span className="sr-only">{DIFF_LABEL[line.kind]} </span>}
          <span className="mr-2 shrink-0 select-none opacity-50" aria-hidden>
            {DIFF_MARK[line.kind]}
          </span>
          <span className="min-w-0 flex-1">{line.text || " "}</span>
        </div>
      ))}
    </pre>
  );
}

/**
 * The size counts come from the server, so a value padded with blank lines still reports its
 * bulk.
 */
function TextChange({
  change,
  label,
  className = "mt-2",
}: {
  change: SettingsProposalTextChange;
  label: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`${className} flex flex-wrap items-center gap-2`} data-testid="settings-proposal-text-change">
      <span className="text-xs text-(--color-text-tertiary)">
        {sizeOf(change.before)} <span aria-hidden>→</span> {sizeOf(change.after)}
      </span>
      <span className="text-xs text-(--color-success)">+{change.added}</span>
      <span className="text-xs text-(--color-error)">−{change.removed}</span>
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
        <ArrowsOutSimpleIcon size={ICON_SIZE.XS} aria-hidden />
        Review the change
      </Button>
      {open && (
        <Dialog open onOpenChange={(next) => { if (!next) setOpen(false); }}>
          <DialogContent className="flex max-h-[80vh] w-[min(90vw,56rem)] flex-col">
            <DialogHeader className="flex-col items-start gap-0.5">
              <DialogTitle>{label}</DialogTitle>
              <DialogDescription>
                {sizeOf(change.before)} → {sizeOf(change.after)} · +{change.added} −{change.removed}
              </DialogDescription>
            </DialogHeader>
            <div className="min-h-0 flex-1 overflow-auto p-4">
              <DiffLines change={change} />
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

export function SettingsProposalCard({ card, onDecide }: SettingsProposalCardProps) {
  if (card.phase !== "pending") {
    const { icon: Icon, tone, headline } = RESOLVED[card.phase];
    const details = subLines(card);
    const signInServer = mcpServerSignInTarget(card);
    return (
      <div
        data-testid="settings-proposal-card"
        data-phase={card.phase}
        className="flex flex-wrap items-center gap-2 rounded-lg border border-(--color-border-primary) bg-(--color-bg-tertiary) px-3 py-2 text-sm text-(--color-text-secondary)"
      >
        {Icon
          ? <Icon size={ICON_SIZE.SM} weight="fill" className={`shrink-0 ${tone}`} aria-hidden />
          : <Spinner size={ICON_SIZE.SM} className={`shrink-0 ${tone}`} />}
        <span>
          <strong className={tone}>{headline}</strong>{" "}
          <span className="text-(--color-text-tertiary)" aria-hidden>·</span>{" "}
          <span className="break-words whitespace-pre-wrap">{card.outcome ?? standardClause(card)}</span>
        </span>
        {details.map((detail) => (
          <span key={detail} className="block w-full pl-6 text-xs text-(--color-text-tertiary)">
            {detail}
          </span>
        ))}
        {signInServer && <McpSignInOnCard name={signInServer} />}
      </div>
    );
  }

  return (
    <div
      data-testid="settings-proposal-card"
      data-phase="pending"
      className="rounded-lg border border-(--color-accent)/40 bg-(--color-accent-subtle) px-4 py-3"
    >
      <div className="flex items-start gap-2.5">
        <SlidersHorizontalIcon
          size={ICON_SIZE.MD}
          className="mt-0.5 shrink-0 text-(--color-accent)"
          aria-hidden
        />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-(--color-text-primary)">Settings change proposed</div>
          <div className="mt-0.5 text-xs text-(--color-text-tertiary)">{card.path}</div>

          <div className="mt-2.5 rounded-md border border-(--color-border-secondary) bg-(--color-bg-primary) px-3 py-2">
            <div className="text-sm font-medium text-(--color-text-primary)">
              {card.label}
              {/* One setting exists once per role, per MCP server, per allowlist
                  entry. Without the instance, two cards proposing opposite
                  changes to different servers read identically, and the only
                  thing telling them apart would be the agent's own reason. */}
              {card.target.item && (
                <span className="ml-1.5 font-normal text-(--color-text-tertiary)">
                  · {card.target.item}
                </span>
              )}
            </div>
            <div className="mt-0.5 text-xs text-(--color-text-secondary)">{card.description}</div>
            {card.textChange ? (
              <TextChange change={card.textChange} label={card.label} />
            ) : (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                <span
                  data-testid="settings-proposal-from"
                  className="rounded bg-(--color-bg-tertiary) px-1.5 py-0.5 font-mono break-all whitespace-pre-wrap text-(--color-text-secondary) line-through decoration-(--color-text-tertiary)"
                >
                  {card.from}
                </span>
                <span className="text-(--color-text-tertiary)" aria-hidden>→</span>
                <span
                  data-testid="settings-proposal-to"
                  className="rounded bg-(--color-success-subtle) px-1.5 py-0.5 font-mono font-semibold break-all whitespace-pre-wrap text-(--color-success)"
                >
                  {card.to}
                </span>
              </div>
            )}
            {card.alsoChanges && card.alsoChanges.length > 0 && (
              <div
                data-testid="settings-proposal-also"
                className="mt-2 border-t border-(--color-border-secondary) pt-2"
              >
                <div className="text-[11px] text-(--color-text-tertiary)">Applying this also changes</div>
                {card.alsoChanges.map((change) => (
                  <div
                    key={change.label}
                    data-testid={`settings-proposal-also-${change.label}`}
                    className="mt-1 flex flex-wrap items-center gap-2 text-xs"
                  >
                    <span className="text-(--color-text-secondary)">{change.label}</span>
                    {/* A new role's standing instructions use the same diff dialog as the
                        main prose change (req 9). */}
                    {change.textChange ? (
                      <TextChange change={change.textChange} label={change.label} className="" />
                    ) : (
                      <>
                        <span className="rounded bg-(--color-bg-tertiary) px-1.5 py-0.5 font-mono break-all text-(--color-text-secondary) line-through decoration-(--color-text-tertiary)">
                          {change.from}
                        </span>
                        <span className="text-(--color-text-tertiary)" aria-hidden>→</span>
                        <span className="rounded bg-(--color-success-subtle) px-1.5 py-0.5 font-mono font-semibold break-all text-(--color-success)">
                          {change.to}
                        </span>
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {card.reason && (
            <div className="mt-2.5 border-l-2 border-(--color-border-secondary) pl-2.5 text-xs text-(--color-text-secondary) break-words">
              <span className="block text-[11px] text-(--color-text-tertiary)">The agent’s reason</span>
              {card.reason}
            </div>
          )}

          <div className="mt-3 flex flex-wrap gap-2">
            <Button onClick={() => onDecide?.(card.cardId, "apply")}>Apply</Button>
            <Button variant="ghost" onClick={() => onDecide?.(card.cardId, "dismiss")}>
              Dismiss
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
