/**
 * Links bare `dir/name.ext` paths in prose and inline code. Must run after remark-gfm, so that
 * URLs are already `link` nodes, which are skipped. Requires a slash and a letter-led
 * extension, so `and/or`, `1.2.3` and a bare `package.json` do not match. Fenced code stays
 * verbatim. A port after a host (`localhost:3000/a/b.html`) does not start a path.
 */

import type { Root } from "mdast";
import { linkifyMatches } from "./linkify-matches.js";

const PATH_RE =
  /(?<![\w@./-])(?!(?<=[\w\]]:)\d{1,5}\/)(?:\.\/)?(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?::\d+)?)?(?:#L?\d+)?/g;

export function remarkLinkifyPaths() {
  return (tree: Root): void => {
    linkifyMatches(tree, PATH_RE, (path) => path);
  };
}
