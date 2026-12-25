import { findSetting } from "../../shared/settings-catalogue/index.js";
import type { AnySettingDeclaration, ApplyOutcome } from "../../shared/settings-catalogue/index.js";
import type {
  SettingsProposalCard,
  SettingsProposalPhase,
  SettingsProposalSideChange,
} from "../../shared/types.js";
import type { SettingsProposalRow, SettingsProposalStore } from "../settings-proposal-store.js";
import { baselineMatches, settingBaseline } from "./settings-baseline.js";
import type { SettingBaseline, SettingBaselineDeps } from "./settings-baseline.js";
import { withConflictDomains } from "./settings-conflict-domain.js";
import { appliedOutcome, findOperation } from "./settings-operations.js";
import type { SettingsOperation, SettingsOperationDeps } from "./settings-operations.js";
import { getSettingForAgent } from "./settings-read.js";
import type { SettingDetailEntry, SettingsReadDeps } from "./settings-read.js";
import { baselineTargetOf } from "./settings-propose.js";
import { textChangeSides } from "./settings-text-change.js";
import {
  claimSettingsProposal,
  loadSettingsProposal,
  SETTINGS_PROPOSAL_CARD,
  transitionSettingsProposal,
} from "./settings-proposal.js";
import type { SettingsProposalDeps } from "./settings-proposal.js";
import { currentDecisionCard } from "./card-claim.js";
import { getErrorMessage } from "../validation.js";
import { ServiceError } from "./types.js";

/**
 * What the user's click does (docs/299-agent-settings-access req 4; plan.md, Applying).
 *
 * The message supplies only a card id and an action, and the connection the session.
 * The target and the value are loaded from the private proposal row.
 *
 * Dismiss takes no lock and revalidates nothing: declining cannot become stale.
 *
 * Apply claims `pending → applying` atomically, so two clicks produce one apply. It
 * compares the baseline and revalidates inside the lock, so no dialog save can land
 * between the check and the write.
 *
 * Settlement needs no runner: a card is often clicked long after its turn, so every
 * phase change goes through the transition contract.
 */

export type SettingsDecisionAction = "apply" | "dismiss";

export interface SettingsDecisionDeps extends SettingsProposalDeps {
  proposals: SettingsProposalStore;
  read: SettingsReadDeps;
  baseline: SettingBaselineDeps;
  operations: SettingsOperationDeps;
}

export interface SettingsDecisionResult {
  card: SettingsProposalCard;
  /** False when the click found nothing to do: already resolved, or already claimed. */
  acted: boolean;
}

function declarationOf(row: SettingsProposalRow): AnySettingDeclaration {
  const declaration = findSetting(row.target.key);
  if (!declaration) {
    throw new ServiceError(400, `ShipIt no longer has a setting called "${row.target.key}".`);
  }
  return declaration;
}

/** The stored revision the card was written against, as the row kept it. */
function storedBaseline(row: SettingsProposalRow): SettingBaseline | null {
  const baseline = row.baseline as SettingBaseline | undefined;
  return baseline?.kind === "revision" ? baseline : null;
}

interface Terminal {
  phase: SettingsProposalPhase;
  outcome?: string;
  outcomeDetail?: string;
  effect?: SettingsProposalCard["effect"];
}

const OUTCOME_PHASE: Record<ApplyOutcome["status"], SettingsProposalPhase> = {
  applied: "applied",
  partial: "partial",
  failed: "failed",
  uncertain: "uncertain",
};

interface AfterApply {
  effect?: SettingsProposalCard["effect"];
  /** Present when the store does not hold what the card named. */
  mismatch?: string;
}

/**
 * Reads back through the agent's own surface, so the card and `shipit settings get`
 * agree. A failure costs only the effect and mismatch lines: the write already happened.
 */
