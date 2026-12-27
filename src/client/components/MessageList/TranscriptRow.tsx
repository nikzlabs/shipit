import { memo, type RefObject } from "react";
import { Spinner } from "../Spinner.js";
import { TodoPanel } from "../TodoPanel.js";
import { isTaskListTool } from "../../../server/shared/task-list-tools.js";
import type { SearchMatch } from "../../hooks/useSearch.js";
import { SUBAGENT_TOOLS, type VisualElement } from "../visual-elements.js";
import { RewindPoint, type RewindGapAction } from "../RewindPoint.js";
import type { WsRewindPreview } from "../../../server/shared/types.js";
import { ToolUseItem } from "../message-tools.js";
import { parseMessageSegments, MarkdownContent, CodeBlock } from "../message-markdown.js";
import { getSegmentMatches, HighlightedText } from "../message-highlighting.js";
import { MessageFileAttachments, MessageImages } from "../message-media.js";
import { PlayTurnButton } from "../PlayTurnButton.js";
import { CopyButton } from "../ui/copy-button.js";
import { ICON_SIZE } from "../../design-tokens.js";
import type { ChatMessage } from "./types.js";
import { MessageToolElement } from "./MessageToolUse.js";
import { renderMessageCard } from "./cards/MessageCards.js";
import { useRowHandlers } from "./row-context.js";
import { TextWithPrLinks } from "../PrLink.js";
import { SessionLink } from "../SessionLink.js";
import { useSessionStore } from "../../stores/session-store.js";
import { findSessionRow } from "../../utils/session-rows.js";

/**
 * docs/314 req 6 — `proposed` is a session with no link to this one, so the
 * title alone leaves the arrival unexplained; the approval IS the explanation.
 */
const ORIGIN_LABEL: Record<NonNullable<ChatMessage["messageOrigin"]>["relation"], string> = {
  parent: "From parent session",
  child: "From child session",
  sibling: "From sibling session",
  proposed: "From another session, approved by you",
};

function NoticeText({ text, sessionId }: { text: string; sessionId: string | undefined }) {
  const repoUrl = useSessionStore((s) => findSessionRow(s, sessionId)?.remoteUrl);
  return <TextWithPrLinks text={text} repoUrl={repoUrl} />;
}

/**
 * Every prop must stay referentially stable while the row's content is unchanged, or the memo
 * fails for the whole transcript.
 * `el` is reused through `reuseUnchanged`. `anchor` is the message the row hangs off and the
 * catch-all change signal: any edit to that message replaces it.
 * Callbacks go through `useRowHandlers()`; read `row-context.tsx` before you make one a prop.
 */
export interface TranscriptRowProps {
  el: VisualElement;

  anchor: ChatMessage | undefined;

  matchesByMessage: Map<number, SearchMatch[]>;
  currentMatch?: SearchMatch;
  currentMatchRef: RefObject<HTMLElement | null>;

  isLoading: boolean;
  voicePlaybackEnabled: boolean;

  turnProse?: string;
  activeSessionId?: string;
  hasRewindControls: boolean;
  forkDefaultName: string;
  rewindPreviews?: Record<string, WsRewindPreview>;

  showGapBefore: boolean;
  gapPreviousRole: "user" | "assistant" | null;
  /**
   * docs/299 req 2 — this row is kept by a collapsed turn but its own tool
   * subtree is not. Rendered with the `hidden` attribute, never unmounted:
   * `AskUserQuestion` holds its selections and free text in component state, so
   * a conditional render would throw away an answer the user had typed.
   */
  collapseTools?: boolean;
  /** docs/337-waiting-card-stays-last req 2 — a newer question or plan card follows this row's. */
  askedAgain?: boolean;
}

/**
 * docs/299 — a code-only rewind sets `rolledBack` on every row from the gap and
 * `codeRollbackHash` on the first of them, and sets neither `notice` nor
 * `isError` (`rewind-complete.ts`), so a collapsed turn would hide the row that
 * carries the explanation. `MessageList` draws this between the rows instead,
 * outside the wrapper it hides — the same place it keeps the rewind gap.
 */
export function CodeRollbackNotice({ hash }: { hash: string }) {
  return (
    <div className="flex justify-center">
      <div className="rounded-full border border-(--color-border-primary) bg-(--color-bg-secondary) px-3 py-1 text-xs text-(--color-text-secondary)">
        Code rolled back to {hash.slice(0, 7)}. The changes from the previous response have been reverted.
      </div>
    </div>
  );
}

