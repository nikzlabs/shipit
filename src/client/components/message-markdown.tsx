import { useMemo, memo, createContext, useContext } from "react";
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import type { Element as HastElement, Text as HastText } from "hast";
import { CopyButton } from "./ui/copy-button.js";
import { ICON_SIZE } from "../design-tokens.js";
import type { MessageSegment } from "./MessageList.js";
import type { OpenIssueRef } from "../stores/issues-store.js";
import { parseRepoFileLink, resolveDocumentRelativePath } from "../utils/repo-file-link.js";
import { parseTrackerIssueLink } from "../utils/tracker-link.js";
import { highlightCached } from "../utils/highlight-cache.js";
import { remarkLinkifyPaths } from "../utils/linkify-paths.js";
import { remarkLinkifyIssues, ISSUE_LINK_SCHEME } from "../utils/linkify-issues.js";
import { parseShipitLink, isShipitLinkHref, type ShipitLink } from "../utils/shipit-link.js";
import { openShipitLink } from "../utils/open-shipit-link.js";
import { findAnchorTarget } from "../utils/heading-anchor.js";
import { useFileStore } from "../stores/file-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { toTrackerDestinations, useIssuesStore } from "../stores/issues-store.js";
import { resolveIssueRef } from "../../server/shared/issue-ref-resolution.js";
import { useUiStore } from "../stores/ui-store.js";

function openIssueInPanel(ref: OpenIssueRef): void {
  useUiStore.getState().setRightTab("issues");
  useUiStore.getState().setMobilePanel("preview");
  void useIssuesStore.getState().openIssue(ref);
}

/**
 * An inline issue badge for a bare reference the agent mentioned in prose —
 * a bare key (`SHI-43`) or a docs/248 name form (`roadmap#SHI-319`,
 * `planning#57`) — produced by `remarkLinkifyIssues`, which wraps the whole
 * token in a sentinel `shipit-issue:TOKEN` link. Clicking opens the issue in the
 * inline Issues viewer via {@link openIssueInPanel}.
 *
 * **The gate lives here, not in the parse**, and it is the *shared* resolver
 * (`resolveIssueRef`) over the repository's declared destinations — the same one
 * the markdown-href branch, the doc `issue:` chips and the `shipit issue` shim
 * use. A reference-shaped token collides with everyday prose (`GPT-4`, `UTF-8`,
 * `PR#3`), so resolution is what decides an issue from noise, and routing it
 * through the shared implementation is what keeps docs/248-declared-issue-trackers req 11's two
 * fail-closed rules in one place: a token naming **no** declared destination and
 * a token matching **more than one** both render as their raw text — never as a
 * badge pointing at a guess.
 *
 * The tracker must also be **connected**: a badge has no external escape hatch
 * (unlike the href branch, which falls back to a new tab), so a click on a
 * declared-but-unconfigured tracker would open the panel onto an error. Not
 * connected → plain text, same as undeclared.
 *
 * It subscribes to `trackers`, whose identity is stable, so links resolve when trackers load
 * without re-parsing markdown.
 *
 * Styling keeps the badge within the surrounding line box — `text-[0.85em]`
 * with `leading-none` and only horizontal padding — so it reads as a pill
 * without growing the line height (an explicit requirement: badges must not
 * push prose lines apart).
 */
function IssueBadge({ token, children }: { token: string; children?: React.ReactNode }) {
  const trackers = useIssuesStore((s) => s.trackers);
  const target = useMemo(() => {
    const resolution = resolveIssueRef(token, toTrackerDestinations(trackers));
    if (!resolution.ok) return null;
    const ref = resolution.ref;
    if (!trackers.find((t) => t.id === ref.tracker)?.configured) return null;
    return ref;
  }, [token, trackers]);

  if (!target) return <>{children}</>;

  return (
    <button
      type="button"
      title={`Open ${target.identifier}`}
      onClick={() =>
        openIssueInPanel({
          tracker: target.tracker,
          id: target.issueId,

          identifier: target.identifier,
          ...(target.url ? { url: target.url } : {}),
        })
      }
      className="inline-flex items-center align-middle rounded px-1 text-[0.85em] font-mono font-medium leading-none border border-(--color-accent)/30 bg-(--color-accent)/10 text-(--color-accent) hover:bg-(--color-accent)/20 transition-colors cursor-pointer"
    >
      {token}
    </button>
  );
}