async function verifyAfterApply(
  deps: SettingsDecisionDeps,
  sessionId: string,
  declaration: AnySettingDeclaration,
  row: SettingsProposalRow,
  card: SettingsProposalCard,
): Promise<AfterApply> {
  try {
    const entry = await getSettingForAgent(deps.read, sessionId, declaration.key);
    const effect = entry.effect.state === "live" ? undefined : entry.effect;
    const mismatch = storedValueMismatch(declaration, row, card, entry)
      // The card promised these too, and the user approved the whole of it. A
      // side change is the one thing a write can drop while its own field
      // lands — which is exactly how a level a new model cannot honour stays
      // pinned behind a card that said it would go.
      ?? await sideChangeMismatch(deps, sessionId, row, card);
    return { ...(effect ? { effect } : {}), ...(mismatch ? { mismatch } : {}) };
  } catch (err) {
    console.error(`[settings-decision] reading ${declaration.key} back after applying failed:`, err);
    return {};
  }
}

/**
 * The neighbouring fields the card displayed, read back at the same address. An
 * unreadable or unlisted one is no evidence about the write, so it reports nothing.
 */
async function sideChangeMismatch(
  deps: SettingsDecisionDeps,
  sessionId: string,
  row: SettingsProposalRow,
  card: SettingsProposalCard,
): Promise<string | null> {
  for (const side of card.alsoChanges ?? []) {
    const declaration = findSetting(side.key);
    if (!declaration) continue;
    // The read shows only whether such a field is set, or a part of it, while a
    // create card shows what the agent wrote: the two are not comparable.
    if (declaration.emits.kind === "configured_only" || declaration.emits.kind === "derived") continue;
    const entry = await getSettingForAgent(deps.read, sessionId, side.key);
    if (!entry.readable) continue;
    const stored = row.target.item
      ? entry.items?.find((candidate) => candidate.address === row.target.item)
      : entry;
    if (!stored) continue;
    if (side.textChange) {
      // `to` is a summary, so the approved TEXT is what is compared — and, like
      // the main change's prose, never quoted back (req 9).
      const approved = textChangeSides(side.textChange).after;
      if (stored.value === approved) continue;
      return `${side.label} does not now hold the text this card showed.`;
    }
    if (stored.display === side.to) continue;
    return `The card showed ${side.label} becoming ${side.to}, and it now reads ${stored.display}.`;
  }
  return null;
}

/**
 * What the store holds instead of the value the card promised, or null when the two
 * agree (docs/299-agent-settings-access req 4). It is read back because no check
 * before the write sees what a writer does, such as a save hook that seeds a replacement.
 *
 * Not seeing a value is no evidence about the write, so every branch that cannot
 * compare answers null. Only a `set` is compared: a membership card displays
 * ShipIt's own wording, and its writer already answers from the resulting membership.
 */
export function storedValueMismatch(
  declaration: AnySettingDeclaration,
  row: Pick<SettingsProposalRow, "operation" | "target" | "proposed">,
  card: SettingsProposalCard,
  entry: SettingDetailEntry,
): string | null {
  if (row.operation !== "set") return null;
  // Unreadable is the read's own answer about the setting, not a claim about
  // this write, and `effect` is where the card already says so.
  if (!entry.readable) return null;

  const item = row.target.item;
  const stored = item ? entry.items?.find((candidate) => candidate.address === item) : entry;
  // An instance leaves the read for reasons that are nothing to do with this
  // write: a rename moves the address the card was written against, and a
  // service/mode setting stops being listed the moment its last credential
  // goes (`settings-store-readers.ts` → `modePairs`). Both are writes that
  // landed, and reporting them would be the check inventing its own defect.
  if (!stored) return null;

  if (card.textChange) {
    // `to` is a summary, so any rewrite of the same length would match it. Compare the
    // approved text.
    const approved = typeof row.proposed === "string" ? row.proposed : "";
    const now = typeof stored.value === "string" ? stored.value : "";
    // Never quoted back: a prose card keeps the value out of the scrollback (req 9).
    return now === approved
      ? null
      : `${declaration.key} does not now hold the text this card showed.`;
  }
  if (stored.display === card.to) return null;
  return `The card showed ${card.to}, and ${declaration.key} now reads ${stored.display}.`;
}

