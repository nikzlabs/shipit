/**
 * Test-only: the vendor mark `ServiceLogo` draws, or `null`. Reads the attribute because
 * jsdom 30 never matched `svg[viewBox="…"]` by value, so negative checks passed vacuously;
 * jsdom 31 matches it again, so the plain selector can return (planning#436).
 * The 24x24 grid separates the logo from Phosphor glyphs (256x256).
 */

const MARK_VIEW_BOX = "0 0 24 24";

export function queryServiceMark(root: Element): SVGSVGElement | null {
  for (const svg of root.querySelectorAll("svg")) {
    if (svg.getAttribute("viewBox") === MARK_VIEW_BOX) return svg;
  }
  return null;
}
