import type { PresentStateEntry } from "../../server/shared/types/ws-server-messages.js";

type ListChange = (list: PresentStateEntry[]) => PresentStateEntry[];

const collectors = new Set<{ sessionId: string; changes: ListChange[] }>();

/** For changes the socket brings; a late HTTP answer can be older than the history response. */
export function recordPresentChange(sessionId: string, change: ListChange): void {
  for (const collector of collectors) {
    if (collector.sessionId === sessionId) collector.changes.push(change);
  }
}

/** Keeps the changes that arrive while a history request is in flight, because its response can be older. */
export function collectPresentChanges(sessionId: string) {
  const collector = { sessionId, changes: [] as ListChange[] };
  collectors.add(collector);
  return {
    stop: () => { collectors.delete(collector); },
    applyTo: (list: PresentStateEntry[]) => collector.changes.reduce((acc, change) => change(acc), list),
  };
}

/** After a disconnect a later change may be missed, so neither the recorded changes nor queued ones may count. */
export function forgetPresentChanges(): void {
  for (const collector of collectors) collector.changes = [];
  collectors.clear();
}

export function withPresented(list: PresentStateEntry[], entry: PresentStateEntry): PresentStateEntry[] {
  const prior = list.find((p) => p.presentId === entry.presentId);
  if (!prior) return [...list, entry];
  return entry.createdAt < prior.createdAt ? list : list.map((p) => (p === prior ? entry : p));
}
