// eslint-disable-next-line no-restricted-imports -- useEffect: scroll to the linked section once the document is drawn
import { useCallback, useEffect, useId, useRef } from "react";
import { MarkdownSelectionComments } from "../MarkdownSelectionComments.js";
import type { SelectionCommentData } from "../MarkdownSelectionComments.js";
import { useFileReviewStore } from "../../stores/file-review-store.js";
import { showUnsavedCommentToast } from "../../utils/unsaved-comment-toast.js";
import { MarkdownDocumentPathProvider, scrollToAnchor } from "../message-markdown.js";

export function MarkdownReviewView({
  filePath,
  content,
  sessionId,
  comments,
  lineComments = [],
  readOnly = false,
  shipitLinks = false,
  openAtFragment,
}: {
  filePath: string;
  content: string;
  sessionId: string;
  comments: SelectionCommentData[];
  lineComments?: { id: string; line: number; text: string }[];
  readOnly?: boolean;
  shipitLinks?: boolean;
  /** Read on mount only, so a later content or comment update does not move the reader. */
  openAtFragment?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line no-restricted-syntax -- browser API sync: scroll the drawn document
  useEffect(() => {
    if (openAtFragment === undefined) return;
    scrollToAnchor(rootRef.current?.querySelector("[data-markdown-document]") ?? null, openAtFragment, "instant");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount only, see the prop
  }, []);

  const addSelectionComment = useFileReviewStore((s) => s.addSelectionComment);
  const editComment = useFileReviewStore((s) => s.editComment);
  const deleteComment = useFileReviewStore((s) => s.deleteComment);
  const setComposing = useFileReviewStore((s) => s.setComposing);

  const viewId = useId();
  const handleComposingChange = useCallback(
    (composing: boolean) => { setComposing(sessionId, filePath, viewId, composing); },
    [sessionId, filePath, viewId, setComposing],
  );

  const handleAdd = useCallback(
    (quotedText: string, contextBefore: string, contextAfter: string, text: string) => {
      if (readOnly) return null;
      return addSelectionComment(sessionId, filePath, quotedText, contextBefore, contextAfter, text);
    },
    [sessionId, filePath, addSelectionComment, readOnly],
  );

  const handleUnsavedText = useCallback(
    (text: string) => { showUnsavedCommentToast({ sessionId, filePath, text }); },
    [sessionId, filePath],
  );

  const handleEdit = useCallback(
    (commentId: string, text: string) => {
      if (readOnly) return false;
      return editComment(sessionId, filePath, commentId, text);
    },
    [sessionId, filePath, editComment, readOnly],
  );

  const handleDelete = useCallback(
    (commentId: string) => {
      if (readOnly) return;
      void deleteComment(sessionId, filePath, commentId);
    },
    [sessionId, filePath, deleteComment, readOnly],
  );

  return (
    <div className="space-y-4" ref={rootRef}>
      {lineComments.length > 0 && (
        <div
          className="rounded-md border border-(--color-border-secondary) bg-(--color-bg-secondary)"
          data-testid="markdown-line-findings"
        >
          <div className="border-b border-(--color-border-secondary) px-3 py-2 text-xs font-medium text-(--color-text-secondary)">
            Source line findings
          </div>
          <div className="divide-y divide-(--color-border-secondary)">
            {lineComments.map((comment) => (
              <div key={comment.id} className="grid grid-cols-[auto_1fr] gap-3 px-3 py-2">
                <span className="font-mono text-[11px] text-(--color-text-tertiary) pt-0.5">
                  L{comment.line}
                </span>
                <p className="text-sm text-(--color-text-primary) whitespace-pre-wrap">
                  {comment.text}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}
      <MarkdownDocumentPathProvider value={filePath}>
        <MarkdownSelectionComments
          content={content}
          comments={comments}
          onAddComment={handleAdd}
          onEditComment={handleEdit}
          onDeleteComment={handleDelete}
          onComposingChange={handleComposingChange}
          onUnsavedText={handleUnsavedText}
          readOnly={readOnly}
          shipitLinks={shipitLinks}
        />
      </MarkdownDocumentPathProvider>
    </div>
  );
}
