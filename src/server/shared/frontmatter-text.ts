/** The text of a one-line `key: value` frontmatter field, without its YAML quotes; undefined when empty. */
export function frontmatterText(raw = ""): string | undefined {
  const value = raw.trim();
  const single = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(value);
  if (single) return single[1].replaceAll("''", "'").trim() || undefined;
  const double = /^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$/.exec(value);
  if (!double) return value || undefined;
  try {
    return (JSON.parse(double[1]) as string).trim() || undefined;
  } catch {
    // An escape that YAML has and JSON does not.
    return value;
  }
}
