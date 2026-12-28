import type { DatabaseManager } from "../shared/database.js";
import { DecisionRecordTable } from "./decision-record-table.js";
import type {
  SettingsProposalOperation,
  SettingsProposalPhase,
  SettingsProposalTarget,
} from "../shared/types.js";

/**
 * The private half of a settings proposal (docs/299-agent-settings-access plan.md → Persistence).
 *
 * - `baseline` is a revision over the whole stored value, because the displayed `from` can omit
 *   fields. It must not go on the card, whose fields reach viewers unless the projection strips them.
 * - A decision message supplies only a card id and an action; the target and the value are loaded from
 *   here.
 * - The card holds `phase` too. `services/card-claim.ts` makes the phase changes, to both together.
 */

export interface SettingsProposalRow {
  cardId: string;
  sessionId: string;
  target: SettingsProposalTarget;
  /** What the card proposed doing, which the value alone cannot say. */
  operation: SettingsProposalOperation;
  phase: SettingsProposalPhase;
  /** The projected value at propose time — what `lastProposal` reports as `from`. */
  from: unknown;
  /** The value to write. */
  proposed: unknown;
  /** Server-only: the revision over the whole stored value when the card was written. Never emitted. */
  baseline?: unknown;
  createdAt: string;
  resolvedAt?: string;
  /**
   * Whether the agent has been told this card was resolved (docs/299-agent-settings-access req 8). Set
   * only after the agent gave a result for the prompt that carried the notice, never at prompt assembly.
   */
  agentNotified: boolean;
}

interface ProposalRow {
  card_id: string;
  session_id: string;
  setting_key: string;
  repo_url: string | null;
  item: string | null;
  operation: string | null;
  phase: string;
  from_json: string | null;
  proposed_json: string | null;
  baseline_json: string | null;
  created_at: string;
  resolved_at: string | null;
  agent_notified: number | null;
}

function parse(json: string | null): unknown {
  if (json === null) return undefined;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}

function fromRow(row: ProposalRow): SettingsProposalRow {
  return {
    cardId: row.card_id,
    sessionId: row.session_id,
    target: {
      key: row.setting_key,
      ...(row.repo_url ? { repoUrl: row.repo_url } : {}),
      ...(row.item ? { item: row.item } : {}),
    },
    operation: (row.operation ?? "set") as SettingsProposalOperation,
    phase: row.phase as SettingsProposalPhase,
    from: parse(row.from_json),
    proposed: parse(row.proposed_json),
    ...(row.baseline_json === null ? {} : { baseline: parse(row.baseline_json) }),
    createdAt: row.created_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
    agentNotified: row.agent_notified === 1,
  };
}

/**
 * Phases that still wait on somebody. `applying` is one: its own terminal write is what the agent must
 * hear about.
 */
const UNRESOLVED_PHASES: readonly SettingsProposalPhase[] = ["pending", "applying"];

export class SettingsProposalStore extends DecisionRecordTable<SettingsProposalPhase, ProposalRow, SettingsProposalRow> {
  constructor(dbManager: DatabaseManager) {
    super(dbManager, "settings_proposals", fromRow, UNRESOLVED_PHASES);
  }

  create(row: Omit<SettingsProposalRow, "resolvedAt" | "agentNotified">): void {
    this.db.prepare(
      `INSERT INTO settings_proposals
         (card_id, session_id, setting_key, repo_url, item, operation, phase, from_json, proposed_json, baseline_json, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(
      row.cardId,
      row.sessionId,
      row.target.key,
      row.target.repoUrl ?? null,
      row.target.item ?? null,
      row.operation,
      row.phase,
      JSON.stringify(row.from ?? null),
      JSON.stringify(row.proposed ?? null),
      row.baseline === undefined ? null : JSON.stringify(row.baseline),
      row.createdAt,
    );
  }

  /**
   * The last proposal for a target, from ANY session: what the user did about a
   * setting is a fact about the setting, not about the session that asked.
   */
  latestForTarget(target: SettingsProposalTarget): SettingsProposalRow | null {
    const row = this.db.prepare(
      `SELECT * FROM settings_proposals
       WHERE setting_key = ? AND repo_url IS ? AND item IS ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(target.key, target.repoUrl ?? null, target.item ?? null) as ProposalRow | undefined;
    return row ? fromRow(row) : null;
  }

  /**
   * The last proposal about a setting, whichever item it named. That includes an entry that is not added
   * yet or is already removed, which a caller that looks up each listed item misses.
   */
  latestForKey(key: string, repoUrl?: string): SettingsProposalRow | null {
    const row = this.db.prepare(
      `SELECT * FROM settings_proposals
       WHERE setting_key = ? AND repo_url IS ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(key, repoUrl ?? null) as ProposalRow | undefined;
    return row ? fromRow(row) : null;
  }

  /** Every card in one phase, for the boot pass that resolves interrupted applies. */
  listByPhase(phase: SettingsProposalPhase): SettingsProposalRow[] {
    const rows = this.db
      .prepare("SELECT * FROM settings_proposals WHERE phase = ? ORDER BY created_at")
      .all(phase) as ProposalRow[];
    return rows.map(fromRow);
  }
}