/**
 * The session the surrounding transcript belongs to, for agent-authored
 * pointers (docs/258). `null` outside a transcript, which means "unscoped".
 *
 * It exists because `MessageList` renders a `useDeferredValue` of the messages:
 * during a session switch React can keep painting the OUTGOING session's
 * transcript for a frame or more after the stores have moved to the incoming
 * one. A click in that window would resolve against the new session's services
 * and could start a same-named service in a session the user never pointed at.
 * The provider carries the id that belongs to the messages actually on screen,
 * so the click can refuse.
 *
 * Context rather than a prop: `MarkdownContent`'s memo assumes stable
 * module-level component maps, and threading a session id through them would
 * mean rebuilding one per session. Context reaches consumers inside a memoised
 * subtree without re-parsing any markdown.
 */
const ShipitPointerSessionContext = createContext<string | null>(null);

export const ShipitPointerSessionProvider = ShipitPointerSessionContext.Provider;

/**
 * The session a pointer on screen belongs to, for a surface that resolves an
 * href itself rather than through {@link ShipitPointer} — a presented artifact
 * reporting a click out of its own frame (req 14). `null` means unscoped.
 */
export function useShipitPointerSession(): string | null {
  return useContext(ShipitPointerSessionContext);
}

/**
 * The path of the markdown file being rendered, so a relative link in it opens
 * the file next to it rather than one at the repo root. `null` outside a
 * file (chat, PR bodies), where links stay repo-root relative. Context for the
 * same memo reason as {@link ShipitPointerSessionContext}.
 */
const MarkdownDocumentPathContext = createContext<string | null>(null);

export const MarkdownDocumentPathProvider = MarkdownDocumentPathContext.Provider;

/**
 * An agent-authored pointer into the user's own app or a presented artifact
 * (docs/258). All three forms — inline link, badge, block button — parse,
 * resolve and click **identically**; the form the agent picked selects styling
 * and nothing else, so this is presentation only.
 *
 * None of them carries a real `href`. A custom-protocol href would put
 * `shipit-present:…` in the status bar on hover and hand it to the OS protocol
 * handler on middle-click or "open in new tab" — the same reason the repo-file
 * branch drops its href. `role="button"` + `tabIndex` restore the keyboard
 * affordance that removing it takes away.
 *
 * A pointer that cannot be opened still renders and still accepts a click: it
 * explains itself in a toast (req 10). That is deliberately unlike `IssueBadge`,
 * which degrades to plain text — issue references are pattern-matched out of
 * ordinary prose and may not be references at all, whereas the agent wrote this
 * pointer on purpose, so hiding it would misreport intent as a rendering choice.
 */
function ShipitPointer({ link, title, children }: {
  link: ShipitLink;
  title?: string;
  children?: React.ReactNode;
}) {
  const owningSession = useContext(ShipitPointerSessionContext);
  const open = () => openShipitLink(link, owningSession);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    open();
  };
  const shared = { role: "button", tabIndex: 0, title, onClick: open, onKeyDown } as const;

  if (link.render === "button") {
    return (
      <span
        {...shared}
        className="not-prose inline-flex items-center gap-1.5 my-1 rounded-md px-3 py-1.5 text-sm font-medium border border-(--color-accent)/40 bg-(--color-accent)/10 text-(--color-accent) hover:bg-(--color-accent)/20 transition-colors cursor-pointer"
      >
        {children}
      </span>
    );
  }

  if (link.render === "badge") {

    return (
      <span
        {...shared}
        className="not-prose inline-flex items-center align-middle rounded px-1 text-[0.85em] font-medium leading-none border border-(--color-accent)/30 bg-(--color-accent)/10 text-(--color-accent) hover:bg-(--color-accent)/20 transition-colors cursor-pointer"
      >
        {children}
      </span>
    );
  }

  return (
    <a {...shared} className="cursor-pointer">
      {children}
    </a>
  );
}

export function scrollToAnchor(root: Element | null, fragment: string, behavior: ScrollBehavior = "smooth"): void {
  const target = root && findAnchorTarget(root, fragment);
  if (!target) {
    useUiStore.getState().setToast({ message: `No section "#${fragment}" in this document.`, variant: "error" });
    return;
  }
  target.scrollIntoView({ block: "start", behavior });
  // Otherwise the next Tab starts from the link and pulls the view back.
  if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  (target as HTMLElement).focus({ preventScroll: true });
}

