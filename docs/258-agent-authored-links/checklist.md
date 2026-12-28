# Agent-authored links — checklist

## Parsing

- [x] `shipit-link.ts` — scheme constants, `parseShipitLink`
- [x] Reject-don't-truncate: length caps, one leading `/`, backslash and
      tab/CR/LF rejected before URL resolution
- [x] Service authority read from the raw href (not `URL.hostname`), exact match
- [x] `shipit-render` allowlist; duplicate key rejected; stripped from the
      navigation URL, with the rest of the query preserved byte-for-byte
- [x] `hash` stored without `#`, decoded once

## Rendering

- [x] Opt-in renderer capability in `message-markdown.tsx`, default off, with a
      second **module-level** components map
- [x] Enabled only for assistant messages in `MessageList.tsx`
- [x] `MarkdownLink` branch ordered ahead of the repo-file branch, no real `href`
- [x] Link / badge / button forms (req 1)

## Preview flow

- [x] Navigation intent in `preview-store` — session-scoped, `clickId`, TTL;
      kept separate from `previewPaths`
- [x] Resolve before reveal; `revealWorkspaceTab(tab)` helper shared with
      `PresentToolChip`
- [x] `usePreviewLinkIntent` starts a target that is `stopped` **or** `error`
      (both mean "not running", req 12); `starting` waits without re-sending,
      and two rapid clicks send one start
- [x] Intent reselects its own port when its service reaches `running`
- [x] A new slot is created at the destination; a live slot is handed the
      destination, and left alone when the page already reports it is there
- [x] Navigating within the page (req 13): on the same path the injected
      script's `navigate` command changes the fragment in place and rewrites a
      changed query with `pushState` + synthetic `popstate`/`hashchange`; a
      different path stays a real navigation (`navigation.navigate()` /
      `location.assign`), and the parent falls back to `src` for a slot with no
      injected script
- [x] Toolbar commands are accepted only from the embedding window; a `navigate`
      URL off the preview's origin is refused; the command is posted to the
      slot's origin, not `"*"`, since a `WindowProxy` outlives its document
- [x] Cancel on session switch; last-click-wins on rapid clicks
- [x] A click is scoped to the transcript's own session, so a deferred render of
      the outgoing one cannot act on the incoming session's services

## Present flow

- [x] `present-store` — `focusByPath` (closes the gallery), `linkTarget`
- [x] Workspace-relative and absolute paths resolve through one lookup, with
      exact matches preferred for legacy entries (req 15)
- [x] Delivery switches source view to rendered, and waits for content
- [x] The fetch error is keyed to its artifact; a handled target is released so
      reopening the tab does not replay it
- [x] Markdown fragment scroll: Present-only container ref, the tested slug
      algorithm, first-match-wins
- [x] HTML fragment: scroll script injected into the `srcDoc`, fragment
      escaped for HTML as well as JSON, scroll on `DOMContentLoaded`, and no
      remount for an identical repeat click

## Pointers inside a presented artifact (req 14)

- [x] Click interceptor injected into a presented HTML artifact's `srcDoc`:
      capture phase, `preventDefault` on every button, primary click only,
      `link_click` posted to the embedder
- [x] `PresentPane` and `PresentInlineCard` resolve the reported href through
      the same `openShipitLink` a chat pointer uses
- [x] Presented markdown renders live pointers — `shipitLinks` threaded to
      `MarkdownBlock`, still a prop over module-level component maps
- [x] Off by default, so the file-preview dialog, the diff media view and the
      gallery thumbnails are unchanged
- [x] An inline card refuses a click scoped to another session's transcript
- [x] The receiver gates on the artifact being the visible surface — a frame can
      post `link_click` with no click behind it, so an offscreen card or an
      unselected tab cannot move the workspace
- [x] The anchor is resolved through `composedPath()` (open shadow roots) and
      the href is trimmed the way the HTML URL parser trims it

## Links to another session (req 17)

- [x] `shipit-session:<id>` parsed, rendered in all three forms, inert without
      the opt-in
- [x] A finished session that the sidebar leaves out opens; an archived, unknown
      or unloadable one explains itself in a toast
- [x] A click that a frame reports cannot open a session
- [x] Agent prompts, `chat-links.md`, `sessions.md` and the wiki

## Docs

- [x] `src/server/shipit-docs/chat-links.md` — including that a Preview page
      reads its own URL and ShipIt adds no API
- [x] `src/server/orchestrator/prompts/live-preview.md` — respecting the
      prompt-cache contract (rendered once at module load)
- [x] `present.md` and the wiki (`chat.md`, `previews.md`) say a pointer works
      from inside an artifact, and where the schemes are inert

## Tests

- [x] Workspace path forms in both directions: registration, link lookup,
      hydration, updates, external path separation, and session isolation (req 15)

- [x] Parse: both schemes, every rejection case, the render allowlist
- [x] Branch order vs repo-file links; all three rendered forms
- [x] Schemes inert in PR/issue/repo-authored markdown, including image syntax
- [x] Inert in error/notice bubbles and in messages a preview page composed
- [x] Multi-service: A running, pointer to stopped B, B's port becomes selected
- [x] Session-switch cancellation; a service that vanished after the click
- [x] Re-click and rapid-click semantics
- [x] Gallery open, source view, content-fetch failure
- [x] Missing markdown heading; a stale fetch error is not blamed on the next
      artifact
- [x] Navigation decision: already-there, back after the app routed away,
      off-origin refusal
- [x] A malformed pointer keeps the badge/button form the agent authored
- [x] Injected scroll script: a fragment with quotes, backslashes or a closing
      script tag cannot break out
- [x] The injected click interceptor **executed** against a real DOM (a string
      assertion cannot fail on a broken anchor walk), plus a real-browser check
      that a sandboxed `srcdoc` frame reports the click at `origin=null`
- [x] Interceptor: whitespace-padded href, an anchor in an open shadow root, the
      `postMessage` target origin
- [x] Receiver: a `link_click` from another window or at a named origin is
      ignored; an offscreen inline card and an unselected Present tab refuse
      one; the scoped positive case is asserted alongside the negative

## Quality

- [x] `lint:dev` + `typecheck` clean
- [x] Cross-backend review of the implementation (Codex) — findings applied
