// eslint-disable-next-line no-restricted-imports -- useEffect: reset view mode on file change
import { useEffect, useCallback, useState } from "react";
import { RobotIcon, DownloadSimpleIcon, PencilSimpleIcon, PresentationChartIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog.js";
import { Button, buttonVariants } from "./ui/button.js";
import { FileContentView } from "./FileContentView/FileContentView.js";
import { FileReviewFooter } from "./FileContentView/FileReviewFooter.js";
import { FileReviewSendDialog } from "./SendReviewDialog.js";
import { SourceToggle, type ViewMode } from "./FileContentView/SourceToggle.js";
import { useSessionStore } from "../stores/session-store.js";
import { useFileStore } from "../stores/file-store.js";
import { useFileReviewControls } from "../hooks/use-file-review-controls.js";
import { kindFromPreviewType, supportsSourceToggle } from "../utils/file-content-kind.js";
import { isEditableFilePath, type FilePreviewType } from "../utils/file-preview-type.js";
import { viewerReviewPath } from "../utils/review-path.js";
import { sessionFileUrlPath } from "../utils/session-file-path.js";
import { WithTooltip } from "./ui/tooltip.js";
import { Spinner } from "./Spinner.js";
import { formatBytes } from "../utils/format-bytes.js";

export interface SendCommentsPayload {
  prompt: string;
  filePaths: string[];
  commentCount: number;
}

export interface FilePreviewAction {
  label: string;
  onClick: () => void;
  variant?: "primary" | "default";
}

export interface FilePreviewSibling {
  path: string;
  label: string;
}

export interface FilePreviewModalProps {
  filePath: string;
  content: string | null;
  sizeBytes?: number | null;
  fileType: FilePreviewType;
  line?: number | null;
  fragment?: string | null;
  actions?: FilePreviewAction[];
  fileOnDisk?: boolean;
  siblings?: FilePreviewSibling[];
  onSwitchSibling?: (path: string) => void;
  onClose: () => void;
  onSendComments?: (payload: SendCommentsPayload) => void;
  onAskAgentReview?: (filePath: string) => void;
  /** Moves the document to the Present tab. Resolves the reason when it cannot. */
  onOpenInPresent?: (filePath: string) => Promise<string | null>;
}

export function FilePreviewModal({
  filePath,
  content,
  sizeBytes,
  fileType,
  line,
  fragment,
  actions,
  siblings,
  onSwitchSibling,
  fileOnDisk,
  onClose,
  onSendComments,
  onAskAgentReview,
  onOpenInPresent,
}: FilePreviewModalProps) {
  const sessionId = useSessionStore((s) => s.sessionId) ?? "";
  const kind = kindFromPreviewType(fileType, filePath);

  // The server rejects writes to sessions that remain in the warm pool.
  const sessionGraduated = useSessionStore((s) =>
    s.sessions.some((x) => x.id === s.sessionId),
  );
  const showEdit =
    !!fileOnDisk && !!sessionId && sessionGraduated && isEditableFilePath(filePath);

  const [viewMode, setViewMode] = useState<ViewMode>("rendered");
  const [presenting, setPresenting] = useState(false);
  const [presentError, setPresentError] = useState<string | null>(null);
  // eslint-disable-next-line no-restricted-syntax -- reset toggle when the previewed file changes
  useEffect(() => { setViewMode("rendered"); setPresentError(null); }, [filePath]);

  const filePathForReview = viewerReviewPath(filePath);
  const review = useFileReviewControls({
    filePath: filePathForReview,
    kind,
    content,
    onSendComments,
    onAskAgentReview,
  });

  const showPresent = !!onOpenInPresent && !!fileOnDisk && !!sessionId && kind === "markdown";
  const handlePresent = async () => {
    if (!onOpenInPresent) return;
    setPresenting(true);
    setPresentError(null);
    setPresentError(await onOpenInPresent(filePath));
    setPresenting(false);
  };

  const handleClose = useCallback(() => {
    review.discardEmptyDraftNow();
    onClose();
  }, [review, onClose]);

  const handleSwitchSibling = useCallback(
    (nextPath: string) => {
      if (nextPath === filePath || !onSwitchSibling) return;
      review.discardEmptyDraftNow();
      onSwitchSibling(nextPath);
    },
    [filePath, onSwitchSibling, review],
  );

  const showSiblingTabs = !!siblings && siblings.length > 1;
  const showToggle = supportsSourceToggle(kind) && content !== null;
  const showFooter =
    review.reviewable
    && content !== null
    && (review.commentCount > 0 || review.history.length > 0);

  return (
    <Dialog open onOpenChange={(isOpen) => { if (!isOpen) handleClose(); }}>
      <DialogContent className="w-[90vw] max-w-4xl h-[85vh] flex flex-col">
        <div className="border-b border-(--color-border-secondary) shrink-0">
          {/* md:pr-14 and max-md:pr-8 clear the dialog's corner close button; min-h-13 (52px)
              and max-md:min-h-8 centre the title on that button's default 0.75rem inset.
              On a phone the buttons get a row of their own below the title, and the top
              padding follows the close button below the safe area. */}
          <div className="flex items-center justify-between min-h-13 px-6 py-2.5 md:pr-14 max-md:flex-wrap max-md:gap-y-2 max-md:pt-[max(0.625rem,calc(env(safe-area-inset-top)-2px))]">
            <div className="min-w-0 flex items-baseline gap-2 max-md:w-full max-md:min-h-8 max-md:items-center max-md:pr-8">
              <DialogTitle className="text-sm font-medium text-(--color-text-primary) truncate" title={filePath}>
                {filePath}
              </DialogTitle>
              {sizeBytes !== undefined && sizeBytes !== null && (
                <span className="shrink-0 text-xs text-(--color-text-tertiary)" data-testid="file-preview-size">
                  {formatBytes(sizeBytes)}
                </span>
              )}
            </div>
            <div
              className="flex items-center gap-2 md:shrink-0 md:ml-4 max-md:w-full max-md:flex-wrap empty:hidden"
              data-testid="file-preview-actions"
            >
              {showToggle && <SourceToggle value={viewMode} onChange={setViewMode} />}
              {review.showAskReview && (
                <WithTooltip label={review.agentRunning ? "Wait for the current turn to finish" : "Start a chat review turn"}>
                  <Button
                    variant="secondary"
                    size="md"
                    aria-label="Ask agent to review"
                    onClick={review.handleAskReview}
                    disabled={review.agentRunning}
                  >
                    <RobotIcon size={ICON_SIZE.SM} className="mr-1" />
                    <span className="max-md:hidden">Ask agent to review</span>
                    <span className="md:hidden">Review</span>
                  </Button>
                </WithTooltip>
              )}
              {showPresent && (
                <WithTooltip label={review.composing ? "Finish your comment first" : "Open in the Present tab"}>
                  <Button
                    variant="secondary"
                    size="md"
                    aria-label="Open in Present tab"
                    onClick={() => { void handlePresent(); }}
                    disabled={presenting || review.composing}
                  >
                    {presenting ? <Spinner size={ICON_SIZE.SM} /> : <PresentationChartIcon size={ICON_SIZE.SM} />}
                    <span className="ml-1 max-md:hidden">Present</span>
                  </Button>
                </WithTooltip>
              )}
              {showEdit && (
                <WithTooltip label="Edit file">
                  <Button
                    variant="secondary"
                    size="md"
                    aria-label={`Edit ${filePath}`}
                    onClick={() => {
                      void useFileStore.getState().openEditor(sessionId, filePath);
                    }}
                  >
                    <PencilSimpleIcon size={ICON_SIZE.SM} />
                  </Button>
                </WithTooltip>
              )}
              {fileOnDisk && sessionId && (
                <WithTooltip label="Download file">
                  <a
                    href={`/api/sessions/${sessionId}/files/download/${sessionFileUrlPath(filePath)}`}
                    download
                    aria-label={`Download ${filePath}`}
                    className={buttonVariants({ variant: "secondary", size: "md" })}
                  >
                    <DownloadSimpleIcon size={ICON_SIZE.SM} />
                  </a>
                </WithTooltip>
              )}
              {actions?.map((action) => (
                <Button
                  key={action.label}
                  variant={action.variant === "primary" ? "primary" : "secondary"}
                  size="md"
                  onClick={action.onClick}
                >
                  {action.label}
                </Button>
              ))}
            </div>
          </div>
          {presentError && (
            <p role="alert" className="px-6 pb-2.5 text-xs text-(--color-error)">{presentError}</p>
          )}
          {showSiblingTabs && siblings && (
            <div
              className="flex px-4 overflow-x-auto overflow-y-hidden overscroll-x-contain"
              role="tablist"
              aria-label="Related docs"
            >
              {siblings.map((sib) => {
                const active = sib.path === filePath;
                return (
                  <button
                    key={sib.path}
                    role="tab"
                    aria-selected={active}
                    onClick={() => handleSwitchSibling(sib.path)}
                    className={`shrink-0 whitespace-nowrap px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer border-b-2 -mb-px ${
                      active
                        ? "text-(--color-text-primary) border-(--color-accent)"
                        : "text-(--color-text-tertiary) border-transparent hover:text-(--color-text-secondary)"
                    }`}
                  >
                    {sib.label}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex-1 min-h-0">
          {content === null ? (
            <div className="flex items-center justify-center h-full text-(--color-text-secondary) text-sm">
              Loading...
            </div>
          ) : (
            <FileContentView
              key={filePath}
              filePath={filePathForReview}
              content={content}
              kind={kind}
              sessionId={sessionId}
              viewMode={viewMode}
              reviewable={review.reviewable}
              revealLine={line ?? undefined}
              openAtFragment={fragment ?? undefined}
              markdownComments={review.markdownComments}
              codeComments={review.codeComments}
            />
          )}
        </div>

        {showFooter && (
          <FileReviewFooter
            commentCount={review.commentCount}
            history={review.history}
            canSend={review.canSend && !presenting}
            composing={review.composing}
            onSend={review.handleSend}
            onCancel={handleClose}
            sendDialog={<FileReviewSendDialog controls={review} filePath={filePathForReview} />}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
