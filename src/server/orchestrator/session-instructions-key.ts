import { createHash } from "node:crypto";

/** docs/360-session-instructions — identifies a session's instructions; undefined when it has none. */
export function sessionInstructionsKey(text: string | undefined): string | undefined {
  return text ? createHash("sha256").update(text).digest("hex").slice(0, 16) : undefined;
}

// A resident process holds the system prompt it was spawned with, so a change must retire it.
// Marked only when set, so a process of a session without instructions is kept.
export function withSessionInstructions(identity: string | undefined, key: string | undefined): string | undefined {
  return identity !== undefined && key !== undefined ? `${identity}|instructions=${key}` : identity;
}
