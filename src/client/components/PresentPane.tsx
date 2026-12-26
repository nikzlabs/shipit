// eslint-disable-next-line no-restricted-imports -- useEffect: unseen badge, keyboard nav, lazy content fetch, view-mode reset, draft cleanup
import { useCallback, useEffect, useRef, useState } from "react";
import { useEventListener } from "../hooks/useEventListener.js";
import {
  ArrowClockwiseIcon,
  CaretLeftIcon,
  CaretRightIcon,
  DownloadSimpleIcon,
  SquaresFourIcon,
  MinusCircleIcon,
} from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { usePresentStore, type Presentation } from "../stores/present-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { slugifyHeading } from "../utils/shipit-link.js";
import { openShipitLinkHref } from "../utils/open-shipit-link.js";
import { PresentGallery } from "./PresentGallery.js";
import { useSessionStore } from "../stores/session-store.js";
import { FileContentView } from "./FileContentView/FileContentView.js";
import { FileReviewFooter } from "./FileContentView/FileReviewFooter.js";
import { FileReviewSendDialog } from "./SendReviewDialog.js";
import { SourceToggle, type ViewMode } from "./FileContentView/SourceToggle.js";
import { useFileReviewControls } from "../hooks/use-file-review-controls.js";
import { kindFromMimeType, supportsSourceToggle } from "../utils/file-content-kind.js";
import { Button } from "./ui/button.js";
import { WithTooltip } from "./ui/tooltip.js";
import { Spinner } from "./Spinner.js";
import type { SendCommentsPayload } from "./FilePreviewModal.js";
import { handleAgentInterfaceRequest } from "../agent-interface-sdk/handle-request.js";
import type { AgentInterfaceProvenance } from "../../server/shared/agent-interface-sdk/protocol.js";

// Module scope so a request still in flight when the pane unmounts (a tab switch) is overtaken by one made after.
const loadSeq = new Map<string, number>();

interface PresentPaneProps {

  isActiveTab: boolean;

  onSendComments?: (payload: SendCommentsPayload) => void;

  onAskAgentReview?: (filePath: string) => void;
  onAgentInterfaceMessage?: (text: string, provenance: AgentInterfaceProvenance) => Promise<void>;
}

