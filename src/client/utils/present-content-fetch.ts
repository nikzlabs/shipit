

import { usePresentStore } from "../stores/present-store.js";

const inFlight = new Map<string, Promise<PresentLoadResult>>();

/** `gone`: the server says that the file is no longer there. `failed` may pass, for example while a session starts. */
export type PresentLoadResult = "loaded" | "gone" | "failed";

export async function loadPresentContent(sessionId: string, presentId: string): Promise<PresentLoadResult> {
  const entry = usePresentStore.getState().presentations.find((p) => p.presentId === presentId);
  if (!entry) return "failed";
  if (entry.content !== undefined) return "loaded";
  const key = `${sessionId}:${presentId}@${entry.createdAt}`;
  const running = inFlight.get(key);
  if (running) return running;
  const request = fetchContent(sessionId, presentId, entry.createdAt).finally(() => inFlight.delete(key));
  inFlight.set(key, request);
  return request;
}

async function fetchContent(sessionId: string, presentId: string, createdAt: string): Promise<PresentLoadResult> {
  try {
    const res = await fetch(`/api/sessions/${sessionId}/present/${presentId}/content`);
    const body = (await res.json().catch(() => ({}))) as { content?: string; code?: string };
    // A re-present during the request made a newer revision, and a refresh in the Present tab newer content.
    const current = usePresentStore.getState().presentations.find((p) => p.presentId === presentId);
    if (current?.createdAt !== createdAt) return "failed";
    if (current.content !== undefined) return "loaded";
    if (res.ok && typeof body.content === "string") {
      usePresentStore.getState().setContent(presentId, body.content);
      return "loaded";
    }
    return body.code === "artifact_gone" ? "gone" : "failed";
  } catch {
    return "failed";
  }
}
