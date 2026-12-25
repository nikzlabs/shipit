/**
 * docs/265-transcript-render-cost: an infinite CSS animation may animate `opacity` and nothing
 * else. With a live IntersectionObserver, any geometry animation costs a full main-thread
 * rendering pass per frame (`node scripts/measure-spinner-cost.mjs`). Finite animations are
 * exempt, because they stop. components/Spinner.smoothness.test.ts checks how smooth the arc
 * looks.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

function clientStylesheets(dir = here, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) clientStylesheets(full, out);
    else if (entry.name.endsWith(".css")) out.push(full);
  }
  return out;
}

const stripCss = (raw: string) => raw.replace(/\/\*[\s\S]*?\*\//g, "");

const cssFiles = clientStylesheets().map((p) => ({ path: p, text: stripCss(fs.readFileSync(p, "utf8")) }));
const css = cssFiles.find((c) => c.path.endsWith("index.css"))!.text;

const tailwindCss = fs.readFileSync(path.join(here, "../../node_modules/tailwindcss/theme.css"), "utf8");
const allCss = cssFiles.map((c) => c.text).join("\n");

const spinnerComponent = fs.readFileSync(path.join(here, "components/Spinner.tsx"), "utf8");
const SPOKE_COUNT = Number(/const SPOKE_COUNT = (\d+)/.exec(spinnerComponent)?.[1]);

const FREE_WHILE_INFINITE = new Set(["opacity"]);

const BANNED_IN_COMPONENTS: { pattern: RegExp; what: string }[] = [
  { pattern: /["'`\s:]animate-spin["'`\s]/, what: "animate-spin" },
  { pattern: /["'`\s:]animate-ping["'`\s]/, what: "animate-ping" },
  { pattern: /["'`\s:]animate-bounce["'`\s]/, what: "animate-bounce" },
  { pattern: /animate-\[/, what: "an arbitrary-value animate-[…] utility" },
  { pattern: /\[animation(-[a-z]+)?:/, what: "an arbitrary [animation:…] property" },
  { pattern: /\banimation(Name|IterationCount)?\s*:\s*["'`]/, what: "an inline animation style" },
];

function keyframeProperties(name: string): string[] {

  const at = (s: string) => s.search(new RegExp(`@keyframes\\s+${name}\\s*\\{`));
  const source = [allCss, tailwindCss].find((s) => at(s) !== -1);
  if (!source) return [];

  const start = at(source);
  const open = source.indexOf("{", start);
  let depth = 0;
  let end = open;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) { end = i; break; }
  }
  return [...new Set([...source.slice(open + 1, end).matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]))];
}

interface Reference { keyframes: string; decl: string; file: string }

function unboundedAnimations(): Reference[] {
  const out: Reference[] = [];

  const declared = new Set([...allCss.matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1])
    .concat([...tailwindCss.matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1])));
  for (const { path: file, text } of cssFiles) {

    for (const m of text.matchAll(/(?:animation|--animate-[\w-]+)\s*:\s*([^;{}]+)[;}]/g)) {
      // Split on top-level commas only, so `cubic-bezier(0.4, 0, 0.6, 1)` stays whole.
      let depth = 0;
      let current = "";
      const parts: string[] = [];
      for (const ch of m[1]) {
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
        if (ch === "," && depth === 0) { parts.push(current); current = ""; }
        else current += ch;
      }
      parts.push(current);
      for (const raw of parts) {
        const decl = raw.replace(/\s+/g, " ").trim();
        if (!/\binfinite\b/.test(decl)) continue;
        const keyframes = [...declared].find((k) => new RegExp(`(^|\\s)${k}(\\s|$)`).test(decl));
        out.push({ keyframes: keyframes ?? "", decl, file: path.relative(here, file) });
      }
    }
  }
  return out;
}

function scanComponents(dir: string): string[] {
  const offenders: string[] = [];
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.tsx?$/.test(entry.name)) continue;

      if (entry.name === "index.animation-policy.test.ts") continue;
      // Comments are stripped so that files may name the banned utilities.
      const body = fs.readFileSync(full, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|\s)\/\/.*$/gm, "$1");
      for (const { pattern, what } of BANNED_IN_COMPONENTS) {
        if (pattern.test(body)) offenders.push(`${path.relative(dir, full)} → ${what}`);
      }
    }
  };
  walk(dir);
  return offenders;
}

describe("infinite animation stays cheap", () => {
  it("finds the animations it is meant to be checking", () => {

    const names = [...new Set(unboundedAnimations().map((a) => a.keyframes))].sort();
    expect(names).toEqual([
      "pulse",
      "spinner-breathe",
      ...Array.from({ length: SPOKE_COUNT }, (_, i) => `spoke-${i}`),
    ].sort());

    for (const a of unboundedAnimations()) {
      expect(a.keyframes, `could not match \`${a.decl}\` in ${a.file} to a @keyframes block`)
        .not.toBe("");
    }
  });

  it("can read the properties out of a @keyframes block", () => {
    expect(keyframeProperties("spin")).toEqual(["transform"]);
    expect(keyframeProperties("preview-art-march")).toContain("stroke-dashoffset");
  });

  it("forbids the two longhands that would let the cascade hide an infinite animation", () => {

    for (const { path: file, text } of cssFiles) {
      expect(/animation-(name|iteration-count)\s*:/.test(text),
        `${path.relative(here, file)} uses an animation-name/animation-iteration-count `
        + `longhand. Write the whole animation as one \`animation:\` shorthand instead, `
        + `so a rule states its own iteration count.`).toBe(false);
    }
  });

  it("treats a finite animation as exempt and an uncounted one as unbounded", () => {
    const unbounded = unboundedAnimations().map((a) => a.keyframes);
    expect(unbounded).not.toContain("twinkle");
    expect(unbounded).not.toContain("preview-art-march");
    expect(unbounded).not.toContain("preview-line-flash");
    expect(unbounded).toContain("spoke-0");
  });

  it.each(unboundedAnimations())("$file: $decl", ({ decl, keyframes }) => {
    const banned = keyframeProperties(keyframes).filter((p) => !FREE_WHILE_INFINITE.has(p));
    expect(banned, `\`${decl}\` animates ${banned.join(", ")}. An animation that can `
      + `run forever may animate opacity and nothing else: anything that moves geometry `
      + `forces Chrome to recompute every live IntersectionObserver, which costs a full `
      + `main-thread rendering pass per frame — measured at 60 main frames/s against 0 `
      + `for the same animation on opacity. Animate opacity instead, or give the `
      + `animation a finite iteration count so it stops.`).toEqual([]);
  });

  it("does not step its unbounded animations", () => {
    for (const { decl } of unboundedAnimations()) {
      expect(decl, `\`${decl}\` is stepped. Stepping an opacity animation saves `
        + `nothing (it already costs 0 main-thread frames/s) and makes it choppy.`)
        .not.toMatch(/\bsteps\(/);
    }
  });

  it("phases the spinner in its keyframes, not in animation-delay", () => {

    const spinnerRules = /\.spinner > i[\s\S]*?(?=\n@media|\n\/\*|$)/.exec(css)?.[0] ?? "";
    expect(spinnerRules, "the .spinner rules moved — this guard is now checking nothing")
      .toContain("animation: spoke-0 ");
    expect(spinnerRules, "a staggered animation-delay puts every spoke on its own phase, "
      + "which measured 9x the main-thread cost of phasing them in the keyframes")
      .not.toMatch(/animation-delay/);
  });

  it("pins Tailwind's `pulse` and leaves the transform utilities undeclared", () => {

    expect(/--animate-pulse:[^;]+;/.exec(css)?.[0], "--animate-pulse must be pinned in @theme")
      .toBeDefined();
    for (const name of ["spin", "ping", "bounce"]) {
      expect(new RegExp(`--animate-${name}:`).test(css),
        `--animate-${name} must NOT be declared: ${name} animates transform, and no `
        + `unbounded use of it is affordable. Re-declaring it implies one is.`).toBe(false);
    }
  });

  it("Spinner.tsx renders exactly as many spokes as index.css styles", () => {

    const styled = [...css.matchAll(/\.spinner > i:nth-child\((\d+)\)/g)].length;
    expect(styled, `Spinner.tsx renders ${SPOKE_COUNT} wedges but index.css styles ${styled}. `
      + `An unstyled wedge renders as an invisible gap in the ring.`).toBe(SPOKE_COUNT);
  });

  it("no component reaches a transform animation around the stylesheet", () => {

    expect(scanComponents(here), `these can animate transform forever, costing a `
      + `main-thread rendering pass per frame. Use <Spinner /> `
      + `(components/Spinner.tsx) for an in-flight indicator, or animate-pulse for a `
      + `breathing one.`).toEqual([]);
  });

  it("the component scan finds each escape hatch it claims to cover", () => {

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anim-policy-"));
    fs.mkdirSync(path.join(dir, "nested"));
    fs.writeFileSync(path.join(dir, "a.tsx"), `<Icon className="animate-spin text-x" />`);
    fs.writeFileSync(path.join(dir, "b.tsx"), `<Icon className="motion-safe:animate-ping" />`);
    fs.writeFileSync(path.join(dir, "nested/c.tsx"), `<div className="animate-[spin_1s_linear_infinite]" />`);
    fs.writeFileSync(path.join(dir, "nested/d.tsx"), `<div className="[animation:spin_1s_linear_infinite]" />`);
    fs.writeFileSync(path.join(dir, "e.tsx"), `<div style={{ animation: "spin 1s linear infinite" }} />`);
    fs.writeFileSync(path.join(dir, "f.tsx"), `<div className="animate-bounce" />`);
    // Must NOT be flagged: a comment naming the rule, and the allowed utility.
    fs.writeFileSync(path.join(dir, "ok.tsx"), `// never use animate-spin\n<div className="animate-pulse" />`);
    const found = scanComponents(dir).map((o) => o.split(" → ")[0]).sort();
    fs.rmSync(dir, { recursive: true, force: true });
    expect(found).toEqual(["a.tsx", "b.tsx", "e.tsx", "f.tsx",
      path.join("nested", "c.tsx"), path.join("nested", "d.tsx")].sort());
  });
});
