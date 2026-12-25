/**
 * What a settings write may claim about itself: a write that failed or half-landed must
 * not read as saved (docs/299-agent-settings-access, plan.md → "Saved" has to mean saved).
 */

export type ApplyStatus =
  /** The change is durable. Every part of it landed. */
  | "applied"
  /** Some of a multi-write operation landed and some did not. */
  | "partial"
  /**
   * Verified that nothing changed. Only a writer that can prove it rolled the
   * change back may claim this — a writer that cannot prove it says `uncertain`.
   */
  | "failed"
  /** The writer cannot say whether the change landed. */
  | "uncertain";

export interface ApplyOutcome {
  readonly status: ApplyStatus;
  /** What did and did not land, in words a card or a log line can repeat. */
  readonly detail?: string;
}

export const APPLIED: ApplyOutcome = { status: "applied" };

export function applyFailed(detail: string): ApplyOutcome {
  return { status: "failed", detail };
}

export function applyPartial(detail: string): ApplyOutcome {
  return { status: "partial", detail };
}

export function applyUncertain(detail: string): ApplyOutcome {
  return { status: "uncertain", detail };
}

/**
 * Folds several writes into one outcome. `failed` beside anything that landed is
 * `partial`; `failed` beside `uncertain` is `uncertain`, because nothing was verified.
 * An empty group is `applied`: do not fold it in beside real outcomes, or a lone
 * `failed` reads as `partial`.
 */
export function combineOutcomes(outcomes: readonly ApplyOutcome[]): ApplyOutcome {
  const details = outcomes.map((o) => o.detail).filter((d): d is string => !!d);
  const detail = details.length > 0 ? { detail: details.join(" ") } : {};
  const landed = outcomes.some((o) => o.status === "applied" || o.status === "partial");
  if (outcomes.some((o) => o.status === "partial")) return { status: "partial", ...detail };
  if (outcomes.some((o) => o.status === "failed")) {
    if (landed) return { status: "partial", ...detail };
    return outcomes.some((o) => o.status === "uncertain")
      ? { status: "uncertain", ...detail }
      : { status: "failed", ...detail };
  }
  if (outcomes.some((o) => o.status === "uncertain")) return { status: "uncertain", ...detail };
  return outcomes.length === 0 ? APPLIED : { status: "applied", ...detail };
}
