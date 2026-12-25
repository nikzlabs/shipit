import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `--color-border-primary` is the panel divider, so it must be visible against both surfaces it
 * separates. In Solarized it once equalled `--color-bg-secondary`.
 */

const THEME_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Below the WCAG 3:1 minimum on purpose: a divider is decorative. Raising it is a design
 * decision, because higher values collide with `--color-border-secondary`.
 */
const MIN_CONTRAST = 1.25;

/**
 * PresentGallery and ServiceList show hover by moving from `border-primary` to
 * `border-secondary`, so the two must differ. Set just under the tightest theme (grok-light,
 * about 1.10).
 */
const MIN_TOKEN_SEPARATION = 1.1;

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }) as [number, number, number];
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(a: string, b: string): number {
  const [l1, l2] = [relativeLuminance(a), relativeLuminance(b)];
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/**
 * Comments are stripped and the LAST declaration wins, which is what the cascade
 * actually does. A naive first-match regex reads a commented-out value, or an
 * earlier declaration that a later one overrides, and then every assertion below
 * is checking a colour the browser never paints — a guard that fails open.
 */
function readToken(css: string, name: string): string | undefined {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const matches = [...withoutComments.matchAll(new RegExp(`--color-${name}:\\s*(#[0-9a-fA-F]{6})`, "g"))];
  return matches.at(-1)?.[1];
}

const themeFiles = fs
  .readdirSync(THEME_DIR)
  .filter((f) => f.endsWith(".css"))
  .sort();

describe("theme border contrast", () => {
  it("finds the theme stylesheets", () => {

    expect(themeFiles.length).toBeGreaterThanOrEqual(18);
  });

  it.each(themeFiles)("%s separates both panel surfaces", (file) => {
    const css = fs.readFileSync(path.join(THEME_DIR, file), "utf8");
    const border = readToken(css, "border-primary");
    const bgPrimary = readToken(css, "bg-primary");
    const bgSecondary = readToken(css, "bg-secondary");

    expect(border, `${file} declares --color-border-primary`).toBeDefined();
    expect(bgPrimary, `${file} declares --color-bg-primary`).toBeDefined();
    expect(bgSecondary, `${file} declares --color-bg-secondary`).toBeDefined();

    const againstPrimary = contrastRatio(border!, bgPrimary!);
    const againstSecondary = contrastRatio(border!, bgSecondary!);

    expect(
      againstPrimary,
      `${file}: divider on --color-bg-primary`,
    ).toBeGreaterThanOrEqual(MIN_CONTRAST);

    expect(
      againstSecondary,
      `${file}: divider on --color-bg-secondary (the preview-panel side)`,
    ).toBeGreaterThanOrEqual(MIN_CONTRAST);
  });

  it.each(themeFiles)("%s keeps the input border distinct from the divider", (file) => {
    const css = fs.readFileSync(path.join(THEME_DIR, file), "utf8");
    const divider = readToken(css, "border-primary");
    const input = readToken(css, "border-secondary");

    expect(input, `${file} declares --color-border-secondary`).toBeDefined();
    expect(
      contrastRatio(divider!, input!),
      `${file}: border-primary -> border-secondary hover transition must stay visible`,
    ).toBeGreaterThanOrEqual(MIN_TOKEN_SEPARATION);
  });

  it.each(themeFiles)("%s keeps the divider distinct from the panel", (file) => {

    const css = fs.readFileSync(path.join(THEME_DIR, file), "utf8");
    expect(readToken(css, "border-primary")).not.toBe(readToken(css, "bg-secondary"));
    expect(readToken(css, "border-primary")).not.toBe(readToken(css, "bg-primary"));
  });
});
