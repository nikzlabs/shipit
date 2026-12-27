import { createContext, useContext, useMemo, useRef, type ReactNode } from "react";
import type { AnswerQuestionFn } from "../AskUserQuestion.js";
import type { RewindGapAction } from "../RewindPoint.js";
import type { IssueRuleProposalAction } from "../IssueRuleProposalCard.js";
import type { ScheduleProposalAction } from "../ScheduleProposalCard.js";
import type { ScheduleNotesAccessAction } from "../ScheduleNotesAccessCard.js";
import type { TrackerId, ReleaseMechanism } from "../../../server/shared/types.js";
import type { AgentInterfaceProvenance } from "../../../server/shared/agent-interface-sdk/protocol.js";

/**
 * Everything a transcript row needs that changes IDENTITY on every render
 * without changing MEANING (planning#375).
 *
 * The callback props `MessageList` takes are re-created by its parent on every
 * render, and `messages` is a fresh array on every token. Handing either to a
 * memoized row as a prop would break the memo for all ~2,000 rows on every
 * update — which is the 92 ms render this whole change exists to remove.
 *
 * What must NOT live here: anything whose change should REDRAW a row. A row
 * that does not re-render never re-reads this object, so a value that affects
 * output (search matches, `isLoading`, the row's own message) has to be a prop.
 * Those are all referentially stable while unchanged, so they cost nothing.
 */
export interface RowHandlers {
  findPlanContent: (exitPlanMsgIndex: number) => string | undefined;
  onAnswerQuestion?: AnswerQuestionFn;
  onSendFollowUp?: (text: string, options?: { actionChecklistCardId?: string; planToolUseId?: string }) => boolean;
  onSubmitBugReport?: (cardId: string, title: string, body: string) => void;
  onDismissBugReport?: (cardId: string) => void;
  onResolvePermission?: (requestId: string, behavior: "allow" | "deny", remember?: boolean) => void;
  onEgressDecision?: (cardId: string, host: string, action: "allow-once" | "add" | "deny") => void;
  onSettingsProposalDecision?: (cardId: string, action: "apply" | "dismiss") => void;
  onScheduleProposalDecision?: (cardId: string, action: ScheduleProposalAction, timeZone?: string) => Promise<void>;
  onIssueRuleProposalDecision?: (cardId: string, action: IssueRuleProposalAction) => Promise<void>;
  onScheduleNotesAccessDecision?: (cardId: string, action: ScheduleNotesAccessAction) => Promise<void>;
  onUndoIssueWrite?: (cardId: string) => void;
  onStartRepoSession?: (cardId: string, options?: { trust: true }) => Promise<void>;
  onDeclineRepoSession?: (cardId: string) => Promise<void>;
  onDeliverSessionMessage?: (cardId: string) => Promise<void>;
  onDeclineSessionMessage?: (cardId: string) => Promise<void>;
  onOpenIssue?: (ref: {
    tracker: TrackerId;
    id?: string;
    identifier: string;
    title?: string;
    url?: string;
    anchorCommentId?: string;
  }) => void;
  onResumeSession?: (sessionId: string) => void;
  onReleaseConfirm?: (version: string, mechanism: ReleaseMechanism) => void;
  onReleaseCancel?: (version: string) => void;

  onAgentInterfaceMessage?: (text: string, provenance: AgentInterfaceProvenance) => Promise<void>;
  onRequestRewindPreview?: (gapPosition: number, action: RewindGapAction) => void;
  onRewindAtGap?: (gapPosition: number, action: RewindGapAction, sessionName?: string) => void;
}

type CallbackKey = Exclude<keyof RowHandlers, "findPlanContent">;

// A Record, so TypeScript refuses a missing key: one left out reads as
// `undefined` in every row and its card silently drops the click — which is how
// the bug-report Cancel never reached the server.
const CALLBACK_KEY_SET: Record<CallbackKey, true> = {
  onAnswerQuestion: true,
  onSendFollowUp: true,
  onSubmitBugReport: true,
  onDismissBugReport: true,
  onResolvePermission: true,
  onEgressDecision: true,
  onSettingsProposalDecision: true,
  onScheduleProposalDecision: true,
  onIssueRuleProposalDecision: true,
  onScheduleNotesAccessDecision: true,
  onUndoIssueWrite: true,
  onStartRepoSession: true,
  onDeclineRepoSession: true,
  onDeliverSessionMessage: true,
  onDeclineSessionMessage: true,
  onOpenIssue: true,
  onResumeSession: true,
  onReleaseConfirm: true,
  onReleaseCancel: true,
  onAgentInterfaceMessage: true,
  onRequestRewindPreview: true,
  onRewindAtGap: true,
};
const CALLBACK_KEYS = Object.keys(CALLBACK_KEY_SET) as CallbackKey[];

const RowHandlersContext = createContext<RowHandlers | null>(null);

/**
 * Publishes the current handlers behind one object whose identity never changes.
 * Each callback is a permanent wrapper that forwards to the latest one, because a memoized
 * row may never render again. Reading the ref inline during render is not a substitute: the
 * row would hand its children a stale callback.
 * The getters return `undefined` for a missing handler, because cards draw a control only if
 * it exists. The ref is written during render, because rows in the same pass need this pass's
 * handlers.
 */
export function RowHandlersProvider({ value, children }: { value: RowHandlers; children: ReactNode }) {
  const ref = useRef<RowHandlers>(value);
  ref.current = value;

  // Built once — every wrapper closes over `ref`, never over a render's values.
  const stable = useMemo<RowHandlers>(() => {
    const wrappers = {} as Record<CallbackKey, (...args: unknown[]) => unknown>;
    const target: Record<string, unknown> = {
      findPlanContent: (i: number) => ref.current.findPlanContent(i),
    };
    for (const key of CALLBACK_KEYS) {
      wrappers[key] = (...args: unknown[]) => {
        const fn = ref.current[key] as ((...a: unknown[]) => unknown) | undefined;
        return fn?.(...args);
      };
      Object.defineProperty(target, key, {
        enumerable: true,

        get: () => (ref.current[key] ? wrappers[key] : undefined),
      });
    }
    return target as unknown as RowHandlers;
  }, []);

  return <RowHandlersContext.Provider value={stable}>{children}</RowHandlersContext.Provider>;
}

export function useRowHandlers(): RowHandlers {
  const ctx = useContext(RowHandlersContext);
  if (!ctx) throw new Error("useRowHandlers must be used inside RowHandlersProvider");
  return ctx;
}
