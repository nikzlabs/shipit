import type { InlineCode, Link, RootContent, Text } from "mdast";

function leaf(value: string, code: boolean): Text | InlineCode {
  return code ? { type: "inlineCode", value } : { type: "text", value };
}

function linkifyValue(value: string, code: boolean, pattern: RegExp, toUrl: (token: string) => string): (Text | InlineCode | Link)[] | null {
  pattern.lastIndex = 0;
  const out: (Text | InlineCode | Link)[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(value)) !== null) {
    const raw = match[0];
    const start = match.index;
    if (start > lastIndex) {
      out.push(leaf(value.slice(lastIndex, start), code));
    }
    out.push({
      type: "link",
      url: toUrl(raw),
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

/** Links every `pattern` match (a global regex) in prose and inline code, except inside a link that is there already. */
export function linkifyMatches(
  node: { children: RootContent[] },
  pattern: RegExp,
  toUrl: (token: string) => string,
): void {
  const { children } = node;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.type === "link") continue;
    if (child.type === "text" || child.type === "inlineCode") {
      const replaced = linkifyValue(child.value, child.type === "inlineCode", pattern, toUrl);
      if (replaced) {
        children.splice(i, 1, ...replaced);
        i += replaced.length - 1;
      }
      continue;
    }
    if ("children" in child && Array.isArray(child.children)) {
      linkifyMatches(child, pattern, toUrl);
    }
  }
}