/** One comparable line per side change, in the operation's own order. */
function describeSideChanges(changes: SettingsProposalSideChange[]): string {
  return changes.map((change) => `${change.label} ${change.from} → ${change.to}`).join("; ");
}

async function runApply(
  deps: SettingsDecisionDeps,
  sessionId: string,
  row: SettingsProposalRow,
  card: SettingsProposalCard,
  declaration: AnySettingDeclaration,
  operation: SettingsOperation,
): Promise<Terminal> {
  // The card froze its repository when it was written, and the session can have
  // been rebound since. The permission belongs to the repository the user was
  // looking at, so a card for another one is refused rather than applied to a
  // repository nobody asked about (plan.md → The target, and the lock).
  const bound = deps.read.sessionManager.get(sessionId)?.remoteUrl || null;
  if (row.target.repoUrl && row.target.repoUrl !== bound) {
    const nowBinds = bound ? `now binds ${bound}` : "no longer binds a repository";
    return {
      phase: "refused",
      outcome: `This card is about ${row.target.repoUrl}, and this session ${nowBinds}.`,
    };
  }

  const approved = storedBaseline(row);
  if (!approved) {
    return {
      phase: "stale",
      outcome: "ShipIt has no record of what this setting was when the card was written",
    };
  }
  const current = await settingBaseline(deps.baseline, baselineTargetOf(declaration, row.target));
  if (!baselineMatches(current, approved)) {
    return { phase: "stale" };
  }

  // An entry's body first: the preflight reads its fields.
  if (row.operation === "add" && operation.entry) {
    try {
      operation.entry(row.proposed);
    } catch (err) {
      if (err instanceof ServiceError) return { phase: "refused", outcome: err.message };
      throw err;
    }
  }
  const refusal = operation.preflight?.(deps.operations, row.target, row.proposed);
  if (refusal) return { phase: "refused", outcome: refusal };
  if (row.operation === "set" && operation.companion) {
    try {
      operation.companion.read(row.proposed);
    } catch (err) {
      if (err instanceof ServiceError) return { phase: "refused", outcome: err.message };
      throw err;
    }
  } else if (row.operation === "set") {
    const checked = declaration.type.validate(row.proposed, declaration.label);
    if (!checked.ok) return { phase: "refused", outcome: checked.message };
  }

  try {
    // The side changes are re-derived and compared with the CARD, because they
    // are computed from live state the baseline does not cover — which harnesses
    // are installed, which levels a selection offers. A card that would now
    // write something it never displayed is refused rather than applied: the
    // user approved what the card said (plan.md → The unit of a change is the
    // declared operation).
    const derived = operation.alsoChanges?.(deps.operations, row.target, row.proposed) ?? [];
    const shown = card.alsoChanges ?? [];
    if (describeSideChanges(derived) !== describeSideChanges(shown)) {
      return {
        phase: "refused",
        outcome: "Applying this now would write something this card does not show, so nothing was written.",
        outcomeDetail: `The card says: ${describeSideChanges(shown) || "nothing else changes"}. `
          + `It would now also do: ${describeSideChanges(derived) || "nothing else"}.`,
      };
    }
    const outcome = await operation.apply(deps.operations, row.target, row.proposed);
    const phase = OUTCOME_PHASE[outcome.status];
    const verified = phase === "failed"
      ? {}
      : await verifyAfterApply(deps, sessionId, declaration, row, card);
    // Only an `applied` is overridden. A writer reporting `partial` or
    // `uncertain` already knows more about what it left behind than a read of
    // the resulting value does.
    if (outcome.status === "applied" && verified.mismatch) {
      return {
        phase: "partial",
        outcome: `${declaration.label} was saved, and it is not what this card showed.`,
        outcomeDetail: verified.mismatch,
        ...(verified.effect ? { effect: verified.effect } : {}),
      };
    }
    return {
      phase,
      outcome: outcome.status === "applied"
        ? appliedOutcome(operation, row.target, card, declaration, row.proposed)
        : undefined,
      ...(outcome.detail ? { outcomeDetail: outcome.detail } : {}),
      ...(verified.effect ? { effect: verified.effect } : {}),
    };
  } catch (err) {
    // A refused write changed nothing on purpose — an unknown repository, a
    // model that left the catalogue, an eleventh MCP server — so it is the
    // card's `refused`, not a failure. Anything else is a writer that threw
    // where it could not say what it left behind.
    if (err instanceof ServiceError) return { phase: "refused", outcome: err.message };
    console.error(`[settings-decision] applying ${declaration.key} failed:`, err);
    return { phase: "uncertain", outcomeDetail: getErrorMessage(err) };
  }
}

