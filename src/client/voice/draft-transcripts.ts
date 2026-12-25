import { getSavedDraftMessage, saveDraftMessage } from "../utils/local-storage.js";
import { spliceTranscript } from "./insert-transcript.js";

/** Which draft a recording was made in, and when it started. */
export interface TranscriptOrigin {
  draftKey?: string;
  at: number;
}

type InsertTranscript = (transcript: string) => void;

// Module state, because a transcript can arrive after the composer it was recorded in unmounted.
const composers = new Map<string, InsertTranscript>();
const promotions: { from: string; to: string; at: number }[] = [];
let clock = 0;

export function transcriptOrigin(draftKey: string | undefined): TranscriptOrigin {
  return { ...(draftKey !== undefined ? { draftKey } : {}), at: ++clock };
}

export function newSessionDraftKey(repoSlug: string): string {
  return `new:${repoSlug}`;
}

/** A new-session draft became a session. Recordings made earlier follow it; the key is then free for another draft. */
export function promoteDraft(from: string, to: string): void {
  promotions.push({ from, to, at: ++clock });
}

export function draftKeyOf(origin: TranscriptOrigin): string | undefined {
  return promotions.find((p) => p.from === origin.draftKey && p.at > origin.at)?.to ?? origin.draftKey;
}

export function registerComposer(draftKey: string, insert: InsertTranscript): () => void {
  composers.set(draftKey, insert);
  return () => { if (composers.get(draftKey) === insert) composers.delete(draftKey); };
}

/** A mounted composer owns its draft and would overwrite a change made only in storage. */
export function deliverTranscript(transcript: string, origin: TranscriptOrigin): void {
  const key = draftKeyOf(origin);
  if (key === undefined) return;
  const insert = composers.get(key);
  if (insert) {
    insert(transcript);
    return;
  }
  const value = getSavedDraftMessage(key) ?? "";
  saveDraftMessage(key, spliceTranscript({ value, transcript }).value);
}
