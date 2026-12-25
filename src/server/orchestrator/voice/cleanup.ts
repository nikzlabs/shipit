import { buildCleanupPrompt } from "./cleanup-prompt.js";

/**
 * How long a user will watch the mic button's "cleaning" state before raw text
 * is the better answer — a property of their patience, not of whatever runs the
 * work, which is why both executions share it (docs/299-direct-provider-calls
 * req 9).
 */
export const CLEANUP_TIMEOUT_MS = 15_000;

const MAX_LENGTH_RATIO = 2;
const PREAMBLE_PATTERNS = [
  /^here(?:'s| is)\b/i,
  /^the cleaned\b/i,
  /^cleaned (?:message|transcript|version)\b/i,
  /^sure[,!]/i,
];

export type CleanupErrorCode =
  | "no-provider"
  | "timeout"
  | "provider-error"
  | "empty-output"
  | "too-long"
  | "preamble";

interface CleanupResult {
  text: string;
  cleanupErrorCode?: CleanupErrorCode;
}

export interface CleanupRequest {
  prompt: string;
  signal: AbortSignal;
}

/**
 * How one cleanup prompt is run, resolved from the background-work choice
 * (docs/299-direct-provider-calls req 5). Aborting the signal must *cancel*
 * the run, not merely stop waiting for it — a harness left running would hold a
 * spawn home and keep spending.
 */
export interface CleanupRunner {
  deadlineMs: number;
  run(req: CleanupRequest): Promise<string>;
}

/** A cleaned transcript is the same message tidied, so its ceiling follows the transcript. */
export function acceptableCleanupLength(raw: string): number {
  return Math.max(40, raw.length * MAX_LENGTH_RATIO);
}

/** An opening the speaker said themselves ("Here's what I want:") is their wording, not a preamble. */
function hasPreamble(raw: string, cleaned: string): boolean {
  const spoken = raw.toLowerCase();
  return PREAMBLE_PATTERNS.some((p) => {
    const opening = p.exec(cleaned)?.[0].replace(/[,!]$/, "").toLowerCase();
    return opening !== undefined && !spoken.includes(opening);
  });
}

function isSane(raw: string, cleaned: string): CleanupErrorCode | null {
  if (!cleaned) return "empty-output";
  if (cleaned.length > acceptableCleanupLength(raw)) return "too-long";
  if (hasPreamble(raw, cleaned)) return "preamble";
  return null;
}

/**
 * Enforces the deadline here by racing the run, because a timeout passed downstream does not bound it
 * (docs/299-direct-provider-calls req 9). At the deadline it signals the run to cancel and returns the
 * raw transcript without waiting for the run.
 */
export async function cleanTranscript(
  raw: string,
  runner: CleanupRunner | null,
): Promise<CleanupResult> {
  if (!runner) {
    return { text: raw, cleanupErrorCode: "no-provider" };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("deadline");
    }, runner.deadlineMs);
  });
  try {
    // Settling the run into a value before the race is what keeps a rejection
    // arriving after the deadline from going unhandled.
    const outcome = await Promise.race([
      // eslint-disable-next-line no-restricted-syntax -- the two-arg form is the point: await would abandon a rejection arriving after the deadline
      runner.run({
        prompt: buildCleanupPrompt(raw),
        signal: controller.signal,
      }).then(
        (text) => ({ kind: "text" as const, text }),
        (err: unknown) => ({ kind: "error" as const, err }),
      ),
      deadline,
    ]);
    if (outcome === "deadline") return { text: raw, cleanupErrorCode: "timeout" };
    if (outcome.kind === "error") {
      const aborted = outcome.err instanceof Error && outcome.err.name === "AbortError";
      return { text: raw, cleanupErrorCode: aborted ? "timeout" : "provider-error" };
    }
    const cleaned = outcome.text.trim();
    const problem = isSane(raw, cleaned);
    if (problem) {
      return { text: raw, cleanupErrorCode: problem };
    }
    return { text: cleaned };
  } finally {
    clearTimeout(timer);
  }
}
