/**
 * Drag to reorder a credential fallback list (docs/252-custom-models req 21). Native drag events: the
 * lists are two to four short rows.
 *
 * **The reorder endpoint takes the complete set** and rejects a partial one
 * (`reorderCredentialRoutes`), so this hands back the whole order rather than a
 * "move this one" verb. A caller whose list predates a credential added in
 * another tab therefore fails visibly instead of silently demoting that
 * credential to the end.
 */

import { useState, type DragEvent, type HTMLAttributes } from "react";

export interface RowDragProps {

  container: HTMLAttributes<HTMLElement>;

  handle: HTMLAttributes<HTMLElement> & { draggable: true };
  isDragging: boolean;
  isOver: boolean;
}

export function useRowDrag(
  ids: string[],
  onReorder: (next: string[]) => void,
  disabled = false,
): (id: string) => RowDragProps | undefined {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);

  const drop = (targetId: string): void => {
    const from = ids.indexOf(draggingId ?? "");
    const to = ids.indexOf(targetId);
    setDraggingId(null);
    setOverId(null);
    if (from < 0 || to < 0 || from === to) return;
    const next = [...ids];
    next.splice(to, 0, ...next.splice(from, 1));
    onReorder(next);
  };

  return (id: string): RowDragProps | undefined => {

    if (ids.length < 2 || disabled) return undefined;
    return {
      container: {
        onDragOver: (event: DragEvent) => {
          if (draggingId === null) return;

          event.preventDefault();
          if (overId !== id) setOverId(id);
        },
        onDragLeave: () => { if (overId === id) setOverId(null); },
        onDrop: (event: DragEvent) => { event.preventDefault(); drop(id); },
      },
      handle: {
        draggable: true,
        onDragStart: (event: DragEvent) => {
          setDraggingId(id);

          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", id);
        },
        onDragEnd: () => { setDraggingId(null); setOverId(null); },
      },
      isDragging: draggingId === id,
      isOver: overId === id && draggingId !== null && draggingId !== id,
    };
  };
}
