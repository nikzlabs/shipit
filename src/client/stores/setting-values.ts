/**
 * The generic value record behind the generated settings rows
 * (docs/308-data-driven-settings plan.md → One reader, → The renderer): which
 * settings it holds, how a browser value is encoded, and the named store field
 * each one is also held in.
 */

import {
  ALL_SETTINGS,
  isPayloadDeclaration,
  type AnySettingDeclaration,
  type OwnRouteStore,
  type SettingTab,
  type SettingValueKind,
} from "../../server/shared/settings-catalogue/index.js";

/**
 * The tabs whose rows are generated, and so the settings this record holds.
 *
 * A tab joins the list in the slice that moves its hydration here; until then
 * its values stay with the named store fields and their own setters, because a
 * half-converted tab either duplicates a control or renders a row that cannot
 * save (inventory.md P18).
 *
 * **Generated is not the same as recorded, and the `project-*` tabs are
 * where the two come apart** (slice 7). Every Project Settings value belongs to
 * one repository rather than to the install, and this record is keyed by setting
 * alone — so a repo-scoped value in it would be the previous repository's the
 * moment the dialog is opened for another. All five are `bespoke` and so fail
 * {@link sharedValue}: they are rows, read and written through the repository
 * store, and none of them enters the record.
 */
export const GENERATED_TABS: readonly SettingTab[] =
  ["advanced", "network", "instructions", "git", "voice", "integrations", "keyboard",
   "services", "roles", "project-deployments", "project-secrets", "project-preview", "project-appearance"];

/** The stores `saveSetting` can write. */
const WRITABLE_STORES: ReadonlySet<string> = new Set([
  "credential-store", "system-prompt-file", "git-config", "browser", "own-route",
]);

/**
 * The value kinds the control table has a control for, except `text`, whose
 * control is chosen by the store rather than by the kind — see {@link hasControl}.
 */
const GENERATED_KINDS: ReadonlySet<SettingValueKind> = new Set<SettingValueKind>([
  "bool", "enum", "gitIdentity", "number",
]);

const TEXT_STORES: ReadonlySet<string> = new Set(["system-prompt-file", "credential-store"]);

/**
 * Whether the renderer has a control for this declaration.
 *
 * **For `text` the store decides** (plan.md → The renderer): the prompt files
 * hold prose and get a large textarea, the credential store holds a short value
 * and gets a one-line box, and text over any other store has no control, so it
 * is not a generated row.
 */
function hasControl(declaration: AnySettingDeclaration): boolean {
  if (declaration.type.kind === "text") return TEXT_STORES.has(declaration.store.kind);
  return GENERATED_KINDS.has(declaration.type.kind);
}

/**
 * `localStorage` holds text, and a boolean `type.read()` on text gives the default, which would
 * reset every saved boolean.
 */
interface BrowserCodec {
  decode(raw: string, declaration: AnySettingDeclaration): unknown;
  encode(value: unknown): string;
}

const BROWSER_CODECS: Partial<Record<SettingValueKind, BrowserCodec>> = {
  bool: {
    // `String(enabled)` is the form every browser boolean is already stored in.
    // Anything else was never written by ShipIt, so it reads as the default.
    decode: (raw, declaration) =>
      raw === "true" ? true : raw === "false" ? false : declaration.type.defaultValue,
    encode: (value) => String(value),
  },
  // A choice and a line of text are stored as themselves, so `read` is already
  // the right reader: it answers the declared default for a stored option the
  // catalogue no longer offers, which is the one thing `getSavedString` did not
  // do — a select whose value is not among its options renders blank.
  enum: { decode: (raw, declaration) => declaration.type.read(raw), encode: String },
  text: { decode: (raw, declaration) => declaration.type.read(raw), encode: String },
  // `String(value)` is the form the speed is already stored in, and the parse has
  // to happen here: `numeric.read` answers its default for a string, so handing
  // it the stored text would reset every saved speed to 1 (P17).
  number: {
    decode: (raw, declaration) => declaration.type.read(Number(raw)),
    encode: String,
  },
};

/**
 * On a generated tab, a declaration with a `component` gets a row; an addressed one without it
 * belongs to a panel.
 */
export function isGeneratedRow(declaration: AnySettingDeclaration): boolean {
  if (!GENERATED_TABS.includes(declaration.tab)) return false;
  if (declaration.component !== undefined) return true;
  return !declaration.address && hasControl(declaration) && sharedValue(declaration);
}

/**
 * False for a component whose write is its own, such as `voice.providerKey`: nothing would
 * hydrate a value recorded for it.
 */
function sharedValue(declaration: AnySettingDeclaration): boolean {
  return WRITABLE_STORES.has(declaration.store.kind) && storable(declaration);
}

