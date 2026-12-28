import { createContext, useContext, useMemo, useRef, type ReactNode } from "react";
import type { AnswerQuestionFn } from "../AskUserQuestion.js";
import type { RewindGapAction } from "../RewindPoint.js";
import type { MessageCardCallbacks } from "./cards/MessageCards.js";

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
export interface RowHandlers extends Omit<MessageCardCallbacks, "sessionId" | "onSendFollowUp"> {
  findPlanContent: (exitPlanMsgIndex: number) => string | undefined;
  onAnswerQuestion?: AnswerQuestionFn;
  onSendFollowUp?: (text: string, options?: { actionChecklistCardId?: string; planToolUseId?: string }) => boolean;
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
