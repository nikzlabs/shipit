import { slugifyHeading } from "./shipit-link.js";

function githubSlug(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "").replace(/ /g, "-");
}

function decodeFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

/**
 * Finds what `#fragment` names inside a rendered markdown document: an element id (footnotes),
 * then a heading by its GitHub anchor (`-1`, `-2` for repeats), then by the `shipit-present:` slug.
 */
export function findAnchorTarget(root: Element, fragment: string): Element | null {
  const wanted = decodeFragment(fragment);
  if (wanted === "") return root;

  const byId = [...root.querySelectorAll("[id]")].find((el) => el.id === fragment || el.id === wanted);
  if (byId) return byId;

  const headings = [...root.querySelectorAll("h1,h2,h3,h4,h5,h6")];
  const lower = wanted.toLowerCase();
  const seen = new Map<string, number>();
  for (const heading of headings) {
    const base = githubSlug(heading.textContent ?? "");
    let slug = base;
    while (seen.has(slug)) {
      const next = (seen.get(base) ?? 0) + 1;
      seen.set(base, next);
      slug = `${base}-${next}`;
    }
    seen.set(slug, 0);
    if (slug === lower) return heading;
  }

  if (lower === "top") return root;

  const loose = slugifyHeading(wanted);
  if (loose === "") return null;
  return headings.find((h) => slugifyHeading(h.textContent ?? "") === loose) ?? null;
}
