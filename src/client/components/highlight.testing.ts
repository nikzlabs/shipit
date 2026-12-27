/** Test-only: normalizes highlight.js entities to DOM serialization. */
export function asRendered(html: string | null): string | null {
  if (html === null) return null;
  const el = document.createElement("code");
  el.innerHTML = html;
  return el.innerHTML;
}
