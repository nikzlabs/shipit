/**
 * The click action behind an agent-authored pointer (docs/258).
 *
 * **Resolve first, then reveal.** Every failure is decided before the user's
 * panel is touched, so a malformed pointer or a missing artifact cannot replace
 * whatever they were looking at and *then* apologise in a toast. The one thing
 * that reveals before it is finished is a stopped service (req 12) — that is
 * actionable, and revealing first is how the user watches it boot instead of
 * sitting through a blank pause.
 *
 * **Failure reporting is best effort (req 10).** What is here is the set of
 * failures ShipIt can determine locally; each names the missing thing, because
 * "couldn't open that" gives the user nothing to act on. A pointer that appears
 * to open is treated as having opened — a route that loads the app's own "not
 * found" screen is indistinguishable from one that worked, and telling them
 * apart would need a correlated request/result protocol built to preserve a
 * phrase.
 */

import { usePreviewStore } from "../stores/preview-store.js";
import { usePresentStore } from "../stores/present-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { revealWorkspaceTab } from "./reveal-workspace-tab.js";
import { parseShipitLink, type ShipitLink } from "./shipit-link.js";

let clickCounter = 0;

export function nextShipitLinkClickId(): number {
  return ++clickCounter;
}

function reportUnopenable(message: string): void {
  useUiStore.getState().setToast({ message, variant: "error" });
}

/**
 * Open the destination an agent-authored pointer names. Safe to call for every
 * outcome including `invalid` — a pointer always accepts a click, and one that
 * cannot be opened says why rather than doing nothing.
 */
export function openShipitLink(link: ShipitLink, owningSession?: string | null): void {
  // A transcript's pointer acts only while its own session is active.
  if (owningSession && owningSession !== useSessionStore.getState().sessionId) return;

  // Every click, also one that fails, replaces a session lookup that is still running.
  const clickId = nextShipitLinkClickId();

  if (link.kind === "invalid") {
    reportUnopenable(`That link can't be opened — ${link.reason}.`);
    return;
  }
  if (link.kind === "session") void openSessionLink(link.sessionId, clickId);
  else if (link.kind === "present") openPresentLink(link);
  else openPreviewLink(link);
}

/**
 * Open a pointer that arrived as a raw href rather than as a parsed markdown
 * link — the click a presented artifact reports out of its own markup (req 14).
 *
 * An href that is not a ShipIt scheme at all is **ignored**, not reported: the
 * artifact's own `<a href="https://…">` and `#anchor` links are its business,
 * and the interceptor only forwards the schemes. A scheme that matches and then
 * fails the parser still gets the req 10 toast, exactly as it does in chat.
 *
 * A session link is ignored too: a frame's script can report a click that nobody made, and
 * that must not take the user to another session.
 */
export function openShipitLinkHref(href: unknown, owningSession?: string | null): void {
  if (typeof href !== "string") return;
  const link = parseShipitLink(href);
  if (!link || link.kind === "session") return;
  openShipitLink(link, owningSession);
}

/**
 * The sidebar's list is capped and leaves out finished sessions, so a session that is not in it
 * is looked up in the full list before the link is called dead.
 */
async function openSessionLink(targetId: string, clickId: number): Promise<void> {
  const { sessions, sessionId: from } = useSessionStore.getState();
  let row = sessions.find((s) => s.id === targetId);
  if (!row) {
    // Watched rather than compared afterwards, so leaving and coming back also drops the click.
    let left = false;
    const unwatch = useSessionStore.subscribe((s) => { if (s.sessionId !== from) left = true; });
    const superseded = () => left || clickId !== clickCounter;
    try {
      row = (await useSessionStore.getState().fetchAllSessions()).find((s) => s.id === targetId);
    } catch (err) {
      console.error("[session-link] loading all sessions failed:", err);
      if (superseded()) return;
      reportUnopenable("That session can't be opened — ShipIt could not load the session list. Try again.");
      return;
    } finally {
      unwatch();
    }
    if (superseded()) return;
  }

  if (!row) {
    reportUnopenable("That link can't be opened — ShipIt has no session with that id.");
    return;
  }
  if (row.archived || row.userArchived) {
    reportUnopenable(`"${row.title}" is archived. Restore it from All sessions to open it.`);
    return;
  }
  useUiStore.getState().setSessionLinkTarget(targetId);
}

function openPresentLink(link: Extract<ShipitLink, { kind: "present" }>): void {
  const present = usePresentStore.getState();
  const entry = present.focusByPath(link.filePath);
  if (!entry) {
    reportUnopenable(`Nothing has been presented from ${link.filePath}.`);
    return;
  }

  revealWorkspaceTab("present");
  present.setLinkTarget({
    presentId: entry.presentId,
    ...(link.fragment !== undefined ? { fragment: link.fragment } : {}),
    clickId: nextShipitLinkClickId(),
  });
}

function openPreviewLink(link: Extract<ShipitLink, { kind: "preview" }>): void {
  const sessionId = useSessionStore.getState().sessionId;
  if (!sessionId) {
    reportUnopenable("That link can't be opened — no session is open.");
    return;
  }

  const preview = usePreviewStore.getState();
  // Exact match only, never a prefix.
  const service = preview.services.find((s) => s.name === link.service);
  if (!service) {
    reportUnopenable(`This project declares no service named "${link.service}".`);
    return;
  }

  if (!service.port) {
    reportUnopenable(`Service "${link.service}" has no port to preview.`);
    return;
  }

  revealWorkspaceTab("preview");
  preview.setPreviewLinkIntent({
    sessionId,
    service: service.name,
    port: service.port,
    slotKey: `${sessionId}:${service.port}`,
    targetPath: link.target,
    clickId: nextShipitLinkClickId(),
    startedAt: Date.now(),
  });

  // Select the port of a running service now; `usePreviewLinkIntent` selects a stopped one when
  // it starts.
  if (service.status === "running") preview.setSelectedPort(service.port);
}