/**
 * Renders a markdown link. Branches, in priority order:
 *
 *  0. **Agent-authored ShipIt pointers** (`shipit-preview://`,
 *     `shipit-present:`, `shipit-session:`), and **only when the surface enabled them** — see
 *     `MarkdownContent`'s `shipitLinks` prop. Ordered ahead of everything else
 *     because `shipit-present:/persist/x.html` has no `://`, so
 *     `parseRepoFileLink` would happily read it as a repo path and open a file
 *     preview. Same class of collision as the tracker-URL branch, which is
 *     ordered ahead of repo files for exactly this reason.
 *  1. **Bare issue references** (`shipit-issue:TOKEN`, minted by
 *     `remarkLinkifyIssues` — a bare key or a docs/248 name form) render as an
 *     inline {@link IssueBadge} that opens the in-app Issues viewer.
 *  2. **Tracker issue URLs** (Linear/GitHub issue URLs, or the GitHub
 *     `owner/repo#N` short form) open the in-app Issues viewer when that tracker
 *     is connected — "inline beats link-out" (CLAUDE.md §1/§2). When the tracker
 *     is NOT connected we fall through to the default new-tab navigation (the
 *     escape hatch). The anchor's `href` is the resolved absolute issue URL so
 *     that fallback works even for the short form. This is checked *before* the
 *     repo-file branch because the short form (`owner/repo#42`) would otherwise
 *     be misread by `parseRepoFileLink` as the path `owner/repo` at line 42.
 *  3. **Repo file links** (relative paths, optionally `:line` suffixed) open the
 *     in-app file preview modal, relative to the rendered file's folder when
 *     there is one (`MarkdownDocumentPathProvider`). A bare `target="_blank"`
 *     would resolve the relative href against `/sessions/<id>` and 404. This branch renders an
 *     anchor with **no `href` at all**: the click handler is the whole
 *     behaviour, and a repo file has no URL of its own (the preview is modal
 *     state, not a route). Keeping a relative `href` for styling made the
 *     browser advertise a URL that doesn't exist — `/session/src/foo.ts` in the
 *     status bar on hover, and a real 404 navigation via middle-click,
 *     ⌘/Ctrl-click, or "Open link in new tab". `role="button"` + `tabIndex`
 *     restore the keyboard affordance the missing `href` takes away, and the
 *     `a` *element* still picks up prose link styling (Tailwind Typography
 *     targets the bare `a` selector, which does not require `href`).
 *  4. **In-page anchors** (`#section`) scroll the enclosing `data-markdown-document`.
 *     No `href`, as for repo files: it would resolve against ShipIt's own URL.
 *  5. **Everything else** keeps the default new-tab behaviour.
 *
 * It subscribes to `trackers`, as {@link IssueBadge} does, because a transcript can render
 * before the trackers load.
 */
