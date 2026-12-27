import { redactCredentials } from "../credential-redaction.js";
import {
  joinRendered,
  renderAddress,
  renderOwn,
  renderValue,
  type Rendered,
} from "./rendered.js";
import type {
  AnySettingDeclaration,
  Projection,
  RefusalReason,
} from "./types.js";

/**
 * What a declaration is allowed to say about its value, and how that reads as
 * one line (docs/299-agent-settings-access req 2, plan.md → `emits` is an
 * allowlist of derived values).
 *
 * **Every output path starts here.** The stored value never reaches a reader:
 * `projectSetting` is what produces the emitted value, and `formatSetting`
 * takes that outcome rather than the raw value, so a formatter cannot be the
 * one place a token escapes.
 */

export type ProjectionOutcome =
  | { readonly readable: true; readonly value: unknown }
  | { readonly readable: false; readonly reason: RefusalReason; readonly explanation: string };

const REFUSAL_SENTENCES: Record<RefusalReason, string> = {
  secret: "This holds credential material, so ShipIt reports only whether it is configured.",
  // Named for the OAuth case and true of more than it: an SSH destination is
  // inert until its public line is installed on the server, which is the same
  // shape of refusal — an act outside ShipIt that no click here can perform.
  // The sentence says the shape and then both instances, because it is the whole
  // of what the agent is told; the declaration's comments never reach it.
  external_flow:
    "Finishing this takes an act ShipIt cannot perform for you, outside ShipIt — a sign-in on the "
    + "provider's own site, or installing a key on the server.",
  browser_local:
    "Set in the browser; ShipIt's server does not hold this value.",
  unsafe_to_display:
    "A proposal card could not show the full effect of this change, so it is not offered.",
};

/** The sentence `list`, `get` and a refused propose all say. */
export function refusalSentence(reason: RefusalReason): string {
  return REFUSAL_SENTENCES[reason];
}

/** "Configured" is the whole of what a secret-bearing value may say. */
function isConfigured(raw: unknown): boolean {
  if (raw === null || raw === undefined || raw === false) return false;
  if (typeof raw === "string") return raw.trim().length > 0;
  if (Array.isArray(raw)) return raw.length > 0;
  if (typeof raw === "object") return Object.keys(raw).length > 0;
  return true;
}

function applyProjection(emits: Projection, raw: unknown): ProjectionOutcome {
  switch (emits.kind) {
    case "plain":
    case "user_text":
      return { readable: true, value: raw ?? null };
    case "user_name":
      return { readable: true, value: userNameProjection(raw) };
    case "configured_only":
      return { readable: true, value: { configured: isConfigured(raw) } };
    case "derived":
      return { readable: true, value: emits.project(raw) ?? null };
    case "withheld":
      return { readable: false, reason: emits.reason, explanation: refusalSentence(emits.reason) };
  }
}

/**
 * The emitted value for one setting. `raw` is the stored value — for an
 * item-addressed declaration, the one field of the one item, not the item.
 */
export function projectSetting(
  declaration: AnySettingDeclaration,
  raw: unknown,
): ProjectionOutcome {
  return applyProjection(declaration.emits, raw);
}

/**
 * Takes the projected outcome, never the declaration's stored value, which would bypass
 * the projection. The result is {@link Rendered}, so nothing downstream can shorten or
 * reformat it (planning#577). Notes and effect details are `Rendered` too, because a
 * stored fact can sit inside ShipIt's own sentence (`settings-read.ts`).
 */
export function formatSetting(
  declaration: AnySettingDeclaration,
  outcome: ProjectionOutcome,
): Rendered {
  if (!outcome.readable) return renderOwn(outcome.explanation);
  if (declaration.emits.kind === "configured_only") {
    return renderOwn(
      (outcome.value as { configured: boolean }).configured ? "configured" : "not configured",
    );
  }
  if (Array.isArray(outcome.value)) {
    return outcome.value.length === 0
      ? renderOwn("empty")
      : joinRendered(outcome.value.map(renderValue));
  }
  return renderValue(outcome.value);
}

/**
 * A name the user chose, emitted only when it is shaped like a name: a URL can carry a
 * credential, and secret and role names accept one on write. It is not a secret
 * scanner, so a secret typed as a name passes (docs/299-agent-settings-access, plan.md).
 *
 * Emitted verbatim, never normalized: the name is the address a change names, and the
 * stores look it up exactly.
 */
const NAME_MAX = 200;
const USER_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._+()[\]-]*$/u;

