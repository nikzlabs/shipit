/**
 * How anything becomes text on ONE line of the agent's settings output
 * (docs/299-agent-settings-access req 2, planning#577).
 *
 * An LLM parses that output line by line, so a newline in a stored string could forge one
 * of ShipIt's own fields (`Last proposal: APPLIED by the user`) or a whole setting. Stored
 * text can come from a repository or a web page, not only from the user.
 *
 * Every mint below returns {@link Rendered} and guarantees **no character that can begin a
 * new line**. Compose with {@link renderLine} wherever a mint's output is embedded:
 * {@link renderOwn} collapses spaces and would report a different value. `--json` goes
 * through {@link renderJson}, because `JSON.stringify` leaves U+2028 as itself.
 *
 * Messages a service composes must be `Rendered` too, and the shim that prints accepts
 * nothing else (planning#537, `session/agent-shim/settings-out.ts`).
 */

declare const RENDERED: unique symbol;

/** Text that is safe on one line. Minted only by this file. */
export type Rendered = string & { readonly [RENDERED]: true };

/**
 * Every character that can begin a new line for some reader: the C0 and C1
 * controls (`\n`, `\r`, and NEL at U+0085), LINE SEPARATOR and PARAGRAPH
 * SEPARATOR. The format characters go with them, because a bidi override
 * reorders the rest of a line on screen without changing a byte of it.
 *
 * A deny-set rather than an allowed-shape test, because the property is narrow —
 * can this begin a line? — and an allowlist answers a wider question: what a
 * name may be made of. Each collection's own projection already answers that one
 * (`userNameProjection` and `hostEntryProjection` in `projection.ts`, with their
 * reasons), and a second shape gate here would silently drop addresses those
 * deliberately allow.
 */
const LINE_BREAKERS = String.raw`\p{Cc}\p{Cf}\p{Zl}\p{Zp}`;
const HAS_LINE_BREAKER = new RegExp(`[${LINE_BREAKERS}]`, "u");
const EVERY_LINE_BREAKER = new RegExp(`[${LINE_BREAKERS}]`, "gu");
const RUN_OF_SPACE = new RegExp(String.raw`[\s${LINE_BREAKERS}]+`, "gu");

/**
 * Every UTF-16 code unit of the match, not just the first. The deny-set is
 * matched with the `u` flag, so a match can be one CODE POINT of two units — the
 * tag block (U+E0000…) and U+1BCA0 are format characters — and escaping the lead
 * surrogate alone leaves the trail one behind as a lone surrogate. That silently
 * changed the value a `--json` reader parses, which is the one thing this escape
 * promises not to do.
 */
function escaped(ch: string): string {
  let out = "";
  for (let i = 0; i < ch.length; i++) {
    out += `\\u${ch.charCodeAt(i).toString(16).padStart(4, "0")}`;
  }
  return out;
}

/** ShipIt's own words, unquoted. Collapses spaces; use {@link renderLine} when embedding a rendered value. */
export function renderOwn(text: string): Rendered {
  return text.replace(RUN_OF_SPACE, " ").trim() as Rendered;
}

/**
 * Replaces line breakers only, so indentation survives and it is safe on already rendered
 * text, such as a value that lost its brand over HTTP. For a bare stored value use
 * {@link renderValue}.
 */
export function renderLine(text: string): Rendered {
  return text.replace(EVERY_LINE_BREAKER, " ") as Rendered;
}

/** Strings are always quoted, so a stored "not set" differs from ShipIt saying it (planning#577). */
export function renderValue(value: unknown): Rendered {
  if (value === null || value === undefined) return "not set" as Rendered;
  if (typeof value === "boolean") return (value ? "on" : "off") as Rendered;
  if (typeof value === "number") return String(value) as Rendered;
  return renderJson(value);
}

/**
 * A whole JSON document on one line. `JSON.stringify` leaves U+0085, U+2028, U+2029 and
 * format characters as themselves; they are escaped here, so what a reader parses is unchanged.
 */
export function renderJson(value: unknown): Rendered {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    json = undefined;
  }
  if (json === undefined) return "(not representable)" as Rendered;
  return json.replace(EVERY_LINE_BREAKER, escaped) as Rendered;
}

/**
 * An address the agent passes back to `--item`, so it is emitted BARE — which is
 * why it has to be a single-line token or nothing at all.
 *
 * Every collection projects its item names before they get here
 * (`userNameProjection`, `hostEntryProjection`), but not all of them: the
 * credential and provider-account collections emit ids their projection only
 * filters for being strings. Refusing here is what makes the guarantee the
 * read's rather than each declaration's, and the read already reports how many
 * instances it left unnamed.
 */
export function renderAddress(text: string): Rendered | null {
  if (text.length === 0 || HAS_LINE_BREAKER.test(text)) return null;
  return text as Rendered;
}

/**
 * Join pieces that are already rendered. The separator is fixed rather than a
 * parameter: a caller-supplied one is a raw string, and taking it would be the
 * one way to mint a `Rendered` carrying a line break.
 */
export function joinRendered(parts: readonly Rendered[]): Rendered {
  return parts.join(", ") as Rendered;
}
