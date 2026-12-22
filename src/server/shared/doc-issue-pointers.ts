function unquote(raw: string): string {
  const value = raw.trim();
  return /^(["'])(.*)\1$/.exec(value)?.[2].trim() ?? value;
}

/** The `issue:` pointers of a frontmatter block: one value, `[a, b]`, or a `- a` list. */
export function parseIssuePointers(frontmatter: string): string[] {
  // As in YAML, a `#` starts a comment only after a space: `planning#42` is a value.
  const lines = frontmatter.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, "").trimEnd());
  const start = lines.findIndex((line) => line.startsWith("issue:"));
  if (start === -1) return [];

  const next = lines.slice(start + 1);
  const end = next.findIndex((line) => /^[^\s\-\]]/.test(line));
  const value = [lines[start].slice("issue:".length), ...(end === -1 ? next : next.slice(0, end))].join("\n").trim();

  let raw: string[];
  if (value.startsWith("[")) {
    raw = value.slice(1).split("]")[0].split(",");
  } else if (/^-\s/.test(value)) {
    raw = value.split("\n").flatMap((line) => /^\s*-\s+(.*)$/.exec(line)?.[1] ?? []);
  } else {
    raw = [value.split("\n")[0]];
  }
  return [...new Set(raw.map(unquote).filter(Boolean))];
}
