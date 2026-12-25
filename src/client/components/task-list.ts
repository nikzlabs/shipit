/**
 * Rebuilds the agent's to-do list from the transcript's tool calls.
 *
 * The CLI's task tools are incremental (see `shared/task-list-tools.ts`): a
 * `TaskCreate` adds one task, a `TaskUpdate` patches one task by id. No single
 * call carries the list, so the panel's contents are FOLDED out of the whole
 * call sequence, in order, on every render.
 *
 * Derived, never stored — same reasoning as the `TodoWrite` scan it replaces
 * (docs/045): the calls are already in `messages`, which survives a history
 * load, a fork, a thread switch and a session resume. A store holding the
 * folded list would be a second copy to keep in sync with them.
 *
 * The fold is pure and total: the same `messages` always give the same list, so
 * a task created mid-turn (its id not yet known) settles onto its real id as
 * soon as the result lands, with no state to migrate.
 */

import { isTaskListTool } from "../../server/shared/task-list-tools.js";
import type { ChatMessage, ToolResultBlock, ToolUseBlock } from "./MessageList.js";

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface TaskItem {

  id: string;
  subject: string;

  activeForm?: string;
  status: TaskStatus;
}

interface TaskListState {
  tasks: TaskItem[];
  /**
   * Index of the message holding the last call that CHANGED the list — where
   * the panel is drawn. Read-only calls (`TaskList`, `TaskGet`) never move it,
   * so checking the list doesn't drag the panel down the transcript.
   */
  anchorIndex: number;
}

const CREATED_TASK_ID = /\btask #([a-z0-9_.-]+)\b/i;

export function foldTaskList(messages: ChatMessage[]): TaskListState | null {

  const resultsByToolUseId = new Map<string, ToolResultBlock>();
  for (const msg of messages) {
    for (const result of msg.toolResults ?? []) {
      resultsByToolUseId.set(result.toolUseId, result);
    }
  }

  const tasks = new Map<string, TaskItem>();
  let anchorIndex = -1;

  for (let i = 0; i < messages.length; i++) {
    for (const tool of messages[i].toolUse ?? []) {
      if (!isTaskListTool(tool.name)) continue;
      const result = resultsByToolUseId.get(tool.id);

      if (result?.isError) continue;
      if (applyTaskCall(tasks, tool, result)) anchorIndex = i;
    }
  }

  if (anchorIndex < 0) return null;
  return { tasks: [...tasks.values()], anchorIndex };
}

function applyTaskCall(
  tasks: Map<string, TaskItem>,
  tool: ToolUseBlock,
  result: ToolResultBlock | undefined,
): boolean {
  const input = tool.input;

  if (tool.name === "TodoWrite") {
    if (!Array.isArray(input.todos)) return false;
    const merge = input.merge === true;
    if (!merge) tasks.clear();
    let changed = !merge;
    input.todos.forEach((entry, n) => {
      const todo = entry as Record<string, unknown>;
      const id = text(todo?.id) ?? `todo-${n}`;
      const existing = tasks.get(id);
      // A patch without `content` for a row we never saw (compacted away) has no subject: skip it.
      const subject = text(todo?.content) ?? existing?.subject;
      if (subject === undefined) return;
      tasks.set(id, {
        id,
        subject,
        ...activeFormOf(todo?.activeForm ?? existing?.activeForm),
        status: statusOf(todo?.status) ?? existing?.status ?? "pending",
      });
      changed = true;
    });
    return changed;
  }

  if (tool.name === "TaskCreate") {
    const subject = text(input.subject);

    if (!subject) return false;
    const id = createdTaskId(result?.content) ?? `pending-${tool.id}`;
    tasks.set(id, {
      id,
      subject,
      ...activeFormOf(input.activeForm),
      status: "pending",
    });
    return true;
  }

  if (tool.name === "TaskUpdate") {
    const id = text(input.taskId);
    if (!id) return false;
    if (input.status === "deleted") return tasks.delete(id);

    const existing = tasks.get(id);
    // The create may be gone from a compacted transcript: adopt the update if it names the
    // task.
    const subject = text(input.subject) ?? existing?.subject;
    if (!subject) return false;

    const next: TaskItem = {
      id,
      subject,
      ...activeFormOf(input.activeForm ?? existing?.activeForm),
      status: statusOf(input.status) ?? existing?.status ?? "pending",
    };

    if (existing && same(existing, next)) return false;
    tasks.set(id, next);
    return true;
  }

  return false;
}

function same(a: TaskItem, b: TaskItem): boolean {
  return a.subject === b.subject && a.activeForm === b.activeForm && a.status === b.status;
}

function createdTaskId(resultContent: string | undefined): string | null {
  if (!resultContent) return null;
  const match = CREATED_TASK_ID.exec(resultContent);
  return match ? match[1] : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function activeFormOf(value: unknown): { activeForm?: string } {
  const form = text(value);
  return form ? { activeForm: form } : {};
}

function statusOf(value: unknown): TaskStatus | undefined {
  return value === "pending" || value === "in_progress" || value === "completed"
    ? value
    : undefined;
}
