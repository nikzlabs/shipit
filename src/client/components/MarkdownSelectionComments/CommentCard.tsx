// eslint-disable-next-line no-restricted-imports -- useEffect: report edit-mode teardown (unmount) to the parent
import { useState, useCallback, useEffect, useRef } from "react";
import { PencilSimpleIcon, TrashIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../design-tokens.js";
import { CommentInput } from "./CommentInput.js";
import type { SelectionCommentData } from "./types.js";

export function CommentCard({
  comment,
  showQuote,
  onEdit,
  onDelete,
  onEditingChange,
  onUnsavedText,
  editDrafts,
  readOnly = false,
}: {
  comment: SelectionCommentData;
  showQuote: boolean;
  onEdit: (commentId: string, text: string) => unknown;
  onDelete: (commentId: string) => void;
  onEditingChange?: (commentId: string, editing: boolean) => void;
  onUnsavedText?: (text: string) => void;
  /** Open edits' text, owned by the parent so it survives this card being remounted elsewhere. */
  editDrafts?: Map<string, string>;
  readOnly?: boolean;
}) {
  const [editing, setEditing] = useState(() => editDrafts?.has(comment.id) ?? false);
  // A save from this card's earlier mount succeeded and cleared the stored edit: close the restored box.
  if (editing && editDrafts && !editDrafts.has(comment.id)) setEditing(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Bumped on every open and close, so a save from an earlier edit session never acts on a reopened box.
  const editSessionRef = useRef(0);
  const mountedRef = useRef(true);
  // eslint-disable-next-line no-restricted-syntax -- track unmount so a late failed save can still surface its text
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const onEditingChangeRef = useRef(onEditingChange);
  onEditingChangeRef.current = onEditingChange;

  // eslint-disable-next-line no-restricted-syntax -- external sync: clear the parent's editing flag if the card unmounts mid-edit
  useEffect(() => {
    if (!editing) return;
    // Also covers an edit restored on remount, which the parent last heard as closed.
    onEditingChangeRef.current?.(comment.id, true);
    return () => onEditingChangeRef.current?.(comment.id, false);
  }, [editing, comment.id]);

  const setEditingAndNotify = useCallback(
    (next: boolean) => {
      if (next) editDrafts?.set(comment.id, comment.text);
      else editDrafts?.delete(comment.id);
      editSessionRef.current += 1;
      setEditing(next);
      setSaving(false);
      setSaveError(null);
      onEditingChangeRef.current?.(comment.id, next);
    },
    [comment.id, comment.text, editDrafts],
  );

  // Close only once the edit is saved, so a failed save never loses the typed text.
  const submitEdit = useCallback((text: string) => {
    const session = editSessionRef.current;
    const finish = (ok: boolean) => {
      if (!mountedRef.current) {
        if (!ok) {
          onUnsavedText?.(text);
        } else if (editDrafts?.get(comment.id) === text) {
          // A remounted card restored this edit; it closes once the stored edit is gone.
          editDrafts.delete(comment.id);
          onEditingChangeRef.current?.(comment.id, false);
        }
      } else if (editSessionRef.current !== session) {
        if (!ok) onUnsavedText?.(text);
      } else if (ok) {
        setEditingAndNotify(false);
      } else {
        setSaveError("Couldn't save this edit. Your text is kept; press Add to try again.");
      }
    };
    setSaveError(null);
    const result = onEdit(comment.id, text);
    if (!(result instanceof Promise)) {
      finish(result !== false);
      return;
    }
    setSaving(true);
    void (async () => {
      let ok = false;
      try {
        ok = (await result) !== false;
      } catch { /* a failed save */ }
      if (mountedRef.current && editSessionRef.current === session) setSaving(false);
      finish(ok);
    })();
  }, [comment.id, editDrafts, onEdit, onUnsavedText, setEditingAndNotify]);

  if (editing) {
    return (
      <CommentInput
        initialText={editDrafts?.get(comment.id) ?? comment.text}
        onTextChange={(text) => { editDrafts?.set(comment.id, text); }}
        quotedText={comment.quotedText}
        submitting={saving}
        error={saveError}
        onSubmit={submitEdit}
        onCancel={() => setEditingAndNotify(false)}
      />
    );
  }

  return (
    <div className="mt-2 mb-3 ml-4 border-l-2 border-l-blue-400 bg-blue-950/30 rounded-r-lg p-3 group/comment">
      <div className="flex items-start justify-between gap-2">
        <div className="flex-1 min-w-0">
          {showQuote && comment.quotedText && (
            <blockquote className="mb-2 border-l-2 border-(--color-border-secondary) pl-2 text-xs text-(--color-text-secondary) italic line-clamp-3">
              {comment.quotedText}
            </blockquote>
          )}
          <p className="text-sm text-(--color-text-primary) whitespace-pre-wrap">{comment.text}</p>
        </div>
        {!readOnly && (
          <div className="flex gap-1 shrink-0 opacity-0 group-hover/comment:opacity-100 transition-opacity">
            <button
              onClick={() => setEditingAndNotify(true)}
              className="p-1 rounded hover:bg-(--color-bg-hover) text-(--color-text-tertiary) hover:text-(--color-text-primary)"
              title="Edit"
            >
              <PencilSimpleIcon size={ICON_SIZE.SM} />
            </button>
            <button
              onClick={() => onDelete(comment.id)}
              className="p-1 rounded hover:bg-(--color-bg-hover) text-(--color-text-tertiary) hover:text-(--color-error)"
              title="Delete"
            >
              <TrashIcon size={ICON_SIZE.SM} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