export function PresentPane({ isActiveTab, onSendComments, onAskAgentReview, onAgentInterfaceMessage }: PresentPaneProps) {
  const presentations = usePresentStore((s) => s.presentations);
  const activeIndex = usePresentStore((s) => s.activePresentIndex);
  const galleryOpen = usePresentStore((s) => s.galleryOpen);
  const sessionId = useSessionStore((s) => s.sessionId);
  const setActiveIndex = usePresentStore((s) => s.setActiveIndex);
  const setGalleryOpen = usePresentStore((s) => s.setGalleryOpen);
  const markSeen = usePresentStore((s) => s.markSeen);

  // Keyed by artifact, so one artifact's failed fetch is not blamed on the next.
  const [fetchError, setFetchError] = useState<{ presentId: string; message: string } | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>("rendered");
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [refreshingRevision, setRefreshingRevision] = useState<string | null>(null);

  const fetching = useRef<Set<string>>(new Set());
  const agentInterfaceFrameRef = useRef<HTMLIFrameElement | null>(null);

  const linkTarget = usePresentStore((s) => s.linkTarget);

  const contentRef = useRef<HTMLDivElement | null>(null);

  const handledClickRef = useRef<number | null>(null);

  const hasEntries = presentations.length > 0;
  const safeIndex = hasEntries ? Math.max(0, Math.min(activeIndex, presentations.length - 1)) : -1;
  const active = hasEntries ? presentations[safeIndex] : undefined;
  const activePresentId = active?.presentId;
  const activeContent = active?.content;
  const activeCreatedAt = active?.createdAt;

  const activeError = fetchError && fetchError.presentId === activePresentId ? fetchError.message : null;

  const kind = kindFromMimeType(active?.mimeType ?? "", active?.filePath ?? "");
  const agentInterfaceActive = isActiveTab && !galleryOpen && kind === "html" && viewMode === "rendered";

  useEventListener(window, "message", (event) => {
    const iframe = agentInterfaceFrameRef.current;
    if (!iframe?.contentWindow || event.source !== iframe.contentWindow || event.origin !== "null") return;
    const data = event.data as { source?: string; type?: string; href?: unknown } | undefined;
    if (data?.source !== "shipit-preview") return;
    // A pointer the artifact carries in its own markup (req 14), resolved
    // exactly as the same pointer in chat is. Gated on the same "this artifact
    // is the surface the user is looking at" condition as the SDK channel: a
    // frame can post this without a click, so an artifact that is not on screen
    // must not be able to move the user's workspace.
    if (data.type === "link_click") {
      if (agentInterfaceActive) openShipitLinkHref(data.href);
      return;
    }
    if (data.type === "ready") {
      iframe.contentWindow?.postMessage({
        source: "shipit-preview",
        type: "visibility",
        visible: agentInterfaceActive,
      }, "*");
      return;
    }
    if (data.type === "agent_message" && agentInterfaceActive && onAgentInterfaceMessage) {
      void handleAgentInterfaceRequest({
        event,
        iframe,
        expectedOrigin: "null",
        surface: "present",
        dispatch: onAgentInterfaceMessage,
      });
    }
  });

  // eslint-disable-next-line no-restricted-syntax -- synchronize Present visibility into the sandboxed artifact
  useEffect(() => {
    agentInterfaceFrameRef.current?.contentWindow?.postMessage({
      source: "shipit-preview",
      type: "visibility",
      visible: agentInterfaceActive,
    }, "*");
  }, [agentInterfaceActive, activePresentId]);

  const review = useFileReviewControls({
    filePath: active?.filePath ?? "",
    kind,
    content: activeContent ?? null,
    onSendComments,
    onAskAgentReview,
  });

  // eslint-disable-next-line no-restricted-syntax -- intentional unseen-clear on tab focus
  useEffect(() => {
    if (isActiveTab) markSeen();
  }, [isActiveTab, markSeen, activeIndex]);

  // eslint-disable-next-line no-restricted-syntax -- reset toggle on carousel navigation
  useEffect(() => { setViewMode("rendered"); }, [activePresentId]);

  const linkTargetIsActive = !!linkTarget && linkTarget.presentId === activePresentId;
  // eslint-disable-next-line no-restricted-syntax -- an agent-authored pointer overrides the local view mode
  useEffect(() => {
    if (linkTargetIsActive) setViewMode("rendered");
  }, [linkTargetIsActive, linkTarget?.clickId]);

  // eslint-disable-next-line no-restricted-syntax -- scrolls the pane's own DOM once the content is on screen
  useEffect(() => {
    if (!linkTarget || !linkTargetIsActive) return;
    if (handledClickRef.current === linkTarget.clickId) return;

    // Also release the store's target: the ref is empty after a remount and would replay the
    // click. An HTML fragment stays, because dropping it rebuilds the frame and undoes the scroll.
    const done = (keepTarget = false) => {
      handledClickRef.current = linkTarget.clickId;
      if (!keepTarget) usePresentStore.getState().clearLinkTarget(linkTarget.clickId);
    };

    if (activeError) {
      done();
      useUiStore.getState().setToast({
        message: `Could not open ${active?.filePath ?? "that artifact"} — ${activeError}`,
        variant: "error",
      });
      return;
    }
    if (activeContent === undefined) return;

    if (linkTarget.fragment === undefined) {
      done();
      return;
    }

    if (kind !== "markdown") {
      done(kind === "html");
      return;
    }
    done();

    const root = contentRef.current;
    const wanted = slugifyHeading(linkTarget.fragment);
    const headings = root ? [...root.querySelectorAll("h1,h2,h3,h4,h5,h6")] : [];

    const match = headings.find((h) => slugifyHeading(h.textContent ?? "") === wanted);
    if (!match) {
      useUiStore.getState().setToast({
        message: `No heading "${linkTarget.fragment}" in ${active?.filePath ?? "that artifact"}.`,
        variant: "error",
      });
      return;
    }
    match.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [linkTarget, linkTargetIsActive, activeContent, activeError, kind, active?.filePath]);

  // The store re-checks emptiness, so a stale closure cannot drop a real draft.
  const discardOutgoing = review.discardEmptyDraftNow;
  // eslint-disable-next-line no-restricted-syntax -- best-effort draft cleanup on nav/blur/unmount; deps intentionally exclude discardOutgoing
  useEffect(() => {
    if (!isActiveTab) return;
    return () => { discardOutgoing(); };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `discardOutgoing` is captured at effect-setup on purpose so the cleanup targets the OUTGOING file
  }, [activePresentId, isActiveTab]);

  useEventListener(isActiveTab ? window : null, "keydown", (e) => {

    const target = e.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) {
      return;
    }
    if (e.key === "Escape") {
      if (e.defaultPrevented) return;
      if (usePresentStore.getState().galleryOpen) usePresentStore.getState().setGalleryOpen(false);
      return;
    }

    if (usePresentStore.getState().galleryOpen) return;
    if (e.key === "ArrowLeft") {
      const { activePresentIndex } = usePresentStore.getState();
      usePresentStore.getState().setActiveIndex(activePresentIndex - 1);
    } else if (e.key === "ArrowRight") {
      const { activePresentIndex } = usePresentStore.getState();
      usePresentStore.getState().setActiveIndex(activePresentIndex + 1);
    }
  });

  // The server reads the file on every request. Only the newest request for an entry may write, and only while the
  // entry is the revision it asked for: a later Refresh or a re-present (new createdAt) overtakes it.
  const loadContent = useCallback(async (sid: string, p: Presentation): Promise<void> => {
    const { presentId: id, createdAt } = p;
    const seq = (loadSeq.get(id) ?? 0) + 1;
    loadSeq.set(id, seq);
    const current = () => usePresentStore.getState().presentations.find((q) => q.presentId === id);
    const stillNewest = () => loadSeq.get(id) === seq && current()?.createdAt === createdAt;
    try {
      const content = await fetchPresentContent(sid, id);
      if (!stillNewest()) return;
      usePresentStore.getState().setContent(id, content);
      setFetchError((prev) => (prev?.presentId === id ? null : prev));
    } catch (err) {
      if (!stillNewest()) return;
      const message = err instanceof Error ? err.message : String(err);
      if (current()?.content === undefined) {
        setFetchError({ presentId: id, message });
      } else {
        useUiStore.getState().setToast({ message: `Could not refresh ${p.filePath} — ${message}`, variant: "error" });
      }
    }
  }, []);

  // eslint-disable-next-line no-restricted-syntax -- lazy content fetch keyed on the active entry
  useEffect(() => {
    setFetchError(null);
    if (!active || activeContent !== undefined || !sessionId) return;
    const key = `${active.presentId}@${active.createdAt}`;
    if (fetching.current.has(key)) return;
    fetching.current.add(key);
    void loadContent(sessionId, active).finally(() => fetching.current.delete(key));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `active` is identified by its id and revision; its other fields do not change what is fetched
  }, [activePresentId, activeContent, activeCreatedAt, sessionId, loadContent]);

  if (!active) {
    return (
      <div className="absolute inset-0 flex flex-col items-center justify-center text-sm text-(--color-text-tertiary) p-6 text-center">
        <p className="max-w-xs">
          Nothing to present yet. When the agent shows you a chart, diagram, or
          mockup, it will appear here.
        </p>
      </div>
    );
  }

  const onPrev = () => setActiveIndex(safeIndex - 1);
  const onNext = () => setActiveIndex(safeIndex + 1);

  const activeRevision = `${active.presentId}@${active.createdAt}`;
  const onRefresh = async () => {
    if (!sessionId) return;
    const revision = activeRevision;
    setRefreshingRevision(revision);
    await loadContent(sessionId, active);
    setRefreshingRevision((prev) => (prev === revision ? null : prev));
  };
  const refreshing = refreshingRevision === activeRevision;

  const onRemove = async () => {
    if (!sessionId) return;
    const { presentId, filePath, createdAt } = active;
    setRemovingId(presentId);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/present/${presentId}`, { method: "DELETE" });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      // The agent may have presented the file again before this answer arrived.
      const unchanged = usePresentStore.getState().presentations
        .some((p) => p.presentId === presentId && p.createdAt === createdAt);
      if (unchanged && useSessionStore.getState().sessionId === sessionId) usePresentStore.getState().clear(presentId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      useUiStore.getState().setToast({ message: `Could not remove ${filePath} — ${message}`, variant: "error" });
    } finally {
      setRemovingId((prev) => (prev === presentId ? null : prev));
    }
  };

  const showToggle = supportsSourceToggle(kind) && active.content !== undefined;
  const showFooter =
    review.reviewable
    && active.content !== undefined
    && (review.commentCount > 0 || review.history.length > 0);

  return (
    <div className="absolute inset-0 flex flex-col">
      <div className="@container shrink-0">
        <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-(--color-border-primary) bg-(--color-bg-secondary) shrink-0">
          {presentations.length > 1 && (
            <div className="flex items-center gap-1 shrink-0">
              <button
                onClick={onPrev}
                disabled={safeIndex === 0}
                className="inline-flex items-center justify-center w-7 h-7 rounded transition-colors text-(--color-text-secondary) hover:text-(--color-text-primary) hover:bg-(--color-bg-hover) disabled:opacity-30 disabled:cursor-not-allowed"
                aria-label="Previous presentation"
              >
                <CaretLeftIcon size={ICON_SIZE.SM} />
              </button>
              <span className="text-xs text-(--color-text-tertiary) tabular-nums">
                {safeIndex + 1}/{presentations.length}
              </span>
              <button
                onClick={onNext}
                disabled={safeIndex >= presentations.length - 1}
                className="inline-flex items-center justify-center w-7 h-7 rounded transition-colors text-(--color-text-secondary) hover:text-(--color-text-primary) hover:bg-(--color-bg-hover) disabled:opacity-30 disabled:cursor-not-allowed"
                aria-label="Next presentation"
              >
                <CaretRightIcon size={ICON_SIZE.SM} />
              </button>
              {/* Gallery toggle sits beside the carousel — where the eye already
                  is when navigating — rather than off in the right-side actions. */}
              <span className="mx-1 h-5 w-px bg-(--color-border-primary)" aria-hidden />
              <button
                onClick={() => setGalleryOpen(!galleryOpen)}
                className={`inline-flex items-center justify-center w-7 h-7 rounded transition-colors hover:bg-(--color-bg-hover) ${
                  galleryOpen
                    ? "text-(--color-accent) bg-(--color-bg-hover)"
                    : "text-(--color-text-secondary) hover:text-(--color-text-primary)"
                }`}
                aria-label={galleryOpen ? "Close gallery" : "View all presentations"}
                aria-pressed={galleryOpen}
              >
                <SquaresFourIcon size={ICON_SIZE.SM} />
              </button>
            </div>
          )}
          <div className="flex flex-col min-w-24 flex-1">
            <div className="text-sm font-medium text-(--color-text-primary) truncate">
              {active.title ?? basename(active.filePath)}
            </div>
            <div
              className="text-xs text-(--color-text-tertiary) font-mono truncate"
              title={active.filePath}
            >
              {active.filePath}
            </div>
          </div>
          {showToggle && <SourceToggle value={viewMode} onChange={setViewMode} />}
          <Button
            variant="ghost"
            size="md"
            onClick={() => { void onRefresh(); }}
            disabled={!sessionId || refreshing}
            className="shrink-0"
            aria-label="Refresh presentation from disk"
            title="Reload the file from disk"
          >
            {refreshing ? <Spinner size={ICON_SIZE.XS} /> : <ArrowClockwiseIcon size={ICON_SIZE.XS} />}
            <span className="hidden @2xl:inline">Refresh</span>
          </Button>
          <Button
            variant="ghost"
            size="md"
            onClick={() => downloadPresentation(active)}
            disabled={active.content === undefined}
            className="shrink-0"
            aria-label="Download presentation"
            title="Download"
          >
            <DownloadSimpleIcon size={ICON_SIZE.XS} />
            <span className="hidden @2xl:inline">Download</span>
          </Button>
          {!galleryOpen && (
            <WithTooltip label={review.composing ? "Finish your comment first" : "Remove from the Present tab. The file is not deleted."}>
              <Button
                variant="ghost"
                size="md"
                onClick={() => { void onRemove(); }}
                disabled={!sessionId || review.composing || removingId === active.presentId}
                className="shrink-0"
                aria-label="Remove from Present tab"
              >
                <MinusCircleIcon size={ICON_SIZE.XS} />
                <span className="hidden @2xl:inline">Remove</span>
              </Button>
            </WithTooltip>
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 relative bg-(--color-bg-primary)">
        {galleryOpen && presentations.length > 1 ? (
          <PresentGallery
            presentations={presentations}
            activeIndex={safeIndex}
            sessionId={sessionId ?? ""}
            onSelect={(i) => {
              setActiveIndex(i);
              setGalleryOpen(false);
            }}
          />
        ) : (

          <div ref={contentRef} className="absolute inset-0 animate-in fade-in duration-200">
            {activeError ? (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 text-sm text-(--color-text-tertiary) p-6 text-center">
                <p className="max-w-xs">{activeError}</p>
                <p className="max-w-xs text-xs">
                  The artifact may no longer be on disk. Ask the agent to present it again.
                </p>
              </div>
            ) : active.content === undefined ? (
              <div className="absolute inset-0 flex items-center justify-center text-sm text-(--color-text-tertiary)">
                Loading…
              </div>
            ) : (
              <FileContentView
                key={active.presentId}
                filePath={active.filePath}
                content={active.content}
                kind={kind}
                sessionId={sessionId ?? ""}
                viewMode={viewMode}
                reviewable={review.reviewable}
                markdownComments={review.markdownComments}
                codeComments={review.codeComments}
                agentInterfaceFrameRef={kind === "html" ? agentInterfaceFrameRef : undefined}
                shipitLinks
                scrollTo={
                  linkTargetIsActive && kind === "html" ? linkTarget?.fragment : undefined
                }
              />
            )}
          </div>
        )}
      </div>

      {showFooter && (
        <FileReviewFooter
          commentCount={review.commentCount}
          history={review.history}
          canSend={review.canSend}
          composing={review.composing}
          onSend={review.handleSend}
          sendDialog={
            <FileReviewSendDialog controls={review} filePath={active?.filePath ?? ""} />
          }
        />
      )}
    </div>
  );
}

async function fetchPresentContent(sessionId: string, presentId: string): Promise<string> {
  const res = await fetch(`/api/sessions/${sessionId}/present/${presentId}/content`);
  const body = (await res.json().catch(() => ({}))) as { content?: string; error?: string };
  if (!res.ok || typeof body.content !== "string") {
    throw new Error(body.error ?? `Could not load presentation (HTTP ${res.status})`);
  }
  return body.content;
}

function downloadPresentation(p: Presentation): void {
  if (p.content === undefined) return;                                   
  const blob = presentationToBlob(p.content, p.mimeType);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = suggestDownloadName(p.title, p.mimeType);
  document.body.appendChild(a);
  a.click();
  a.remove();

  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function presentationToBlob(content: string, mimeType: string): Blob {
  if (content.startsWith("data:")) {
    return dataUriToBlob(content);
  }
  return new Blob([content], { type: mimeType || "text/plain" });
}

function dataUriToBlob(dataUri: string): Blob {
  const comma = dataUri.indexOf(",");

  if (comma < 0) return new Blob([dataUri], { type: "text/plain" });
  const meta = dataUri.slice("data:".length, comma);                           
  const data = dataUri.slice(comma + 1);
  const mime = meta.split(";")[0] || "application/octet-stream";
  if (/;base64/i.test(meta)) {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(data)], { type: mime });
}

export function suggestDownloadName(title: string | undefined, mimeType: string): string {
  const ext = mimeTypeToExtension(mimeType);
  const base = title
    ? title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    : "presentation";
  return `${base || "presentation"}.${ext}`;
}

function basename(filePath: string): string {
  const segment = filePath.replace(/\/+$/, "").split("/").pop();
  return segment && segment.length > 0 ? segment : filePath;
}

export function mimeTypeToExtension(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  switch (lower) {
    case "text/html":
      return "html";
    case "image/svg+xml":
      return "svg";
    case "text/markdown":
      return "md";
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/gif":
      return "gif";
    default:
      return "txt";
  }
}
