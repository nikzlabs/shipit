import { describe, it, expect } from "vitest";
import { findAnchorTarget } from "./heading-anchor.js";

function doc(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  return root;
}

describe("findAnchorTarget", () => {
  const root = doc(
    "<h1>Plan</h1><h2>Setup</h2><h2>Q &amp; A</h2><h2>snake_case <code>run()</code></h2>"
    + "<h2>Über uns</h2><h2>Setup</h2><h2>— Notes —</h2><p id='user-content-fn-1'>note</p>",
  );
  const at = (i: number) => root.querySelectorAll("h1,h2")[i];

  it.each([
    ["plan", 0],
    ["setup", 1],
    ["Setup", 1],
    ["setup-1", 5],
    ["q--a", 2],
    ["q-a", 2],
    ["snake_case-run", 3],
    ["%C3%BCber-uns", 4],
    ["notes", 6],
  ])("finds the heading for #%s", (fragment, index) => {
    expect(findAnchorTarget(root, fragment)).toBe(at(index));
  });

  it("finds an element by id", () => {
    expect(findAnchorTarget(root, "user-content-fn-1")?.textContent).toBe("note");
  });

  it("treats an empty fragment and #top as the document start", () => {
    expect(findAnchorTarget(root, "")).toBe(root);
    expect(findAnchorTarget(root, "top")).toBe(root);
  });

  it("returns null for no match and for a malformed escape", () => {
    expect(findAnchorTarget(root, "missing")).toBeNull();
    expect(findAnchorTarget(root, "%E0%A4%A")).toBeNull();
  });
});
