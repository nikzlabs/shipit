/**
 * Wraps bare issue references in prose and inline code in a `shipit-issue:TOKEN` link, which
 * `MarkdownLink` renders as a badge (docs/207-inline-issue-badges).
 * The match is liberal on purpose, because `UTF-8` and `PR#3` have the same shape: the badge
 * resolves the token against the declared trackers and renders anything else as its original
 * text (docs/248-declared-issue-trackers req 11). Resolving there also keeps this parse pure.
 * Must run after remark-gfm and `remarkLinkifyPaths`, so that URLs are already `link` nodes,
 * which are skipped. Fenced code stays verbatim.
 */

import type { Root } from "mdast";
import { linkifyMatches } from "./linkify-matches.js";

export const ISSUE_LINK_SCHEME = "shipit-issue:";

/**
 * A named reference or a bare uppercase key (docs/248-declared-issue-trackers req 10). The
 * alternation is ordered, and the order is load-bearing:
 *
 * 1. **Name form** — `roadmap#SHI-304`, `planning#57`. The name and id shapes
 *    mirror `NAMED_REF_RE` in `shared/issue-ref.ts`, which is what ultimately
 *    parses the token; keeping them in step means anything we badge is something
 *    the resolver can read. The lookbehind additionally rejects a leading `/` so
 *    a GitHub short form (`owner/repo#42`) isn't half-matched as `repo#42`.
 * 2. **Bare key** — `SHI-304`. Uppercase only, as real Linear keys are. Its lookbehind permits
 *    a leading `#`, so `issue #SHI-5` still badges.
 *
 * Matching the name form first is what makes a badge cover the whole reference
 * rather than its trailing key. Neither branch decides anything: the resolver at
 * render time does (see the module docstring).
 */
const ISSUE_TOKEN_RE =
  /(?<![\w#/-])[A-Za-z0-9][A-Za-z0-9._-]*#(?:[A-Za-z][A-Za-z0-9]*-\d+|\d+)(?![\w-])|(?<![\w-])[A-Z][A-Z0-9]*-\d+(?![\w-])/g;

export function remarkLinkifyIssues() {
  return (tree: Root): void => {
    linkifyMatches(tree, ISSUE_TOKEN_RE, (token) => `${ISSUE_LINK_SCHEME}${token}`);
  };
}