/**
 * False for a browser kind with no codec, and for a write-only route, whose value no read could
 * ever fill.
 */
function storable(declaration: AnySettingDeclaration): boolean {
  const { store } = declaration;
  if (store.kind === "own-route" && store.writeOnly) return false;
  return store.kind !== "browser" || declaration.type.kind in BROWSER_CODECS;
}

/** Every generated row, in declaration order — which is the order they render in. */
export const GENERATED_SETTINGS: readonly AnySettingDeclaration[] =
  ALL_SETTINGS.filter(isGeneratedRow);

/** The generated rows whose value the shared reader and writer carry. */
const RECORDED_SETTINGS: readonly AnySettingDeclaration[] =
  GENERATED_SETTINGS.filter(sharedValue);

/**
 * Fixed, not grown on first write: no hydration corrects a value recorded outside this set, and
 * the reader would prefer it.
 */
const RECORD_KEYS: ReadonlySet<string> = new Set(RECORDED_SETTINGS.map((d) => d.key));

export function recordHolds(key: string): boolean {
  return RECORD_KEYS.has(key);
}

/**
 * Compares composites as JSON, which is safe because both sides write their fields in one
 * order.
 */
export function sameSettingValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Where a generated own-route row is written, and read back from (P2). */
export function ownRouteOf(declaration: AnySettingDeclaration): OwnRouteStore | undefined {
  return declaration.store.kind === "own-route" ? declaration.store : undefined;
}

/** The one write every payload setting shares, whichever of the three stores holds it. */
export const SETTINGS_PATH = "/api/settings";

/**
 * The request that stores one setting, built from its declaration. Exported for components that
 * need the response; they must not name the path themselves.
 */
export function settingRequest(
  declaration: AnySettingDeclaration,
  value: unknown,
): { path: string; method: string; body: Record<string, unknown> } | null {
  if (isPayloadDeclaration(declaration)) {
    return { path: SETTINGS_PATH, method: "PUT", body: { [declaration.wire]: value } };
  }
  const route = ownRouteOf(declaration);
  return route
    ? { path: route.path, method: route.method, body: { [route.bodyField]: value } }
    : null;
}

/** Every generated row the settings payload does not carry, so it is read on its own. */
export const OWN_ROUTE_SETTINGS: readonly AnySettingDeclaration[] =
  RECORDED_SETTINGS.filter((d) => d.store.kind === "own-route");

function storageKeyOf(declaration: AnySettingDeclaration): string {
  return (declaration.store as { localStorageKey: string }).localStorageKey;
}

export function readBrowserValue(declaration: AnySettingDeclaration): unknown {
  const codec = BROWSER_CODECS[declaration.type.kind];
  if (!codec) return declaration.type.defaultValue;
  let raw: string | null;
  try {
    raw = localStorage.getItem(storageKeyOf(declaration));
  } catch {
    return declaration.type.defaultValue;
  }
  return raw === null ? declaration.type.defaultValue : codec.decode(raw, declaration);
}

export function writeBrowserValue(declaration: AnySettingDeclaration, value: unknown): void {
  const codec = BROWSER_CODECS[declaration.type.kind];
  if (!codec) return;
  try {
    localStorage.setItem(storageKeyOf(declaration), codec.encode(value));
  } catch {
    // A display preference still works when storage is unavailable.
  }
}

/**
 * The named store fields a browser value is ALSO held in (P1).
 *
 * The 51 lines that read `compactConversation` and its siblings keep reading
 * them, so each stays a view over the record rather than a second copy. A
 * payload setting needs no entry: its field is the declaration's `wire`.
 */
const BROWSER_MIRRORS: Record<string, string> = {
  "advanced.compactConversation": "compactConversation",
  "advanced.notifyOnFinish": "notifyOnFinish",
  "advanced.soundOnFinish": "soundOnFinish",
  "voice.inputEnabled": "voiceInputEnabled",
  "voice.sttProvider": "sttProvider",
  "voice.cleanupEnabled": "cleanupEnabled",
  "voice.language": "voiceLanguage",
  "voice.playbackEnabled": "voicePlaybackEnabled",
  "voice.ttsProvider": "ttsProvider",
  "voice.ttsVoice": "ttsVoice",
  "voice.ttsSpeed": "ttsSpeed",
  "voice.handsFree": "voiceHandsFree",
};

export function mirrorFieldOf(declaration: AnySettingDeclaration): string | undefined {
  return declaration.wire ?? BROWSER_MIRRORS[declaration.key];
}

/** The record as the page loads: the browser's own values, and the declared defaults. */
export function initialSettingValues(): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const declaration of RECORDED_SETTINGS) {
    values[declaration.key] = declaration.store.kind === "browser"
      ? readBrowserValue(declaration)
      : declaration.type.defaultValue;
  }
  return values;
}
