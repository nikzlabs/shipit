import type { ChildProcess } from "node:child_process";

/**
 * Codex lets one process write a thread, and a stopped process keeps the thread until it exits:
 * about 2 s after SIGTERM when it has MCP servers (measured on 0.177.4). A `thread/resume` before
 * that fails with "already has an active writer".
 */
const exits = new Map<string, Promise<void>>();

/**
 * Only for an exit that cannot be seen: `killProcessTree` sends SIGKILL after 5 s. Codex then
 * answers the resume itself, and refuses it if the thread still has a writer.
 */
export const THREAD_EXIT_WAIT_MS = 15_000;

/** Call when `proc` is told to stop. */
export function noteThreadExiting(threadId: string, proc: ChildProcess): void {
  if (proc.pid === undefined || (proc.exitCode ?? proc.signalCode ?? null) !== null) return;
  const before = exits.get(threadId);
  const exited = new Promise<void>((resolve) => { proc.once("exit", () => { resolve(); }); });
  const all = bothExited(before, exited);
  exits.set(threadId, all);
  void forgetAfterExit(threadId, all);
}

async function bothExited(before: Promise<void> | undefined, exited: Promise<void>): Promise<void> {
  await before;
  await exited;
}

async function forgetAfterExit(threadId: string, exit: Promise<void>): Promise<void> {
  await exit;
  if (exits.get(threadId) === exit) exits.delete(threadId);
}

/** Resolves at once when no process that ShipIt stopped still has the thread. */
export async function waitForThreadExit(threadId: string): Promise<void> {
  const exit = exits.get(threadId);
  if (!exit) return;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      if (exits.get(threadId) === exit) exits.delete(threadId);
      resolve();
    }, THREAD_EXIT_WAIT_MS);
  });
  try {
    await Promise.race([exit, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