function TranscriptRowInner({
  el,
  anchor,
  matchesByMessage,
  currentMatch,
  currentMatchRef,
  isLoading,
  voicePlaybackEnabled,
  turnProse,
  activeSessionId,
  hasRewindControls,
  forkDefaultName,
  rewindPreviews,
  showGapBefore,
  gapPreviousRole,
  collapseTools,
  askedAgain,
}: TranscriptRowProps) {
  const handlers = useRowHandlers();

  const getPreviewsForGap = (gapPosition: number): Partial<Record<RewindGapAction, WsRewindPreview>> => ({
    chat: rewindPreviews?.[`${gapPosition}:chat`],
    code: rewindPreviews?.[`${gapPosition}:code`],
    both: rewindPreviews?.[`${gapPosition}:both`],
    fork: rewindPreviews?.[`${gapPosition}:fork`],
  });

  const renderRewindPoint = (gapPosition: number) => {
    if (!hasRewindControls || !handlers.onRewindAtGap) return null;
    const align = gapPreviousRole === "user" ? "right" : gapPreviousRole === "assistant" ? "left" : "center";
    return (
      <RewindPoint
        gapPosition={gapPosition}
        currentState={false}
        align={align}
        turnRunning={isLoading}
        defaultSessionName={forkDefaultName}
        previews={getPreviewsForGap(gapPosition)}
        onRequestPreview={handlers.onRequestRewindPreview}
        onRewind={handlers.onRewindAtGap}
      />
    );
  };

  if (el.kind === "task-panel") {
    return (
      <div className="flex justify-start">
        <div className="max-w-2xl">
          <TodoPanel tasks={el.tasks} />
        </div>
      </div>
    );
  }

  if (el.kind === "tool-group" || el.kind === "subagent" || el.kind === "standalone-tool") {
    return (
      <MessageToolElement
        el={el}
        findPlanContent={handlers.findPlanContent}
        onAnswerQuestion={handlers.onAnswerQuestion}
        onSendFollowUp={handlers.onSendFollowUp}
        askedAgain={askedAgain}
      />
    );
  }

  const i = el.index;
  const hideTools = el.hideTools;
  const msg = anchor;
  if (!msg) return null;

  const card = renderMessageCard(msg, {
    ...(activeSessionId ? { sessionId: activeSessionId } : {}),
    onResumeSession: handlers.onResumeSession,
    onSubmitBugReport: handlers.onSubmitBugReport,
    onDismissBugReport: handlers.onDismissBugReport,
    onEgressDecision: handlers.onEgressDecision,
    onSettingsProposalDecision: handlers.onSettingsProposalDecision,
    onScheduleProposalDecision: handlers.onScheduleProposalDecision,
    onIssueRuleProposalDecision: handlers.onIssueRuleProposalDecision,
    onScheduleNotesAccessDecision: handlers.onScheduleNotesAccessDecision,
    onResolvePermission: handlers.onResolvePermission,
    onUndoIssueWrite: handlers.onUndoIssueWrite,
    onStartRepoSession: handlers.onStartRepoSession,
    onDeclineRepoSession: handlers.onDeclineRepoSession,
    onDeliverSessionMessage: handlers.onDeliverSessionMessage,
    onDeclineSessionMessage: handlers.onDeclineSessionMessage,
    onOpenIssue: handlers.onOpenIssue,
    onSendFollowUp: handlers.onSendFollowUp,
    onReleaseConfirm: handlers.onReleaseConfirm,
    onReleaseCancel: handlers.onReleaseCancel,
    onAgentInterfaceMessage: handlers.onAgentInterfaceMessage,
  });
  if (card) return <>{card}</>;

  const msgMatches = matchesByMessage.get(i) ?? EMPTY_MATCHES;
  const segments = parseMessageSegments(msg.text);
  const hasCodeBlocks = segments.some((s) => s.type === "code");
  const useMarkdown = msg.role === "assistant" && !msg.isError && !msg.notice;

  const rowTools = hideTools ? [] : msg.toolUse?.filter((t) => !SUBAGENT_TOOLS.has(t.name)) ?? [];
  const hasVisibleTools = rowTools.some((t) => !isTaskListTool(t.name));
  const hideBubble = !msg.text && !msg.images?.length && !msg.files?.length && !hasVisibleTools && !!msg.toolUse?.length;

  return (
    <>
      {showGapBefore && renderRewindPoint(i)}
      {!hideBubble && (
      <div className={`group flex ${msg.role === "user" ? "justify-end" : "justify-start"} ${msg.rolledBack ? "opacity-40" : ""}`}>

      <div
        className={`relative text-sm ${
          !useMarkdown && !hasCodeBlocks ? "whitespace-pre-wrap" : ""
        } ${
          msg.role === "user"
            ? `rounded-lg px-4 py-3 break-words min-w-0 ${
                hasCodeBlocks ? "w-[min(32rem,100%)]" : "max-w-full"
              }`
            : "w-full min-w-0"
        } ${
          msg.isError
            ? "bg-(--color-error-subtle) text-(--color-error) border border-(--color-error)/50"
            : msg.notice
            ? `rounded-lg px-3 py-2 border text-xs ${
                msg.noticeLevel === "warn"
                  ? "bg-(--color-warning)/10 text-(--color-warning) border-(--color-warning)/30"
                  : "bg-(--color-bg-secondary) text-(--color-text-tertiary) border-(--color-border-secondary)"
              }`
            : msg.queued
            ? "bg-(--color-accent)/40 text-(--color-accent-text)/70 border border-(--color-accent)/30"
            : msg.role === "user"
            ? "bg-(--color-accent) text-(--color-accent-text)"
            : "text-(--color-text-primary)"
        }`}
      >
        {msg.agentInterface && (
          <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-(--color-accent-text)/75">
            {msg.agentInterface.surface === "preview" ? "Preview" : "Present"} · Agent Interface SDK
          </div>
        )}
        {msg.messageOrigin && (
          <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-(--color-accent-text)/75">
            {ORIGIN_LABEL[msg.messageOrigin.relation]} ·{" "}
            <SessionLink
              sessionId={msg.messageOrigin.sessionId}
              title={msg.messageOrigin.sessionTitle}
              onOpen={handlers.onResumeSession}
              className="uppercase underline underline-offset-2"
            />
          </div>
        )}
        {msg.queued && (
          <div className="flex items-center gap-1.5 mb-1.5 text-xs text-(--color-accent-text)/80 font-medium">
            <Spinner size={12} />
            Queued{msg.queuePosition !== undefined ? ` #${msg.queuePosition}` : ""}
          </div>
        )}
        {/* Floated, so it covers no text and adds no line to a short reply. */}
        {useMarkdown && msg.text.trim() && (
          <CopyButton
            text={msg.text}
            label=""
            size="icon"
            timeout={1500}
            iconSize={ICON_SIZE.XS}
            aria-label="Copy reply"
            title="Copy reply as Markdown"
            // Inline, so a stylesheet without this one-off utility cannot drop the icon to the left.
            style={{ float: "right" }}
            className="mt-0.75 ml-2 text-(--color-text-tertiary) hover:text-(--color-text-primary) opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          />
        )}
        {useMarkdown ? (
          // In message bubbles, `shipitLinks` only for assistant prose that is no error or
          // notice: a pointer can offer a button that starts a Compose service.
          <MarkdownContent text={msg.text} shipitLinks />
        ) : hasCodeBlocks ? (
          segments.map((seg) => {

            if (seg.type === "code") {
              return (
                <CodeBlock
                  key={seg.offset}
                  code={seg.content}
                  language={seg.language}
                />
              );
            }
            const segMatches = getSegmentMatches(
              msgMatches,
              seg.offset,
              seg.content.length
            );
            return (
              <span key={seg.offset} className="whitespace-pre-wrap">
                <HighlightedText
                  text={seg.content}
                  matches={segMatches}
                  currentMatch={currentMatch && { ...currentMatch, start: currentMatch.start - seg.offset }}
                  currentMatchRef={currentMatchRef}
                />
              </span>
            );
          })
        ) : msg.notice && msgMatches.length === 0 ? (
          <NoticeText text={msg.text} sessionId={activeSessionId} />
        ) : (
          <HighlightedText
            text={msg.text}
            matches={msgMatches}
            currentMatch={currentMatch}
            currentMatchRef={currentMatchRef}
          />
        )}

        {msg.images && msg.images.length > 0 && (
          <MessageImages images={msg.images} isUserMessage={msg.role === "user"} />
        )}

        {msg.files && msg.files.length > 0 && (
          <MessageFileAttachments files={msg.files} />
        )}

        {rowTools.length > 0 && (
          <div className="mt-2 space-y-1" hidden={collapseTools}>
            {rowTools.map((tool, toolIdx) => {
              const toolResult = msg.toolResults?.find((r) => r.toolUseId === tool.id);
              const resolvedPlanContent = tool.name === "ExitPlanMode" ? handlers.findPlanContent(i) : undefined;

              const questionDisabled = !!toolResult;
              return (
                <ToolUseItem
                  key={tool.id}
                  tool={tool}
                  result={toolResult}
                  isLast={toolIdx === rowTools.length - 1}
                  isStreaming={!!msg.streaming}
                  onAnswerQuestion={handlers.onAnswerQuestion}
                  onSendFollowUp={handlers.onSendFollowUp}
                  isQuestionDisabled={questionDisabled}
                  planContent={resolvedPlanContent}
                  askedAgain={askedAgain}
                />
              );
            })}
          </div>
        )}

        {/* The text is part of the id: a rewind puts another reply on the same row. */}
        {voicePlaybackEnabled && turnProse !== undefined && (
          <div className="mt-1.5 flex items-center opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100 transition-opacity">
            <PlayTurnButton turnId={`${activeSessionId}:${i}:${turnProse}`} text={turnProse} />
          </div>
        )}
      </div>
      </div>
      )}
    </>
  );
}

const EMPTY_MATCHES: SearchMatch[] = [];

export const TranscriptRow = memo(TranscriptRowInner);
TranscriptRow.displayName = "TranscriptRow";
