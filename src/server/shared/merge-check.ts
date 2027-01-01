/** docs/362-merge-check-command — checkout, install and command together. */
export const MERGE_CHECK_TIMEOUT_MS = 30 * 60_000;

export interface MergeCheckRequest {
  /** Relative to the session's workspace; empty for the workspace itself. */
  repoSubdir: string;
  commit: string;
  command: string;
  /** `agent.install`, from the same file as the command. */
  install: string[];
}

export type MergeCheckResult =
  | { ok: true }
  | {
    ok: false;
    /** Completes "the check command …" in a refusal. */
    reason: string;
    /** The end of the output, without terminal codes. */
    output: string;
  };

type MergeSection = { kind: "none" } | { kind: "command"; command: string } | { kind: "invalid"; reason: string };

/** The one reading of `merge.check`, for the gate and for the warnings of the config parser. */
export function parseMergeSection(raw: unknown): MergeSection {
  if (raw === undefined || raw === null) return { kind: "none" };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { kind: "invalid", reason: "`merge` must be a mapping with `check`" };
  }
  const unknown = Object.keys(raw).find((key) => key !== "check");
  if (unknown !== undefined) return { kind: "invalid", reason: `unknown key \`merge.${unknown}\`` };
  if (!("check" in raw)) return { kind: "none" };
  const { check } = raw;
  if (typeof check !== "string" || !check.trim()) {
    return { kind: "invalid", reason: "`merge.check` must be one command, as a non-empty string" };
  }
  return { kind: "command", command: check.trim() };
}

/** Gives up the wait when the signal aborts. The work itself goes on when it takes no signal. */
export async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => { reject(new Error("it was stopped, or did not end in time")); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