export function userNameProjection(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > NAME_MAX) return null;
  // The regex admits a trailing space; `--item` is trimmed, so it could not come back.
  if (raw !== raw.trim()) return null;
  return USER_NAME.test(raw) ? raw : null;
}

/**
 * Stored names a message may repeat back, and how many it may not: no message
 * interpolates a stored value that did not come through the projection door
 * (docs/299-agent-settings-access req 2, plan.md → `emits` is an allowlist of
 * derived values). A role name is arbitrary user text — `role-settings.ts`
 * takes any non-blank string within a length limit — so one shaped like
 * `https://user:TOKEN@host` is storable, and the read emits no item for it.
 *
 * Shared by settings refusals, `shipit agent run --role` and `shipit session create
 * --role`.
 *
 * Each surviving name also goes through {@link renderAddress}, so the result is
 * {@link Rendered} and the whole message it lands in can be too. A name is the
 * ADDRESS the reader passes back, so it is emitted verbatim rather than
 * flattened: one that could start a line of its own is counted with the
 * withheld instead.
 */
export function namesForMessage(names: readonly string[]): Rendered {
  const shown: Rendered[] = [];
  for (const raw of names) {
    const projected = userNameProjection(raw);
    const address = projected === null ? null : renderAddress(projected);
    if (address !== null) shown.push(address);
  }
  const withheld = names.length - shown.length;
  if (shown.length === 0 && withheld === 0) return renderOwn("none");
  if (withheld === 0) return joinRendered(shown);
  const rest = renderOwn(
    `${shown.length > 0 ? "and " : ""}${withheld} ShipIt does not name back`,
  );
  return joinRendered([...shown, rest]);
}

/**
 * A collection of items the user names — roles, MCP servers. Each entry is
 * either the name itself or an object carrying one, and each goes through
 * {@link userNameProjection}, so an item the gate refuses is named by nothing
 * and `settings-read.ts` produces no item for it.
 */
export function userNamesProjection(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => (typeof entry === "string" ? entry : (entry as { name?: unknown })?.name))
    .map(userNameProjection)
    .filter((name): name is string => name !== null);
}

/**
 * An allowlist entry, but only when it is shaped like a host — a leading dot
 * for a subdomain match, then labels. The dialog stores any text, so a pasted URL
 * is possible; it matches no host and may carry a credential, so it is not emitted.
 * An underscore is common in tokens, so a name with one must also end in a domain.
 *
 * Unlike {@link userNameProjection} this one may normalize, because the store
 * normalizes identically: `EgressAllowlistStore` puts every entry through
 * `normalizeHost` on the way in and on the way to a match, so an emitted entry
 * is the stored row and addresses it back.
 */
const HOST_ENTRY = /^\.?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const UNDERSCORE_HOST_ENTRY = /^\.?(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z]{2,24}$/;

export function hostEntryProjection(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const entry = raw.trim().toLowerCase();
  if (HOST_ENTRY.test(entry)) return entry;
  return UNDERSCORE_HOST_ENTRY.test(entry) && redactCredentials(raw).redactedCount === 0 ? entry : null;
}

/**
 * An SSH destination's address, when it is shaped like one. `hostEntryProjection` would
 * refuse an IPv6 literal (docs/305-ssh-hosts req 12) and admit a leading dot. The store
 * normalizes identically, so an emitted address is the stored one.
 */
// A colon is admitted only because an IPv6 literal is made of them; it may
// begin and end the address (`::1`, `2001:db8::`) but a dot or a dash may not.
const SSH_ADDRESS = /^[a-z0-9]$|^[a-z0-9:][a-z0-9.:-]*[a-z0-9:]$/;

export function sshAddressProjection(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const address = raw.trim().toLowerCase();
  if (address.length === 0 || address.length > 253) return null;
  return SSH_ADDRESS.test(address) ? address : null;
}

/**
 * The remote account name, emitted verbatim because the signer compares it exactly.
 * `userNameProjection` would refuse a leading underscore.
 */
const SSH_USER = /^[A-Za-z0-9._-]{1,64}$/;

export function sshUserProjection(raw: unknown): string | null {
  return typeof raw === "string" && SSH_USER.test(raw) ? raw : null;
}

/**
 * The host an MCP URL is reachable at, and nothing else of it: userinfo, path,
 * query and fragment are where a token travels (plan.md's worked pair refuses a
 * URL change for the same reason).
 */
export function mcpUrlProjection(raw: unknown): unknown {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    return { scheme: url.protocol.replace(":", ""), host: url.host };
  } catch {
    // An unparseable URL is still a string the user typed, so it says nothing.
    return { scheme: null, host: null };
  }
}
