/**
 * The highlight.js languages ShipIt registers. The full build is about 1 MB, and
 * `highlightAuto` runs every grammar it is given.
 * {@link HIGHLIGHT_LANGUAGES} is what a fence may name. {@link AUTO_DETECT_SUBSET} is what an
 * unlabelled fence is guessed across; it leaves out c, cpp and csharp, because they are
 * quadratic on prose. So unlabelled C, C++ and C# are colored as another language or not at
 * all, on purpose.
 * Prefer {@link languageFromPath} when a path is known: it costs one pass instead of one per
 * grammar.
 */

import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import dart from "highlight.js/lib/languages/dart";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

const LANGUAGE_DEFINITIONS = {
  bash,
  c,
  cpp,
  csharp,
  css,
  dart,
  diff,
  dockerfile,
  go,
  ini,
  java,
  javascript,
  json,
  kotlin,
  markdown,
  php,
  plaintext,
  python,
  ruby,
  rust,
  scss,
  shell,
  sql,
  swift,
  typescript,
  xml,
  yaml,
} as const;

for (const [name, definition] of Object.entries(LANGUAGE_DEFINITIONS)) {
  hljs.registerLanguage(name, definition);
}

export const HIGHLIGHT_LANGUAGES: readonly string[] = Object.keys(LANGUAGE_DEFINITIONS);

type RegisteredLanguage = keyof typeof LANGUAGE_DEFINITIONS;

const AUTO_DETECT_SUBSET: RegisteredLanguage[] = [
  "bash", "css", "dart", "diff", "dockerfile", "go", "ini", "java",
  "javascript", "json", "kotlin", "markdown", "php", "plaintext", "python",
  "ruby", "rust", "scss", "shell", "sql", "swift", "typescript", "xml", "yaml",
];

/**
 * Above this many characters an unlabelled block is not guessed. It keeps the worst measured
 * guess near 100 ms (docs/265-transcript-render-cost).
 * Named languages are not capped. Naming c, cpp or csharp does not make them linear on prose,
 * but real code is near-linear (200 KB of C took under a second), and a cap that helped would
 * be about 4,000 characters, which would strip ordinary C files.
 */
const AUTO_DETECT_MAX_CHARS = 12_000;

/** Test-only: the auto-detect policy, so a guard cannot drift from it. */
export const AUTO_DETECT = {
  LANGUAGES: AUTO_DETECT_SUBSET as readonly string[],
  MAX_CHARS: AUTO_DETECT_MAX_CHARS,
} as const;

const EXTENSION_LANGUAGES: Record<string, RegisteredLanguage> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  json: "json", jsonc: "json",
  html: "xml", htm: "xml", xml: "xml", svg: "xml", vue: "xml",
  css: "css", scss: "scss",
  py: "python", rb: "ruby", go: "go", rs: "rust", php: "php",
  java: "java", kt: "kotlin", kts: "kotlin", swift: "swift", cs: "csharp", dart: "dart",
  c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp",
  sh: "bash", bash: "bash", zsh: "bash",
  md: "markdown", markdown: "markdown",
  yaml: "yaml", yml: "yaml",
  sql: "sql",
  toml: "ini", ini: "ini", cfg: "ini", conf: "ini",
  diff: "diff", patch: "diff",
  txt: "plaintext",
};

const FILENAME_LANGUAGES: Record<string, RegisteredLanguage> = {
  dockerfile: "dockerfile",
  ".bashrc": "bash",
  ".zshrc": "bash",
  ".env": "ini",
};

/**
 * The highlight.js language for a file path, or `null` when nothing is known.
 *
 * `null` means "do not guess from the path" — the caller decides whether to fall
 * back to auto-detection or to plain text.
 */
export function languageFromPath(filePath: string): RegisteredLanguage | null {
  const fileName = filePath.split(/[/\\]/).pop()?.toLowerCase() ?? "";
  if (!fileName) return null;

  const byName = FILENAME_LANGUAGES[fileName];
  if (byName) return byName;

  const dot = fileName.lastIndexOf(".");
  const ext = dot > 0 ? fileName.slice(dot + 1) : "";
  const byExtension = EXTENSION_LANGUAGES[ext];
  if (byExtension) return byExtension;

  const stem = fileName.startsWith(".")
    ? `.${fileName.slice(1).split(".")[0]}`
    : (fileName.split(".")[0] ?? "");
  return FILENAME_LANGUAGES[stem] ?? null;
}

/**
 * Highlights `code` as `language`, or guesses across {@link AUTO_DETECT_SUBSET} when no
 * language is given. Returns `null` (render as plain text) for an unregistered language, for an
 * unlabelled block above {@link AUTO_DETECT_MAX_CHARS}, and when a grammar throws, because
 * highlighting must not take the transcript down. An unregistered name is not guessed: the
 * caller already said what it is.
 */
export function highlightCode(code: string, language?: string | null): string | null {
  try {
    if (language) {
      return hljs.getLanguage(language) ? hljs.highlight(code, { language }).value : null;
    }
    if (code.length > AUTO_DETECT_MAX_CHARS) return null;
    // Passed without a copy: `highlightAuto` does not mutate the shared list.
    return hljs.highlightAuto(code, AUTO_DETECT_SUBSET).value;
  } catch {
    return null;
  }
}

export { hljs };
