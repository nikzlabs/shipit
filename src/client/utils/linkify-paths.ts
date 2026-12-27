/**
 * Links bare `dir/name.ext` paths in prose and inline code. Must run after remark-gfm, so that
 * URLs are already `link` nodes, which are skipped. Requires a slash and a letter-led
 * extension, so `and/or`, `1.2.3` and a bare `package.json` do not match. Fenced code stays
 * verbatim. A port after a host (`localhost:3000/a/b.html`) does not start a path.
 */

import type { InlineCode, Link, Root, RootContent, Text } from "mdast";

const PATH_RE =
  /(?<![\w@./-])(?!(?<=[\w\]]:)\d{1,5}\/)(?:\.\/)?(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?::\d+)?)?(?:#L?\d+)?/g;

function leaf(value: string, code: boolean): Text | InlineCode {
  return code ? { type: "inlineCode", value } : { type: "text", value };
}

function linkifyValue(value: string, code: boolean): (Text | InlineCode | Link)[] | null {
  PATH_RE.lastIndex = 0;
  const out: (Text | InlineCode | Link)[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = PATH_RE.exec(value)) !== null) {
    const raw = match[0];
    const start = match.index;
    if (start > lastIndex) {
      out.push(leaf(value.slice(lastIndex, start), code));
    }
    out.push({
      type: "link",
      url: raw,
      title: null,
      children: [leaf(raw, code)],
    });
    lastIndex = start + raw.length;
  }

  if (out.length === 0) return null;
  if (lastIndex < value.length) {
    out.push(leaf(value.slice(lastIndex), code));
  }
  return out;
}

function transform(node: { children: RootContent[] }): void {
  const { children } = node;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];

    if (child.type === "link") continue;
    if (child.type === "text" || child.type === "inlineCode") {
      const replaced = linkifyValue(child.value, child.type === "inlineCode");
      if (replaced) {
        children.splice(i, 1, ...replaced);
        i += replaced.length - 1;
      }
      continue;
    }
    if ("children" in child && Array.isArray(child.children)) {
      transform(child);
    }
  }
}

export function remarkLinkifyPaths() {
  return (tree: Root): void => {
    transform(tree);
  };
}