function MarkdownLink({
  id,
  href,
  title,
  children,
  shipitLinks = false,
}: {
  id?: string;
  href?: string;
  title?: string;
  children?: React.ReactNode;

  shipitLinks?: boolean;
}) {
  const documentPath = useContext(MarkdownDocumentPathContext);
  const trackers = useIssuesStore((s) => s.trackers);
  const destinations = useMemo(() => toTrackerDestinations(trackers), [trackers]);

  if (isShipitLinkHref(href)) {
    // Without the opt-in the pointer renders as its label only.
    if (!shipitLinks) return <>{children}</>;
    const pointer = parseShipitLink(href);
    if (pointer) return <ShipitPointer link={pointer} title={title}>{children}</ShipitPointer>;
  }

  if (href?.startsWith(ISSUE_LINK_SCHEME)) {
    return <IssueBadge token={href.slice(ISSUE_LINK_SCHEME.length)}>{children}</IssueBadge>;
  }

  const issueLink = parseTrackerIssueLink(href, destinations);
  if (issueLink) {
    const openIssueInApp = (e: React.MouseEvent) => {
      const connected =
        useIssuesStore.getState().trackers.find((t) => t.id === issueLink.tracker)?.configured ??
        false;

      if (!connected) return;
      e.preventDefault();
      openIssueInPanel({
        tracker: issueLink.tracker,
        ...(issueLink.issueId !== undefined ? { id: issueLink.issueId } : {}),
        identifier: issueLink.identifier,
        url: issueLink.url,
      });
    };
    return (
      <a
        href={issueLink.url}
        title={title}
        target="_blank"
        rel="noopener noreferrer"
        onClick={openIssueInApp}
        className="cursor-pointer"
      >
        {children}
      </a>
    );
  }

  const repoLink = parseRepoFileLink(href);
  if (repoLink) {
    const path = documentPath ? resolveDocumentRelativePath(repoLink.path, documentPath) : repoLink.path;
    const openPreview = () => {
      const sessionId = useSessionStore.getState().sessionId;
      if (!sessionId) return;
      void useFileStore.getState().openPreview(sessionId, path, { line: repoLink.line, fragment: repoLink.fragment });
    };
    const onKeyDown = (e: React.KeyboardEvent) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      openPreview();
    };
    return (
      <a

        role="button"
        tabIndex={0}
        title={title ?? `Open ${href}`}
        onClick={openPreview}
        onKeyDown={onKeyDown}
        className="cursor-pointer"
      >
        {children}
      </a>
    );
  }
  if (href?.startsWith("#")) {
    const jump = (link: Element) => scrollToAnchor(link.closest("[data-markdown-document]"), href.slice(1));
    return (
      <a
        id={id}
        role="link"
        tabIndex={0}
        title={title}
        onClick={(e) => jump(e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          jump(e.currentTarget);
        }}
        className="cursor-pointer"
      >
        {children}
      </a>
    );
  }
  return (
    <a href={href} title={title} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

export function parseMessageSegments(text: string): MessageSegment[] {
  const segments: MessageSegment[] = [];
  const codeBlockRegex = /```(\w[\w+#-]*)?[ \t]*\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;

  while ((match = codeBlockRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        type: "text",
        content: text.slice(lastIndex, match.index),
        offset: lastIndex,
      });
    }
    segments.push({
      type: "code",
      content: match[2],
      language: match[1] || "",
      offset: match.index,
    });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({
      type: "text",
      content: text.slice(lastIndex),
      offset: lastIndex,
    });
  }

  if (segments.length === 0) {
    segments.push({ type: "text", content: text, offset: 0 });
  }

  return segments;
}

function extractCodeFromPreNode(node: HastElement | undefined): { code: string; language: string } | null {
  if (node?.type !== "element" || node.tagName !== "pre") return null;
  const codeEl = node.children.find(
    (c): c is HastElement => c.type === "element" && c.tagName === "code",
  );
  if (!codeEl) return null;
  const classNames = codeEl.properties?.className;
  const classList = Array.isArray(classNames)
    ? classNames.map(String)
    : classNames !== undefined && classNames !== null
      ? [String(classNames)]
      : [];
  const langClass = classList.find((cn) => cn.startsWith("language-"));
  const language = langClass ? langClass.slice("language-".length) : "";
  const text = codeEl.children
    .filter((c): c is HastText => c.type === "text")
    .map((c) => c.value)
    .join("")
    .replace(/\n$/, "");
  return { code: text, language };
}

export const markdownComponents: Components = {
  pre({ node, children }) {
    const extracted = extractCodeFromPreNode(node);
    if (extracted) {
      return <CodeBlock code={extracted.code} language={extracted.language} />;
    }
    return <pre>{children}</pre>;
  },
  a({ id, href, title, children }) {
    return (
      <MarkdownLink id={id} href={href} title={title}>
        {children}
      </MarkdownLink>
    );
  },

  table({ children }) {
    return (
      <div className="w-0 min-w-full overflow-x-auto my-2">
        <table>{children}</table>
      </div>
    );
  },
};

/**
 * The same overrides with agent-authored ShipIt pointers **enabled** (docs/258).
 *
 * They must not be enabled globally. `MarkdownContent` is shared far beyond
 * assistant chat — PR descriptions and comments, issue descriptions and
 * comments, plan approvals, reviews, subagent reports — and every one of those
 * renders text ShipIt did not author: a PR comment from a stranger, an issue
 * description, a README quoted into a review. Enabling the schemes there would
 * let repository- or tracker-authored markdown present a button that **starts a
 * Compose service** when clicked (req 12), which is exactly the untrusted-input
 * boundary ShipIt treats as sacred: ingested content is data, not instructions.
 *
 * A second **module-level** constant, not a map built per render:
 * `MarkdownContent` is memoised on the premise that its plugins and components
 * are stable module constants, and building one per render would silently
 * reinstate the O(messages × tokens) re-parse that memo exists to prevent.
 */
export const shipitLinkComponents: Components = {
  ...markdownComponents,
  a({ id, href, title, children }) {
    return (
      <MarkdownLink id={id} href={href} title={title} shipitLinks>
        {children}
      </MarkdownLink>
    );
  },
};

const remarkPlugins = [remarkGfm, remarkBreaks, remarkLinkifyPaths, remarkLinkifyIssues];

// href only: allowing the scheme for an image `src` would put it in the DOM.
export function urlTransform(url: string, key: string): string {
  if (url.startsWith(ISSUE_LINK_SCHEME)) return url;
  if (key === "href" && isShipitLinkHref(url)) return url;
  return defaultUrlTransform(url);
}

/**
 * Render markdown text for assistant messages, PR bodies, plan approval, and
 * subagent reports. Backed by `react-markdown`, so streaming updates diff into
 * existing text nodes instead of replacing whole subtrees — the user's text
 * selection survives token-by-token streaming.
 *
 * `memo`'d on its props: `react-markdown` re-runs the full remark pipeline
 * (micromark parse → mdast → hast → React elements) on every render, and the
 * `MessageList` re-renders on every streamed token. Without this gate, every
 * message in the transcript re-parsed its markdown on each token of the *currently
 * streaming* message: O(messages × tokens) parsing. `remarkPlugins` and both component
 * maps are module-level constants and `shipitLinks` is a primitive, so a shallow compare
 * of the props is correct.
 *
 * `shipitLinks` opts this surface into agent-authored pointers (docs/258) and is
 * **default off** — see `shipitLinkComponents` for why it must stay that way.
 */
export const MarkdownContent = memo(({ text, shipitLinks = false }: {
  text: string;
  shipitLinks?: boolean;
}) => {
  return (
    <div
      className="prose dark:prose-invert prose-sm max-w-none"
      data-testid="markdown-content"
      data-markdown-document
    >
      <Markdown
        remarkPlugins={remarkPlugins}
        components={shipitLinks ? shipitLinkComponents : markdownComponents}
        urlTransform={urlTransform}
        skipHtml
      >
        {text}
      </Markdown>
    </div>
  );
});

/**
 * The same overrides with the paragraph dropped, for a one-line field that has
 * to stay inside its own line box — a checklist row's label, an offer's
 * description. A `<p>` there would add block margins and break the row's
 * layout, so the paragraph renders as its children and everything else (links,
 * issue badges, code, emphasis) behaves exactly as it does in prose.
 *
 * Module-level for the same reason as the two maps above: `InlineMarkdown` is
 * memoised on the premise that its components map is a stable constant.
 */
const inlineComponents: Components = {
  ...markdownComponents,
  p({ children }) {
    return <>{children}</>;
  },
};

const inlineShipitLinkComponents: Components = {
  ...shipitLinkComponents,
  p: inlineComponents.p,
};

/**
 * Markdown for a short field rendered inline, outside the prose container
 * (docs/303-session-status-card req 41). The caller owns the wrapper's colour
 * and weight through `className`, and the text lands directly inside that
 * element — a second span in between would take the colour away from the
 * element a reader (or a test) finds the text on.
 *
 * Link styling is applied here rather than inherited: outside `.prose` there is
 * no anchor rule at all, so a link would render as plain text.
 */
export const InlineMarkdown = memo(({ text, className = "", shipitLinks = false }: {
  text: string;
  className?: string;
  shipitLinks?: boolean;
}) => {
  return (
    <span
      className={`[&_a]:text-(--color-text-link) [&_a]:underline [&_a]:cursor-pointer [&_code]:font-mono [&_code]:text-[0.9em] ${className}`}
      data-testid="inline-markdown"
    >
      <Markdown
        remarkPlugins={remarkPlugins}
        components={shipitLinks ? inlineShipitLinkComponents : inlineComponents}
        urlTransform={urlTransform}
        skipHtml
      >
        {text}
      </Markdown>
    </span>
  );
});

/**
 * Syntax-highlighted fenced code block with a header and "Copy" button.
 *
 * Three layers guard the highlight, each covering what the one inside it
 * cannot: the `memo` boundary skips the render entirely when `{ code, language }`
 * is unchanged (so a growing transcript doesn't re-highlight every already-drawn
 * block on each streamed token); the inner `useMemo` covers a render this
 * component does not skip; and {@link highlightCached} covers the case neither
 * can — a fiber that does not survive, i.e. a remount.
 *
 * `html` is `null` for a fence naming a language ShipIt did not register, which
 * renders as plain monospace rather than as a guess — `highlightCode` owns that
 * decision, and the cache stores the `null` like any other answer.
 */
export const CodeBlock = memo(({ code, language }: { code: string; language: string }) => {

  const html = useMemo(() => highlightCached(code, language), [code, language]);

  return (
    <div className="not-prose my-2 rounded-md overflow-hidden bg-(--color-bg-secondary) w-0 min-w-full">
      <div data-code-header className="flex items-center justify-between gap-2 px-3 py-1 border-b border-(--color-border-primary)">
        <span className="text-xs text-(--color-text-secondary) truncate">
          {language || "code"}
        </span>
        <CopyButton
          text={code}
          timeout={1500}
          iconSize={ICON_SIZE.XS}
          aria-label="Copy code"
          className="text-(--color-text-tertiary) hover:text-(--color-text-primary) px-1.5 shrink-0"
        />
      </div>
      <pre className="px-3 py-1 overflow-x-auto text-xs leading-relaxed">
        {html !== null ? (
          <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <code className="hljs">{code}</code>
        )}
      </pre>
    </div>
  );
});