export async function resolveSettingsProposal(
  deps: SettingsDecisionDeps,
  sessionId: string,
  cardId: string,
  action: SettingsDecisionAction,
): Promise<SettingsDecisionResult> {
  // Refused before anything is written when the private row or the card has gone.
  const row = loadSettingsProposal(deps, sessionId, cardId);
  const now = () => new Date().toISOString();

  if (action === "dismiss") {
    const card = claimSettingsProposal(deps, sessionId, cardId, "pending", {
      phase: "dismissed",
      resolvedAt: now(),
    });
    return card ? { card, acted: true } : { card: currentCard(deps, sessionId, cardId), acted: false };
  }

  const declaration = declarationOf(row);
  const operation = findOperation(declaration, row.operation);
  if (!operation) {
    // A card written when ShipIt could apply this change, clicked after it
    // could not. Nothing ran, so the card says so rather than claiming a write —
    // and it is claimed out of `pending` like any other transition, so a card
    // that already applied or was dismissed keeps the outcome it has.
    const refused = claimSettingsProposal(deps, sessionId, cardId, "pending", {
      phase: "refused",
      resolvedAt: now(),
      outcome: `ShipIt can no longer apply a change to ${declaration.key} from a card.`,
    });
    return { card: refused ?? currentCard(deps, sessionId, cardId), acted: refused !== null };
  }

  const claimed = claimSettingsProposal(deps, sessionId, cardId, "pending", { phase: "applying" });
  if (!claimed) return { card: currentCard(deps, sessionId, cardId), acted: false };

  const terminal = await withConflictDomains(
    operation.domains(row.target, deps.operations, row.proposed),
    () => runApply(deps, sessionId, row, claimed, declaration, operation),
  ).catch((err: unknown) => {
    console.error(`[settings-decision] applying ${declaration.key} failed outside the write:`, err);
    return {
      phase: "uncertain" as const,
      outcomeDetail: "ShipIt could not complete this change. The failure is in the server log.",
    };
  });

  const card = transitionSettingsProposal(deps, sessionId, cardId, {
    ...terminal,
    resolvedAt: now(),
  });
  return { card: card ?? claimed, acted: true };
}

/** The card as it stands, for a click that found nothing to do. */
function currentCard(
  deps: SettingsDecisionDeps,
  sessionId: string,
  cardId: string,
): SettingsProposalCard {
  return currentDecisionCard(SETTINGS_PROPOSAL_CARD, deps, sessionId, cardId);
}

/**
 * Turns every card found mid-apply at boot into `unknown`, before any decision is
 * accepted, so no card is actionable and mid-apply at once (plan.md, Applying).
 * Never retried: the side effect may already have run.
 */
export function recoverInterruptedProposals(deps: SettingsProposalDeps): number {
  const interrupted = deps.proposals.listByPhase("applying");
  let converted = 0;
  for (const row of interrupted) {
    try {
      transitionSettingsProposal(deps, row.sessionId, row.cardId, {
        phase: "unknown",
        resolvedAt: new Date().toISOString(),
      });
      converted++;
    } catch (err) {
      console.error(`[settings-decision] could not resolve interrupted proposal ${row.cardId}:`, err);
    }
  }
  if (converted > 0) {
    console.log(`[settings-decision] ${converted} settings proposal(s) were mid-apply at restart`);
  }
  return converted;
}
