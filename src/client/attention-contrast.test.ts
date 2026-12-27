import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { contrastRatio, parseHex } from "./contrast.testing.js";

const themesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "themes");

function readToken(css: string, token: string, file: string): string {
  const match = new RegExp(`${token}:\\s*(#[0-9a-fA-F]{6})`).exec(css);
  expect(match, `${token} missing from ${file}`).toBeTruthy();
  return match![1].toLowerCase();
}

const AA_SMALL_TEXT = 4.5;

describe("attention switch contrast", () => {
  const files = fs.readdirSync(themesDir).filter((f) => f.endsWith(".css"));

  it("finds every theme", () => {
    expect(files.length).toBe(20);
  });

  for (const file of files) {
    it(`${file}: --color-attention-text clears AA on both surfaces`, () => {
      const css = fs.readFileSync(path.join(themesDir, file), "utf8");
      const fg = readToken(css, "--color-attention-text", file);
      for (const surface of ["--color-bg-primary", "--color-bg-tertiary"]) {
        const bg = readToken(css, surface, file);
        const ratio = contrastRatio(parseHex(fg), parseHex(bg));
        expect(
          ratio,
          `${file}: ${fg} on ${surface} (${bg}) is ${ratio.toFixed(2)}:1, needs ${AA_SMALL_TEXT}:1`,
        ).toBeGreaterThanOrEqual(AA_SMALL_TEXT);
      }
    });
  }
});
