import { create } from "zustand";
import type { TrackerId, TrackerIssue } from "../../server/shared/types.js";
import { useSessionStore } from "./session-store.js";
import { useUiStore } from "./ui-store.js";

// docs/349-start-session-assigns-issue

/** A tracker that does not answer must not hold back a start or an archive. */
const CHECK_TIMEOUT_MS = 8_000;
const GIVE_BACK_TIMEOUT_MS = 30_000;

export interface OpenIssueClaim {
  sessionId: string;
  identifier: string;
  title: string;
}

interface IssueClaimStore {
  /** The issue whose Start button waits for the tracker's answer. */
  checkingIssueId: string | null;
  startPrompt: { identifier: string; assignees: string[]; answer: (start: boolean) => void } | null;
  giveBackPrompt: { claims: OpenIssueClaim[]; answer: (archive: boolean) => void } | null;
}

export const useIssueClaimStore = create<IssueClaimStore>(() => ({
  checkingIssueId: null,
  startPrompt: null,
  giveBackPrompt: null,
}));

async function readJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { headers: { Accept: "application/json" }, ...init });
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body;
}

/** False when the user chose not to start on an issue that somebody else has. */
export async function confirmIssueStart(tracker: TrackerId, issue: TrackerIssue): Promise<boolean> {
  if (useIssueClaimStore.getState().checkingIssueId) return false;
  useIssueClaimStore.setState({ checkingIssueId: issue.id });
  let assignees: string[];
  try {
    const params = new URLSearchParams({ tracker, id: issue.id });
    const sessionId = useSessionStore.getState().sessionId;
    if (sessionId) params.set("sessionId", sessionId);
    ({ assignees } = await readJson<{ assignees: string[] }>(`/api/issue/other-assignees?${params.toString()}`, {
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    }));
  } catch {
    useUiStore.getState().setToast({
      message: `Could not check whether somebody else has ${issue.identifier}.`,
      variant: "error",
    });
    return true;
  } finally {
    useIssueClaimStore.setState({ checkingIssueId: null });
  }
  if (assignees.length === 0) return true;
  return new Promise((resolve) => {
    useIssueClaimStore.setState({
      startPrompt: {
        identifier: issue.identifier,
        assignees,
        answer: (start) => {
          useIssueClaimStore.setState({ startPrompt: null });
          resolve(start);
        },
      },
    });
  });
}

let archiveQueue: Promise<void> = Promise.resolve();

/**
 * Archives after the offer to give back what the session took; the user can cancel there. One at a
 * time, archive included: an offer depends on which other sessions still work on the issue.
 */
export async function archiveWithOffer(sessionId: string, archive: () => Promise<void>): Promise<void> {
  const previous = archiveQueue;
  let release!: () => void;
  archiveQueue = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    if (await askBeforeArchive(sessionId)) await archive();
  } finally {
    release();
  }
}

/** False when the user cancelled the archive. */
async function askBeforeArchive(sessionId: string): Promise<boolean> {
  let claims: OpenIssueClaim[];
  try {
    ({ claims } = await readJson<{ claims: OpenIssueClaim[] }>(`/api/sessions/${sessionId}/issue-claims`, {
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    }));
  } catch {
    useUiStore.getState().setToast({
      message: "Archived without checking the session's issue: the tracker did not answer. You may still be assigned to it.",
      variant: "error",
      duration: 10_000,
    });
    return true;
  }
  if (claims.length === 0) return true;
  return new Promise((resolve) => {
    useIssueClaimStore.setState({
      giveBackPrompt: {
        claims,
        answer: (archive) => {
          useIssueClaimStore.setState({ giveBackPrompt: null });
          resolve(archive);
        },
      },
    });
  });
}

export async function giveBackIssue(sessionId: string): Promise<{ message: string }> {
  const signal = AbortSignal.timeout(GIVE_BACK_TIMEOUT_MS);
  try {
    return await readJson(`/api/sessions/${sessionId}/give-back-issue`, { method: "POST", signal });
  } catch (err) {
    if (signal.aborted) throw new Error("the tracker is slow, so it can still happen later.", { cause: err });
    throw err;
  }
}
