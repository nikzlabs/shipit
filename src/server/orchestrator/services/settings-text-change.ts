import type { SettingsProposalDiffLine, SettingsProposalTextChange } from "../../shared/types.js";

/**
 * A prose change, shown as a full-context line diff with every line of both versions
 * (docs/299-agent-settings-access req 9).
 */

/**
 * Characters one chip can show. A longer value is refused, or shown as a full-context
 * diff up to {@link CARD_TEXT_MAX} if it is prose (req 9).
 */
export const CARD_VALUE_MAX = 200;

/**
 * Characters per side. Lower than the dialog's `maxLength` on purpose: this bounds
 * what a user can review before the click.
 */
export const CARD_TEXT_MAX = 10_000;

/**
 * And how many lines the two versions may come to between them.
 *
 * The character bound alone does not bound the card: 10,000 single-character
 * lines a side is a 300 KB diff and 20,000 rendered rows, since a diff line
 * costs far more than the character it carries. It is a reviewability bound
 * either way — nobody checks a thousand lines before clicking — and prose at
 * `CARD_TEXT_MAX` comes to a couple of hundred.
 */
export const CARD_TEXT_LINES_MAX = 1_000;

/**
 * Bounds the O(n·m) table. The caller's line limit refuses a change this large, but
 * only after the diff is built.
 */
const MAX_DIFF_CELLS = 1_000_000;

/**
 * Characters whose rendering differs from their content. Bidi controls reorder the
 * displayed text, so the card would show other text than Apply writes. `IGNORABLE` is
 * a Unicode property, because a hand-listed range misses some; `hasInvisible` allows
 * variation selectors, because emoji use them.
 */
const BIDI = /[\u202A-\u202E\u2066-\u2069]/;
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;
// Tab, carriage return and newline are the three that are part of prose.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;

function hasInvisible(text: string): boolean {
  for (const [match] of text.matchAll(IGNORABLE)) {
    const code = match.codePointAt(0) ?? 0;
    if (code >= 0xfe00 && code <= 0xfe0f) continue;
    if (code >= 0xe0100 && code <= 0xe01ef) continue;
    return true;
  }
  return false;
}

/**
 * What is wrong with a value the card cannot show truthfully, or null.
 *
 * It names the class and never quotes the value: the refusal reaches the
 * transcript as tool output, and what was typed can carry a credential.
 */
export function unshowableCharacter(text: string): string | null {
  if (BIDI.test(text)) {
    return "a bidirectional override, which reorders displayed text without changing what is stored";
  }
  if (hasInvisible(text)) return "an invisible formatting character";
  if (CONTROL.test(text)) return "a control character";
  return null;
}

/** ShipIt's own one-line stand-in for prose the card carries in its diff instead. */
export function summarizeText(text: string): string {
  if (text.length === 0) return "empty";
  return `${text.length.toLocaleString("en-US")} characters`;
}

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split("\n");
}

function tag(kind: SettingsProposalDiffLine["kind"], lines: string[]): SettingsProposalDiffLine[] {
  return lines.map((text) => ({ kind, text }));
}

/** The changed middle as removals followed by additions; both versions stay whole. */
function wholeMiddle(before: string[], after: string[]): SettingsProposalDiffLine[] {
  return [...tag("removed", before), ...tag("added", after)];
}

/** Longest common subsequence over the differing middles, backtracked into tagged lines. */
function diffMiddle(before: string[], after: string[]): SettingsProposalDiffLine[] {
  const n = before.length;
  const m = after.length;
  if (n === 0 || m === 0 || n * m > MAX_DIFF_CELLS) return wholeMiddle(before, after);

  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] = before[i] === after[j]
        ? (lcs[(i + 1) * width + j + 1] ?? 0) + 1
        : Math.max(lcs[(i + 1) * width + j] ?? 0, lcs[i * width + j + 1] ?? 0);
    }
  }

  const lines: SettingsProposalDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      lines.push({ kind: "context", text: before[i] ?? "" });
      i++;
      j++;
    } else if ((lcs[(i + 1) * width + j] ?? 0) >= (lcs[i * width + j + 1] ?? 0)) {
      lines.push({ kind: "removed", text: before[i] ?? "" });
      i++;
    } else {
      lines.push({ kind: "added", text: after[j] ?? "" });
      j++;
    }
  }
  lines.push(...tag("removed", before.slice(i)));
  lines.push(...tag("added", after.slice(j)));
  return lines;
}

/**
 * Every line of both versions, tagged. Computed on the server and snapshotted onto the
 * card, so that two client builds cannot show two accounts of one approval.
 */
export function buildTextChange(before: string, after: string): SettingsProposalTextChange {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);

  // Common prefix and suffix are trimmed first so the DP runs over the differing
  // middles only, which is what keeps an edit inside a long document cheap.
  let head = 0;
  while (head < beforeLines.length && head < afterLines.length
    && beforeLines[head] === afterLines[head]) head++;
  let tail = 0;
  while (
    tail < beforeLines.length - head
    && tail < afterLines.length - head
    && beforeLines[beforeLines.length - 1 - tail] === afterLines[afterLines.length - 1 - tail]
  ) tail++;

  const lines = [
    ...tag("context", beforeLines.slice(0, head)),
    ...diffMiddle(
      beforeLines.slice(head, beforeLines.length - tail),
      afterLines.slice(head, afterLines.length - tail),
    ),
    ...tag("context", beforeLines.slice(beforeLines.length - tail)),
  ];

  return {
    lines,
    before: { chars: before.length, lines: beforeLines.length },
    after: { chars: after.length, lines: afterLines.length },
    added: lines.filter((line) => line.kind === "added").length,
    removed: lines.filter((line) => line.kind === "removed").length,
  };
}

/**
 * The two texts a diff was built from. Exact, because the diff is full-context
 * and `splitLines` never yields `[""]`, so joining a side's lines back is the
 * text and not an approximation of it.
 */
export function textChangeSides(change: SettingsProposalTextChange): { before: string; after: string } {
  const side = (skip: SettingsProposalDiffLine["kind"]) =>
    change.lines.filter((line) => line.kind !== skip).map((line) => line.text).join("\n");
  return { before: side("added"), after: side("removed") };
}
