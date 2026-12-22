import type { AgentRegistry } from "../../shared/agent-registry.js";
import {
  allHarnesses,
  harnessForNativeService,
  reasoningOptionsFor,
} from "../../shared/catalogue/index.js";
import type { ModelSelection } from "../../shared/catalogue/types.js";
import {
  ALL_SETTINGS,
  collectionKeyOf,
  findSetting,
  formatSetting,
  hostEntryProjection,
  isPayloadDeclaration,
  joinRendered,
  namesForMessage,
  projectSetting,
  renderLine,
  renderOwn,
  renderValue,
} from "../../shared/settings-catalogue/index.js";
import type {
  AnySettingDeclaration,
  ApplyOutcome,
  Rendered,
} from "../../shared/settings-catalogue/index.js";
import type { PreviewMediaField } from "../../shared/preview-media.js";
import { RESERVED_ROLE_NAME } from "../../shared/types/agent-types.js";
import type { AgentRole, AgentId, RolePinnedParams } from "../../shared/types/agent-types.js";
import type {
  SettingsProposalOperation,
  SettingsProposalCard,
  SettingsProposalSideChange,
  SettingsProposalTarget,
} from "../../shared/types.js";
import type { ChatHistoryManager } from "../chat-history.js";
import { MAX_CREDENTIAL_LABEL_LENGTH } from "../credential-store.js";
import type { CredentialStore } from "../credential-store.js";
import type { SessionManager } from "../sessions.js";
import { releaseResidentsOnStatusCardToggle } from "../resident-spawn-guard.js";
import { markAllSessionStatusesStale } from "./session-status.js";
import { EGRESS_GLOBAL_SCOPE } from "../egress-allowlist-store.js";
import type { EgressAllowlistStore } from "../egress-allowlist-store.js";
import type { AgentMergeClaimStore } from "../agent-merge-claims.js";
import { harnessesForSelection } from "../non-turn-model.js";
import { resolveReviewerPinPatch } from "./reviewer-settings.js";
import { checkRolePinnedParams } from "./roles.js";
import type { RoleValidatorDeps } from "./roles.js";
import type { ReviewerPinPatch } from "./types.js";
import type { ProviderAccountManager } from "../provider-account-manager.js";
import type { RepoStore } from "../repo-store.js";
import type { ServiceManager } from "../service-manager.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import { listConfiguredCredentials } from "../service-routing.js";
import { listCredentialRoutes } from "./credential-routes.js";
import { buildEffectiveAllowlist } from "../egress-allowlist.js";
import { MAX_ENABLED_MCP_SERVERS, validateMcpServerConfig } from "./mcp.js";
import { listServerSignIns } from "./mcp-oauth.js";
import {
  applyCredentialLabel,
  applyEgressGlobalEnabled,
  applyEgressHostAdd,
  applyEgressHostRemove,
  applyGlobalSettings,
  applyMcpServerAdd,
  applyMcpServerEnabled,
  applyMcpServerRemove,
  applyProviderAccountLabel,
  applyReleaseChannel,
  applyRepoSettings,
  credentialLabelDomains,
  domainsForSettingsSave,
  providerAccountDomains,
} from "./settings-apply.js";
import { nonTurnModelSeedCandidate } from "./settings.js";
import type { SaveGlobalSettingsOptions } from "./settings.js";
import {
  egressScopeDomain,
  mcpServerDomain,
  releaseChannelDomain,
  repositoryDomain,
} from "./settings-conflict-domain.js";
import type { ConflictDomain } from "./settings-conflict-domain.js";
import { buildTextChange, CARD_VALUE_MAX, summarizeText } from "./settings-text-change.js";
import { ServiceError } from "./types.js";

/**
 * What a proposal card's Apply button actually runs
 * (docs/299-agent-settings-access req 4).
 *
 * A declaration says a setting MAY be proposed; this says what changing it
 * means. The two are deliberately separate, because a field-level declaration
 * is for **discovery** and is not the mutation unit (plan.md → The unit of a
 * change is the declared operation): picking a role's model rewrites the
 * service, the billing mode and the model id together and re-derives the
 * harness, so the operation is that whole tuple and a field-by-field write
 * would need invalid intermediate states.
 *
 * Three rules hold for every entry here.
 *
 * **The write is the shared layer's, never the store's.** Each operation ends in
 * a `settings-apply.ts` call, so a proposal does the whole act a route does —
 * the durable write, the broadcast, the live refresh — rather than a subset
 * somebody has to remember to complete.
 *
 * **A collection is patched, never replaced.** The agent supplies one field; the
 * current stored object is read here and merged, because the agent cannot see
 * the credential fields inside one and a whole-object write would drop or echo
 * them.
 *
 * **`domains` is a superset of what the write takes.** The decision handler
 * holds them across its baseline check and the write, so the nested acquisition
 * inside `settings-apply.ts` has to be the same set — which is why the payload
 * operations build their options once and derive both from them.
 *
 * A declared-proposable setting with no operation here is refused at propose
 * time, by name. That is the honest answer — the read works, the change does not
 * yet — and it is deliberately not one of the catalogue's four refusal reasons,
 * which describe settings nobody can propose at all.
 */

export type SettingsOperationKind = SettingsProposalOperation;

/** The card's subject: a declaration key plus a concrete address, or nothing. */
export type SettingsOperationTarget = SettingsProposalTarget;

export interface SettingsOperationDeps {
  sseBroadcast: (event: string, data: unknown) => void;
  appWorkspaceDir: string;
  agentRegistry: AgentRegistry;
  credentialStore?: CredentialStore | undefined;
  providerAccountManager?: ProviderAccountManager | undefined;
  egressAllowlistStore?: EgressAllowlistStore | undefined;
  repoStore?: RepoStore | undefined;
  chatHistoryManager?: ChatHistoryManager | undefined;
  runnerRegistry?: SessionRunnerRegistry | undefined;
  agentMergeClaims?: AgentMergeClaimStore | undefined;
  serviceManagers?: Map<string, ServiceManager> | undefined;
  containerManager?: { reloadEgress(sessionId: string): Promise<boolean> } | undefined;
  /** The two enable hooks the settings route supplies; a proposal does the same. */
  prStatusPoller?: { broadcastAllSnapshots(): void; withdrawAllAutoFix(): void } | undefined;
  /** docs/303 — a proposal that turns the status card on marks the stored cards stale, as the dialog does. */
  sessionManager?: SessionManager | undefined;
}

export interface SettingsOperation {
  /**
   * Every stored object this operation writes.
   *
   * Answered BEFORE the lock is taken, from three things that are all settled by
   * then: the target, the stores (a credential id names a row whose service and
   * billing mode are fixed for its life), and the already-validated value a
   * rename needs — it writes the stored object under the new name as well as the
   * old one's.
   */
  domains(
    target: SettingsOperationTarget,
    deps: SettingsOperationDeps,
    value: unknown,
  ): ConflictDomain[];
  /**
   * Refuse before anything is written, in words the card can show. Runs at
   * propose time AND again inside the lock, because a card outlives its turn.
   *
   * {@link Rendered}, because this message is the one the agent reads back on a
   * line of `shipit settings propose` output, and every refusal here names
   * something stored — a role's harness, an MCP server's name, a credential id
   * (planning#537).
   */
  preflight?(
    deps: SettingsOperationDeps,
    target: SettingsOperationTarget,
    value: unknown,
  ): Rendered | null;
  apply(
    deps: SettingsOperationDeps,
    target: SettingsOperationTarget,
    value: unknown,
  ): Promise<ApplyOutcome>;
  /**
   * Everything ELSE this one operation would rewrite, for the card to show; the
   * user approves what the card displays. Re-derived at apply time and compared
   * with the card, because the derivation reads live state the baseline does not
   * cover — a harness can be uninstalled between the two.
   */
  alsoChanges?(
    deps: SettingsOperationDeps,
    target: SettingsOperationTarget,
    value: unknown,
  ): RenderedSideChange[];
  /**
   * How the card words a change that is not a new value — joining or leaving a
   * collection. Absent for a `set`, where the values themselves are the wording.
   */
  wording?: { from: string; to: string };
  /**
   * The stored form of an address the agent typed, so the card names the entry
   * the write will actually make rather than the spelling it arrived in.
   */
  normalizeItem?(item: string): string;
  /**
   * The validated body of an `add` whose entry is more than its address.
   * Throws a `ServiceError` naming what is wrong; absent, an `add` carries none.
   */
  entry?(raw: unknown): unknown;
  /**
   * A `set` whose body may carry a neighbouring field beside the setting's own
   * value — a reviewer slot's level beside its model, so one card pins both
   * (docs/299-agent-settings-access req 14). `read` validates the whole body and
   * throws a `ServiceError` naming what is wrong; `own` is the setting's value
   * alone, which is what the card shows as `to` and the read-back compares. The
   * neighbouring field reaches the card as a side change.
   */
  companion?: {
    read(raw: unknown): unknown;
    own(value: unknown): unknown;
  };
  /** ShipIt's own account of what the click did, for the resolved card. */
  applied(
    target: SettingsOperationTarget,
    display: string,
    declaration: AnySettingDeclaration,
    value: unknown,
  ): string;
}

function requireCredentialStore(deps: SettingsOperationDeps): CredentialStore {
  if (!deps.credentialStore) {
    throw new ServiceError(503, "This install has no credential store, so nothing can be written to it.");
  }
  return deps.credentialStore;
}

function egressDeps(deps: SettingsOperationDeps) {
  if (!deps.egressAllowlistStore) {
    throw new ServiceError(503, "This install has no egress allowlist store, so nothing can be written to it.");
  }
  return {
    sseBroadcast: deps.sseBroadcast,
    egressAllowlistStore: deps.egressAllowlistStore,
    credentialStore: deps.credentialStore,
    ...(deps.containerManager ? { containerManager: deps.containerManager } : {}),
  };
}

/**
 * A text setting's value. Validation has already established it is a string, so
 * anything else is a caller that skipped it — and stringifying an object here
 * would write "[object Object]" into a role's own words.
 */
function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * A side change whose two values went through the catalogue's rendering door.
 * The card's own type says `string` — it is the client's too — so this is what
 * carries the guarantee up to `requireShowable` (planning#577).
 */
export interface RenderedSideChange extends SettingsProposalSideChange {
  from: Rendered;
  to: Rendered;
}

/**
 * One neighbouring field, through the same door `from` and `to` go through. A
 * field whose declaration has gone throws rather than being dropped: showing
 * less than the operation writes is what this exists to prevent.
 *
 * Prose past a chip is shown as a diff, by the rule the main change follows
 * (req 9); the bounds on that diff are checked where the card is written.
 */
function sideChange(key: string, from: unknown, to: unknown): RenderedSideChange | null {
  const declaration = findSetting(key);
  if (!declaration) {
    throw new ServiceError(
      400,
      `Applying this would also change ${key}, which ShipIt no longer declares, so a card cannot `
        + "show its whole effect.",
    );
  }
  const show = (raw: unknown): Rendered =>
    formatSetting(declaration, projectSetting(declaration, raw ?? null));
  const before = show(from);
  const after = show(to);
  if (before === after) return null;
  const change = { key: declaration.key, label: declaration.label, from: before, to: after };
  if (declaration.type.kind !== "text"
    || (before.length <= CARD_VALUE_MAX && after.length <= CARD_VALUE_MAX)) {
    return change;
  }
  const text = (raw: unknown): string => (typeof raw === "string" ? raw : "");
  return {
    ...change,
    from: renderOwn(summarizeText(text(from))),
    to: renderOwn(summarizeText(text(to))),
    textChange: buildTextChange(text(from), text(to)),
  };
}

function sideChanges(changes: (RenderedSideChange | null)[]): RenderedSideChange[] {
  return changes.filter((change): change is RenderedSideChange => change !== null);
}

function settingIs(
  target: SettingsOperationTarget,
  display: string,
  declaration: AnySettingDeclaration,
): string {
  const instance = target.item ? ` · ${echoSupplied(target.item)}` : "";
  return `${declaration.label}${instance} is ${display}`;
}

/**
 * ShipIt's account of what an applied card did.
 *
 * A prose card's `display` is a character count, so `settingIs` would resolve it
 * to "Your Instructions is 305 characters" — true, and saying nothing about what
 * the user just approved. The shape of the edit is what the scrollback wants
 * (docs/299-agent-settings-access req 9). It overrides every operation's own
 * wording, which today costs nothing: `textChange` exists only for a `set` on a
 * prose declaration, and none of the bespoke-worded operations is one.
 */
export function appliedOutcome(
  operation: SettingsOperation,
  target: SettingsOperationTarget,
  card: SettingsProposalCard,
  declaration: AnySettingDeclaration,
  value: unknown,
): string {
  if (!card.textChange) return operation.applied(target, card.to, declaration, value);
  const instance = target.item ? ` · ${echoSupplied(target.item)}` : "";
  return `${declaration.label}${instance} changed `
    + `(+${card.textChange.added} −${card.textChange.removed})`;
}

/**
 * An address the CALLER supplied, echoed back so the refusal says which one it
 * means. Reflected input rather than a stored value, so the shortening is
 * presentation hygiene and not req 2's defence — the same treatment
 * `settings-read.ts` gives a key it does not know (plan.md → Reflected input is
 * not this rule's business).
 *
 * The flattening IS the defence, and it goes through {@link renderOwn} rather
 * than its own `\s+` sweep: `\s` leaves U+0085 and every format character as
 * themselves, and both begin a line for some reader (planning#537).
 */
const SUPPLIED_ECHO_MAX = 80;

export function echoSupplied(supplied: string): Rendered {
  const flat = renderOwn(supplied);
  return flat.length > SUPPLIED_ECHO_MAX ? renderLine(`${flat.slice(0, SUPPLIED_ECHO_MAX)}…`) : flat;
}

// ---------------------------------------------------------------------------
// The global settings payload, and the panels that save through it
// ---------------------------------------------------------------------------

function saveOptions(
  deps: SettingsOperationDeps,
  patch: Partial<SaveGlobalSettingsOptions>,
): SaveGlobalSettingsOptions {
  const sessionManager = deps.sessionManager;
  return {
    ...(deps.providerAccountManager ? { providerAccountManager: deps.providerAccountManager } : {}),
    // The hooks the settings route supplies. A proposal that turns auto-fix
    // CI on has to do what the dialog does, or the feature stays asleep until
    // something else broadcasts.
    ...(deps.prStatusPoller
      ? {
          onAutoResolveConflictsEnabled: () => deps.prStatusPoller?.broadcastAllSnapshots(),
          onAutoFixCiEnabled: () => deps.prStatusPoller?.broadcastAllSnapshots(),
          onAutoFixCiDisabled: () => deps.prStatusPoller?.withdrawAllAutoFix(),
        }
      : {}),
    ...(sessionManager
      ? {
          onSessionStatusCardEnabled: () => {
            void markAllSessionStatusesStale({ sessionManager });
          },
        }
      : {}),
    ...(deps.runnerRegistry
      ? {
          onSessionStatusCardToggled: (enabled: boolean) => {
            if (deps.runnerRegistry) {
              releaseResidentsOnStatusCardToggle(deps.runnerRegistry, enabled);
            }
          },
        }
      : {}),
    ...patch,
    // Last, so a built patch cannot displace what the write runs against.
    agentRegistry: deps.agentRegistry,
    appWorkspaceDir: deps.appWorkspaceDir,
    credentialStore: requireCredentialStore(deps),
  };
}

/**
 * A save built from the target, used for BOTH the domains and the write.
 *
 * One function rather than two because the lock the decision handler holds has
 * to be the set `applyGlobalSettings` will ask for: deriving them from separate
 * code is how the two drift and the nested acquisition throws.
 */
type SaveBuilder = (
  deps: SettingsOperationDeps,
  target: SettingsOperationTarget,
  value: unknown,
) => Partial<SaveGlobalSettingsOptions>;

/**
 * The domains a save of this shape takes. `domainsForSettingsSave` reads the
 * option KEYS and the role names and never touches a store, so the same patch
 * shape answers before the write is built and after.
 */
function domainsOfSave(patch: Partial<SaveGlobalSettingsOptions>): ConflictDomain[] {
  return domainsForSettingsSave(patch as SaveGlobalSettingsOptions);
}

function savingOperation(
  build: SaveBuilder,
  domainsOf: SettingsOperation["domains"],
  opts: { preflight?: SettingsOperation["preflight"] } = {},
): SettingsOperation {
  return {
    domains: domainsOf,
    ...(opts.preflight ? { preflight: opts.preflight } : {}),
    async apply(deps, target, value) {
      const { outcome } = await applyGlobalSettings(deps, saveOptions(deps, build(deps, target, value)));
      return outcome;
    },
    applied: settingIs,
  };
}

// Roles ---------------------------------------------------------------------

function storedRole(deps: SettingsOperationDeps, name: string | undefined): AgentRole | undefined {
  if (!name) return undefined;
  return requireCredentialStore(deps).getRole(name);
}

/**
 * The whole role, with one field replaced — the server-side merge that keeps a
 * proposal from having to send a role object it cannot see all of. `params` is
 * required by the write, and carrying the stored one through is what keeps the
 * reserved `reviewer` role automatic and every other role pinned.
 */
function roleWrite(role: AgentRole, patch: Partial<AgentRole>): Record<string, unknown> {
  return {
    previousName: role.name,
    description: role.description ?? "",
    prompt: role.prompt ?? "",
    params: role.params,
    ...patch,
  };
}

type RolePatch = (role: AgentRole, value: unknown, deps: SettingsOperationDeps) => Partial<AgentRole>;

/**
 * Refuse what the write would refuse, BEFORE the card is posted.
 *
 * It runs the same patch the apply runs and puts the params it produces through
 * the role validator with purpose `"save"` — the check the dialog's own save
 * does. That is what keeps a card from being posted for a harness that does not
 * exist or a level the selection does not offer, and it is deliberately the
 * `"save"` purpose: credential eligibility is skipped there so a disconnected
 * role stays editable (`services/role-settings.ts`).
 */
function rolePreflight(patch: RolePatch): NonNullable<SettingsOperation["preflight"]> {
  return (deps, target, value) => {
    const role = storedRole(deps, target.item);
    if (!role) {
      const known = namesForMessage(deps.credentialStore?.getRoles().map((r) => r.name) ?? []);
      return renderLine(`No role named "${echoSupplied(target.item ?? "")}" — roles on this install: ${known}.`);
    }
    let params: AgentRole["params"];
    try {
      params = { ...role, ...patch(role, value, deps) }.params;
    } catch (err) {
      // A patch builder raises an ordinary `ServiceError`, whose message is a
      // plain string built wherever it was thrown — so this is the one place
      // that message becomes a refusal, and the one place it is minted.
      // `renderLine`: such a message may already quote a stored value, and
      // collapsing runs of space would reach inside those quotes.
      if (err instanceof ServiceError) return renderLine(err.message);
      throw err;
    }
    if (params.kind !== "pinned") return null;
    const checked = checkRolePinnedParams(params, roleValidatorDeps(deps), "save");
    return checked.ok ? null : checked.message;
  };
}

function roleValidatorDeps(deps: SettingsOperationDeps): RoleValidatorDeps {
  return { credentialStore: requireCredentialStore(deps) };
}

function rolePatchOperation(patch: RolePatch): SettingsOperation {
  const build: SaveBuilder = (deps, target, value) => {
    const role = storedRole(deps, target.item);
    if (!role) throw new ServiceError(400, `No role named "${echoSupplied(target.item ?? "")}".`);
    return { roles: { [role.name]: roleWrite(role, patch(role, value, deps)) } };
  };
  return savingOperation(
    build,
    (target) => domainsOfSave({ roles: { [target.item ?? ""]: {} } }),
    { preflight: rolePreflight(patch) },
  );
}

function pinnedParams(role: AgentRole, target: SettingsOperationTarget): RolePinnedParams {
  if (role.params.kind !== "pinned") {
    throw new ServiceError(
      400,
      `The "${echoSupplied(target.item ?? role.name)}" role resolves its model itself and pins nothing, so there `
        + "is no model, harness or level on it to change.",
    );
  }
  return role.params;
}

/** A pinned params object with no `reasoningEffort` key at all when there is none. */
function pinned(
  harnessId: AgentId,
  selection: ModelSelection,
  reasoningEffort: string | undefined,
): RolePinnedParams {
  return {
    kind: "pinned",
    harnessId,
    ...selection,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  };
}

/** The levels the selection honours; a level it does not is dropped rather than refused. */
function keptEffort(
  harnessId: AgentId,
  selection: ModelSelection,
  effort: string | undefined,
): string | undefined {
  const options = reasoningOptionsFor(harnessId, selection);
  if (options.length === 0) return undefined;
  return effort !== undefined && options.some((o) => o.value === effort) ? effort : undefined;
}

/**
 * The harness a selection runs on, keeping the role's own where it still can —
 * the move the role editor makes when the user picks a model
 * (`Settings/roles/RoleEditor.tsx` → `moveTo`).
 *
 * Credentials are the LAST word here, not the first. A harness that can speak to
 * the model is preferred whether or not a credential for it is connected, so a
 * disconnected role stays editable exactly as the dialog's own save keeps it
 * (`services/role-settings.ts`) — and where nothing can speak to it, the role's
 * own harness is kept and the validator refuses with the reason, rather than
 * this silently choosing a harness on credential grounds.
 */
function harnessForSelection(
  deps: SettingsOperationDeps,
  selection: ModelSelection,
  current: AgentId,
): AgentId {
  return eligibleHarness(deps, selection, current) ?? current;
}

/** The same choice for a role that has no harness yet; nothing when no harness speaks the model. */
function eligibleHarness(
  deps: SettingsOperationDeps,
  selection: ModelSelection,
  current?: AgentId,
): AgentId | undefined {
  const validator = roleValidatorDeps(deps);
  const speaks = (harnessId: AgentId): boolean =>
    checkRolePinnedParams(pinned(harnessId, selection, undefined), validator, "save").ok;
  if (current && speaks(current)) return current;
  const connected = harnessesForSelection(
    selection,
    listConfiguredCredentials(requireCredentialStore(deps)),
  ).find((h) => speaks(h.harnessId));
  if (connected) return connected.harnessId;
  return allHarnesses().map((h) => h.id).find(speaks);
}

function requireSelection(value: unknown): ModelSelection {
  const row = value as Partial<ModelSelection> | null;
  if (!row || typeof row.serviceId !== "string" || typeof row.modelId !== "string"
    || (row.billingMode !== "sub" && row.billingMode !== "key")) {
    throw new ServiceError(400, "A model names a serviceId, a billingMode and a modelId.");
  }
  return { serviceId: row.serviceId, billingMode: row.billingMode, modelId: row.modelId };
}

/** One function, so the card and the write cannot derive the tuple differently. */
function roleModelParams(
  role: AgentRole,
  value: unknown,
  deps: SettingsOperationDeps,
): RolePinnedParams {
  const params = pinnedParams(role, { key: "roles[].model", item: role.name });
  const selection = requireSelection(value);
  const harnessId = harnessForSelection(deps, selection, params.harnessId);
  return pinned(harnessId, selection, keptEffort(harnessId, selection, params.reasoningEffort));
}

/**
 * Picking a model moves two more fields, and the card says so: the harness when
 * the role's own cannot speak to the new model, and a level the new selection
 * does not offer.
 */
const roleModelOperation: SettingsOperation = {
  ...rolePatchOperation((role, value, deps) => ({ params: roleModelParams(role, value, deps) })),
  alsoChanges: (deps, target, value) => {
    const role = storedRole(deps, target.item);
    if (role?.params.kind !== "pinned") return [];
    const next = roleModelParams(role, value, deps);
    return sideChanges([
      sideChange("roles[].harness", role.params.harnessId, next.harnessId),
      sideChange("roles[].reasoningEffort", role.params.reasoningEffort, next.reasoningEffort),
    ]);
  },
};

/**
 * A level the new harness does not honour is dropped rather than carried over —
 * the role editor's own move, since `validateRoleParams` refuses one the
 * selection does not offer — so the card names it.
 */
function roleHarnessParams(role: AgentRole, value: unknown): RolePinnedParams {
  const params = pinnedParams(role, { key: "roles[].harness", item: role.name });
  const harnessId = asText(value) as AgentId;
  const selection = {
    serviceId: params.serviceId,
    billingMode: params.billingMode,
    modelId: params.modelId,
  };
  return pinned(harnessId, selection, keptEffort(harnessId, selection, params.reasoningEffort));
}

const roleHarnessOperation: SettingsOperation = {
  ...rolePatchOperation((role, value) => ({ params: roleHarnessParams(role, value) })),
  alsoChanges: (deps, target, value) => {
    const role = storedRole(deps, target.item);
    if (role?.params.kind !== "pinned") return [];
    return sideChanges([
      sideChange(
        "roles[].reasoningEffort",
        role.params.reasoningEffort,
        roleHarnessParams(role, value).reasoningEffort,
      ),
    ]);
  },
};

// Creating a role -----------------------------------------------------------

/**
 * A new role as a card proposes it (docs/299-agent-settings-access req 10). The
 * name is the `--add` address, so it is not here; the harness is optional
 * because the editor derives one from the model, and so does this.
 */
interface RoleEntry {
  model: ModelSelection;
  harness?: string;
  reasoningEffort?: string;
  description?: string;
  prompt?: string;
}

/** Each optional field, validated by the declaration that describes it on an existing role. */
const ROLE_ENTRY_FIELDS = {
  harness: "roles[].harness",
  reasoningEffort: "roles[].reasoningEffort",
  description: "roles[].description",
  prompt: "roles[].prompt",
} as const satisfies Record<Exclude<keyof RoleEntry, "model">, string>;

const ROLE_ENTRY_SHAPE = 'A new role is one JSON object: {"model": {"serviceId": …, "billingMode": "sub" or '
  + '"key", "modelId": …}}, plus any of "harness", "reasoningEffort", "description" and "prompt". '
  + "`shipit agent params` lists the models this install has.";

/**
 * A key the body does not know is refused rather than dropped: an agent that
 * believes it gave the role standing instructions under the wrong key would
 * otherwise create a role without them, on a card that shows none.
 */
function readRoleEntry(raw: unknown): RoleEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ServiceError(400, ROLE_ENTRY_SHAPE);
  }
  const body = raw as Record<string, unknown>;
  const stray = Object.keys(body).find((key) => key !== "model" && !(key in ROLE_ENTRY_FIELDS));
  if (stray !== undefined) {
    throw new ServiceError(400, `A new role has no field "${echoSupplied(stray)}". ${ROLE_ENTRY_SHAPE}`);
  }
  if (body.model === undefined || body.model === null) {
    throw new ServiceError(400, `A new role needs the model it runs on. ${ROLE_ENTRY_SHAPE}`);
  }
  const entry: RoleEntry = { model: requireSelection(body.model) };
  for (const [field, key] of Object.entries(ROLE_ENTRY_FIELDS) as [keyof typeof ROLE_ENTRY_FIELDS, string][]) {
    const supplied = body[field];
    if (supplied === undefined || supplied === null) continue;
    // `text` validation reads a non-string as its default, which here would
    // drop the field rather than refuse it.
    if (typeof supplied !== "string") {
      throw new ServiceError(400, `"${field}" is text, so pass it as one JSON string. ${ROLE_ENTRY_SHAPE}`);
    }
    const declaration = findSetting(key)!;
    const checked = declaration.type.validate(supplied, declaration.label);
    if (!checked.ok) throw new ServiceError(400, checked.message);
    if (typeof checked.value === "string" && checked.value !== "") entry[field] = checked.value;
  }
  return entry;
}

/** One function, so the card, the preflight and the write cannot derive the role differently. */
function newRoleParams(deps: SettingsOperationDeps, entry: RoleEntry): RolePinnedParams {
  const harnessId = (entry.harness as AgentId | undefined) ?? eligibleHarness(deps, entry.model);
  if (!harnessId) {
    throw new ServiceError(
      400,
      "No harness on this install can run that model, so a role on it could never run. "
        + "`shipit agent params` lists the models this install has.",
    );
  }
  return pinned(harnessId, entry.model, entry.reasoningEffort);
}

/**
 * The name is checked here rather than by `roles[].name`'s own validation,
 * because on an `add` it arrives as the address: the same type, the same shape
 * gate the read applies. A taken name — the reserved `reviewer` included, which
 * the read always lists — is refused by membership at propose time and goes
 * stale at the click. The params then go through the role validator with
 * purpose `"save"`, as the dialog's create does.
 */
function roleCreatePreflight(
  deps: SettingsOperationDeps,
  target: SettingsOperationTarget,
  value: unknown,
): Rendered | null {
  const name = target.item ?? "";
  const declaration = findSetting("roles[].name")!;
  const checked = declaration.type.validate(name, declaration.label);
  if (!checked.ok) return checked.message;
  const shown = projectSetting(declaration, name);
  if (shown.readable && shown.value === null) {
    // Not quoted back: a name ShipIt will not repeat can carry a credential.
    return renderOwn("ShipIt would not read that name back, so the card could not show which role it "
      + "creates. A name is letters, digits, spaces and . _ + ( ) [ ] -.");
  }
  let params: RolePinnedParams;
  try {
    params = newRoleParams(deps, value as RoleEntry);
  } catch (err) {
    if (err instanceof ServiceError) return renderLine(err.message);
    throw err;
  }
  const valid = checkRolePinnedParams(params, roleValidatorDeps(deps), "save");
  return valid.ok ? null : valid.message;
}

/**
 * Creating a role (req 10): the dialog's own create — a `roles` entry with no
 * `previousName` — and a card that shows every field it sets.
 */
const roleCreateOperation: SettingsOperation = {
  ...savingOperation(
    (deps, target, value) => {
      const entry = value as RoleEntry;
      return {
        roles: {
          [target.item ?? ""]: {
            description: entry.description ?? "",
            prompt: entry.prompt ?? "",
            params: newRoleParams(deps, entry),
          },
        },
      };
    },
    (target) => domainsOfSave({ roles: { [target.item ?? ""]: {} } }),
    { preflight: roleCreatePreflight },
  ),
  entry: readRoleEntry,
  wording: { from: "no such role", to: "created" },
  // The harness is derived from live state when the body names none, so this is
  // re-derived at the click and compared with the card like a model change's.
  alsoChanges: (deps, _target, value) => {
    const entry = value as RoleEntry;
    const params = newRoleParams(deps, entry);
    return sideChanges([
      sideChange("roles[].model", null, entry.model),
      sideChange("roles[].harness", null, params.harnessId),
      sideChange("roles[].reasoningEffort", null, params.reasoningEffort),
      sideChange("roles[].description", null, entry.description),
      sideChange("roles[].prompt", null, entry.prompt),
    ]);
  },
  applied: (target) => `created the ${echoSupplied(target.item ?? "")} role`,
};

/**
 * Deleting a role (req 11): the dialog's own delete, a `roles` entry set to
 * `null`. Every field the role has is a side change to "not set", so the card
 * shows what the click removes.
 */
const roleDeleteOperation: SettingsOperation = {
  ...savingOperation(
    (_deps, target) => ({ roles: { [target.item ?? ""]: null } }),
    (target) => domainsOfSave({ roles: { [target.item ?? ""]: null } }),
    {
      preflight: (_deps, target) => target.item === RESERVED_ROLE_NAME
        ? renderOwn(`The "${RESERVED_ROLE_NAME}" role cannot be deleted: "review this" has to keep resolving `
          + "to something.")
        : null,
    },
  ),
  wording: { from: "a role", to: "deleted" },
  alsoChanges: (deps, target) => {
    const role = storedRole(deps, target.item);
    if (!role) return [];
    const params = role.params.kind === "pinned" ? role.params : undefined;
    return sideChanges([
      sideChange("roles[].model", params
        ? { serviceId: params.serviceId, billingMode: params.billingMode, modelId: params.modelId }
        : null, null),
      sideChange("roles[].harness", params?.harnessId, null),
      sideChange("roles[].reasoningEffort", params?.reasoningEffort, null),
      sideChange("roles[].description", role.description, null),
      sideChange("roles[].prompt", role.prompt, null),
    ]);
  },
  applied: (target) => `deleted the ${echoSupplied(target.item ?? "")} role`,
};

// MCP servers ---------------------------------------------------------------

/**
 * A new MCP server as a card proposes it (req 12). The name is the `--add`
 * address. `env` and `headers` are NAMES: a secret value is never on a card, so
 * each becomes a placeholder the user fills in the panel after Apply.
 */
interface McpEntry {
  type: "stdio" | "http";
  command?: string;
  args?: string[];
  npmPackage?: string;
  /** Environment variable names, never values. */
  env?: string[];
  url?: string;
  /** Header names, never values. */
  headers?: string[];
  enabled: boolean;
}

/** The names whose values the user types after Apply. */
function secretNamesOf(entry: McpEntry): string[] {
  return (entry.type === "stdio" ? entry.env : entry.headers) ?? [];
}

const MCP_ENTRY_SHAPE = 'A new MCP server is one JSON object: {"type": "stdio", "command": …, "args": [ … ], '
  + '"npmPackage": …, "env": ["VAR_NAME", …]} or {"type": "http", "url": …, "headers": ["Header-Name", …]}, '
  + 'plus "enabled" if it should start off. "env" and "headers" are NAMES; the user types their values after Apply.';

const MCP_ENTRY_KEYS = {
  stdio: ["type", "command", "args", "npmPackage", "env", "enabled"],
  http: ["type", "url", "headers", "enabled"],
} as const;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const STORED_REFERENCE = /\$(secret|platform):/;
const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]*$/;

function readMcpEntry(raw: unknown): McpEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ServiceError(400, MCP_ENTRY_SHAPE);
  const body = raw as Record<string, unknown>;
  if (body.type !== "stdio" && body.type !== "http") {
    throw new ServiceError(400, `A new MCP server needs "type": "stdio" or "http". ${MCP_ENTRY_SHAPE}`);
  }
  const type = body.type;
  const allowed: readonly string[] = MCP_ENTRY_KEYS[type];
  const stray = Object.keys(body).find((key) => !allowed.includes(key));
  if (stray !== undefined) {
    throw new ServiceError(400, `A new ${type} MCP server has no field "${echoSupplied(stray)}". ${MCP_ENTRY_SHAPE}`);
  }
  const text = (field: string): string | undefined => {
    const value = body[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") {
      throw new ServiceError(400, `"${field}" is text, so pass it as one JSON string. ${MCP_ENTRY_SHAPE}`);
    }
    return value.trim() || undefined;
  };
  // A reference resolves to a credential ShipIt already stores — another
  // server's, or a provider connection's — and the card would show only the
  // reference, not that a credential goes to this server.
  const referencesStored = (value: string | undefined) => value !== undefined && STORED_REFERENCE.test(value);
  const list = (field: string): string[] => {
    const value = body[field];
    if (value === undefined || value === null) return [];
    // A map here is a secret VALUE arriving where only names are taken.
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
      throw new ServiceError(400, `"${field}" is a list of strings. ${MCP_ENTRY_SHAPE}`);
    }
    return value as string[];
  };
  const secretField = type === "stdio" ? "env" : "headers";
  const secretNames = list(secretField);
  const shape = type === "stdio" ? ENV_NAME : HEADER_NAME;
  const misnamed = secretNames.find((name) => !shape.test(name));
  if (misnamed !== undefined) {
    throw new ServiceError(400, `"${echoSupplied(misnamed)}" is not ${type === "stdio"
      ? "an environment variable name" : "a header name"}. Pass names only; their values are typed after Apply.`);
  }
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    throw new ServiceError(400, `"enabled" is true or false. ${MCP_ENTRY_SHAPE}`);
  }
  const entry: McpEntry = { type, enabled: body.enabled !== false };
  if (secretNames.length > 0) entry[secretField] = [...new Set(secretNames)];
  const command = text("command");
  const npmPackage = text("npmPackage");
  const url = text("url");
  const args = list("args");
  // The panel's form edits arguments as one space-separated line, so an argument
  // with whitespace in it, or an empty one, would change the first time the
  // user saves the server to type its secret values.
  if (args.some((arg) => arg === "" || /\s/.test(arg))) {
    throw new ServiceError(400, "An argument with whitespace in it, or an empty one, is not one the MCP panel "
      + "can keep: pass each word as an argument of its own.");
  }
  if ([command, npmPackage, url, ...args].some(referencesStored)) {
    throw new ServiceError(400, "A card does not write a reference to a stored secret. Name the variable or "
      + `header under "${secretField}"; the user types its value after Apply.`);
  }
  if (command !== undefined) entry.command = command;
  if (npmPackage !== undefined) entry.npmPackage = npmPackage;
  if (url !== undefined) entry.url = url;
  if (args.length > 0) entry.args = args;
  return entry;
}

/**
 * The placeholder the panel's form writes for a row with no value, as an
 * identifier it can fill later — and one nothing stores yet. A value left in
 * this namespace by an earlier server would otherwise fill the placeholder at
 * once, while the card says the user types it.
 */
function secretPlaceholder(server: string, name: string, taken: Set<string>): string {
  const base = `mcp__${server}__${name.replace(/[^A-Za-z0-9_]/g, "_")}`;
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}_${n}`;
  taken.add(key);
  return `$secret:${key}`;
}

/** The config the writer stores, in one place so the preflight and the write agree. */
function mcpConfigOf(deps: SettingsOperationDeps, name: string, entry: McpEntry): Record<string, unknown> {
  const names = secretNamesOf(entry);
  const taken = new Set(Object.keys(requireCredentialStore(deps).getAllAgentEnv()));
  const placeholders = Object.fromEntries(names.map((key) => [key, secretPlaceholder(name, key, taken)]));
  const secrets = names.length > 0 ? { [entry.type === "stdio" ? "env" : "headers"]: placeholders } : {};
  return entry.type === "stdio"
    ? {
        name, type: "stdio", command: entry.command ?? "", enabled: entry.enabled,
        ...(entry.args ? { args: entry.args } : {}),
        ...(entry.npmPackage ? { npmPackage: entry.npmPackage } : {}),
        ...secrets,
      }
    : { name, type: "http", url: entry.url ?? "", enabled: entry.enabled, ...secrets };
}

/**
 * A field the read withholds or shortens — the command, the arguments, the URL —
 * shown as the agent wrote it, which req 12 is the user's decision to allow.
 */
function writtenChange(key: string, to: unknown): RenderedSideChange | null {
  if (to === undefined || to === null) return null;
  const declaration = findSetting(key);
  if (!declaration) {
    throw new ServiceError(400, `Applying this would also set ${key}, which ShipIt no longer declares.`);
  }
  return { key, label: declaration.label, from: renderOwn("not set"), to: renderValue(to) };
}

function mcpManagerDeps(deps: SettingsOperationDeps) {
  return {
    sseBroadcast: deps.sseBroadcast,
    credentialStore: requireCredentialStore(deps),
    serviceManagers: deps.serviceManagers ?? new Map<string, ServiceManager>(),
  };
}

/**
 * Creating an MCP server (req 11, req 12): the panel's own create, with no
 * secret values submitted. The writer's own validation decides what may be
 * stored, so it runs here before any card is posted.
 */
const mcpCreateOperation: SettingsOperation = {
  domains: (target) => [mcpServerDomain(target.item ?? "")],
  entry: readMcpEntry,
  preflight: (deps, target, value) => {
    try {
      validateMcpServerConfig(mcpConfigOf(deps, target.item ?? "", value as McpEntry));
    } catch (err) {
      if (err instanceof ServiceError) return renderLine(err.message);
      throw err;
    }
    if (!(value as McpEntry).enabled) return null;
    const enabled = Object.values(deps.credentialStore?.getAllMcpServers() ?? {}).filter((s) => s.enabled).length;
    return enabled + 1 > MAX_ENABLED_MCP_SERVERS
      ? renderOwn(`${MAX_ENABLED_MCP_SERVERS} MCP servers are already enabled, which is the limit. Propose `
        + 'this one with "enabled": false, or turn another one off first.')
      : null;
  },
  async apply(deps, target, value) {
    const { outcome } = await applyMcpServerAdd(
      mcpManagerDeps(deps),
      mcpConfigOf(deps, target.item ?? "", value as McpEntry),
      {},
    );
    return outcome;
  },
  alsoChanges: (_deps, _target, value) => {
    const entry = value as McpEntry;
    const secretNames = secretNamesOf(entry);
    const names = secretNames.length > 0
      ? renderLine(`${joinRendered(secretNames.map(renderValue))} (you type the value after Apply)`)
      : null;
    const secretKey = entry.type === "stdio" ? "mcp.servers[].env" : "mcp.servers[].headers";
    return sideChanges([
      sideChange("mcp.servers[].type", null, entry.type),
      writtenChange("mcp.servers[].command", entry.command),
      writtenChange("mcp.servers[].args", entry.args),
      writtenChange("mcp.servers[].npmPackage", entry.npmPackage),
      writtenChange("mcp.servers[].url", entry.url),
      names ? { key: secretKey, label: findSetting(secretKey)!.label, from: renderOwn("not set"), to: names } : null,
      sideChange("mcp.servers[].enabled", null, entry.enabled),
    ]);
  },
  wording: { from: "no such server", to: "created" },
  applied: (target, _display, _declaration, value) => {
    const created = `created the ${echoSupplied(target.item ?? "")} MCP server`;
    const names = secretNamesOf(value as McpEntry);
    return names.length === 0
      ? created
      : `${created}. It cannot work until you type the value of ${joinRendered(names.map(renderValue))} `
        + "under Settings › Integrations › MCP servers";
  },
};

/**
 * Deleting an MCP server (req 11): the panel's own delete, which takes the
 * server's stored secret values with it. Each field is shown going to "not set"
 * through the read's own projection, so the card says a secret goes without
 * naming one.
 */
const mcpDeleteOperation: SettingsOperation = {
  domains: (target) => [mcpServerDomain(target.item ?? "")],
  // The panel offers no Delete for a server a connected provider owns: the
  // connection manages it, and disconnecting is what releases it.
  preflight: (deps, target) => {
    const server = deps.credentialStore?.getMcpServer(target.item ?? "");
    const source = server?.type === "http"
      ? Object.values(server.headers ?? {}).map((value) => /\$platform:([a-z][a-z0-9_]*)/.exec(value)?.[1])
        .find((match) => match !== undefined)
      : undefined;
    return source && deps.credentialStore?.getMcpOAuthTokens(source)
      ? renderLine(`The ${echoSupplied(target.item ?? "")} server belongs to a connected provider, so it is `
        + "not deleted on its own. Disconnecting the provider on its card under Settings › Integrations › "
        + "MCP servers is what releases it.")
      : null;
  },
  async apply(deps, target) {
    const { outcome } = await applyMcpServerRemove(mcpManagerDeps(deps), target.item ?? "");
    return outcome;
  },
  alsoChanges: (deps, target) => {
    const server = deps.credentialStore?.getMcpServer(target.item ?? "");
    if (!server) return [];
    const stdio = server.type === "stdio" ? server : undefined;
    const http = server.type === "http" ? server : undefined;
    return sideChanges([
      sideChange("mcp.servers[].type", server.type, null),
      sideChange("mcp.servers[].command", stdio?.command, null),
      sideChange("mcp.servers[].args", stdio?.args, null),
      sideChange("mcp.servers[].npmPackage", stdio?.npmPackage, null),
      sideChange("mcp.servers[].url", http?.url, null),
      sideChange("mcp.servers[].env", stdio?.env, null),
      sideChange("mcp.servers[].headers", http?.headers, null),
      sideChange("mcp.servers[].connection", listServerSignIns(requireCredentialStore(deps))[server.name], null),
      sideChange("mcp.servers[].enabled", server.enabled, null),
    ]);
  },
  wording: { from: "a server", to: "deleted" },
  applied: (target) => `deleted the ${echoSupplied(target.item ?? "")} MCP server`,
};

// Reviewer slots ------------------------------------------------------------

function reviewerPin(deps: SettingsOperationDeps, slot: string): Record<string, unknown> | null {
  const pin = requireCredentialStore(deps).getReviewerPin(slot as "first" | "second");
  return pin ? { ...pin } : null;
}

/**
 * Why a reviewer slot cannot take this level, if it cannot.
 *
 * `resolveReviewerPinPatch` is the shipped writer's own resolver, and it
 * SUBSTITUTES a default for a level the selection does not offer rather than
 * refusing one. That is right for the dialog, whose picker only offers real
 * levels, and wrong for a card: the card would say "is banana" and the store
 * would hold "high". So the resolver is run here first and its answer compared
 * with what was asked for — the write is refused when the two differ, rather
 * than applied as something the card did not describe.
 */
function reviewerLevelRefusal(
  deps: SettingsOperationDeps,
  patch: Record<string, unknown>,
  requested: string | undefined,
): Rendered | null {
  const credentialStore = requireCredentialStore(deps);
  let resolved;
  try {
    resolved = resolveReviewerPinPatch(patch as unknown as ReviewerPinPatch, credentialStore);
  } catch (err) {
    if (err instanceof ServiceError) return renderLine(err.message);
    throw err;
  }
  if (requested === undefined || resolved.reasoningEffort === requested) return null;
  const selection = {
    serviceId: resolved.serviceId,
    billingMode: resolved.billingMode,
    modelId: resolved.modelId,
  };
  const [runnable] = harnessesForSelection(selection, listConfiguredCredentials(credentialStore));
  const offered = runnable
    ? reasoningOptionsFor(runnable.harnessId, selection).map((o) => o.value)
    : [];
  return offered.length > 0
    ? renderLine(`${renderValue(requested)} is not a reasoning level this model offers. `
      + `It offers: ${offered.join(", ")}.`)
    : renderOwn("This model offers no reasoning levels, so a reviewer slot on it cannot name one.");
}

function reviewerOperation(
  patch: (pin: Record<string, unknown> | null, value: unknown) => Record<string, unknown> | null,
  preflight?: SettingsOperation["preflight"],
): SettingsOperation {
  return savingOperation(
    (deps, target, value) => ({
      reviewers: { [target.item ?? ""]: patch(reviewerPin(deps, target.item ?? ""), value) },
    }),
    () => domainsOfSave({ reviewers: {} }),
    {
      preflight: (deps, target, value) => {
        if (target.item !== "first" && target.item !== "second") {
          return renderLine(`A reviewer slot is "first" or "second", not "${echoSupplied(target.item ?? "")}".`);
        }
        return preflight ? preflight(deps, target, value) : null;
      },
    },
  );
}

/** The level a `reviewers[].model` body asks for, beside the model (req 14). */
function requestedReviewerLevel(value: unknown): string | undefined {
  const level = (value as { reasoningEffort?: unknown } | null)?.reasoningEffort;
  return typeof level === "string" ? level : undefined;
}

/**
 * A `reviewers[].model` body: the model, and optionally the level to pin with
 * it. Without the level, a slot on automatic could only be pinned in two cards —
 * the model, then the level once that card was applied — because a level needs
 * a pin to sit on (req 14).
 */
const REVIEWER_MODEL_FIELDS = new Set(["serviceId", "billingMode", "modelId", "reasoningEffort"]);

const reviewerModelCompanion: NonNullable<SettingsOperation["companion"]> = {
  read(raw) {
    // A misspelt level would otherwise be dropped, and the slot pinned without it.
    const unknown = raw && typeof raw === "object"
      ? Object.keys(raw).find((field) => !REVIEWER_MODEL_FIELDS.has(field))
      : undefined;
    if (unknown !== undefined) {
      throw new ServiceError(400, renderLine(`A reviewer slot's model has no field "${echoSupplied(unknown)}". `
        + "It takes serviceId, billingMode, modelId and, optionally, reasoningEffort."));
    }
    const model = findSetting("reviewers[].model")!;
    const checked = model.type.validate(raw, model.label);
    if (!checked.ok) throw new ServiceError(400, checked.message);
    if (checked.value === null || !Object.hasOwn(raw as object, "reasoningEffort")) return checked.value;
    const level = (raw as { reasoningEffort?: unknown }).reasoningEffort;
    // Named, it is a level: an empty or non-text one would be dropped unseen.
    if (typeof level !== "string" || level.trim() === "") {
      throw new ServiceError(400, renderOwn("reasoningEffort names a level, such as \"high\". Leave it out "
        + "to keep the slot's level, or the model's default."));
    }
    const declaration = findSetting("reviewers[].reasoningEffort")!;
    const levelChecked = declaration.type.validate(level, declaration.label);
    if (!levelChecked.ok) throw new ServiceError(400, levelChecked.message);
    return { ...(checked.value as ModelSelection), reasoningEffort: levelChecked.value };
  },
  own(value) {
    return value === null ? null : requireSelection(value);
  },
};

/**
 * A slot's model, and the level that rides on it. `resolveReviewerPinPatch`
 * SUBSTITUTES the slot's default for a level the new model does not offer, which
 * is right — the dialog's picker does the same — and has to be on the card. A
 * level the body names is the exception: it is checked rather than substituted,
 * so the card never says one level and stores another.
 */
function reviewerModelOperation(): SettingsOperation {
  const pinPatch = (pin: Record<string, unknown> | null, value: unknown): Record<string, unknown> => {
    const level = requestedReviewerLevel(value) ?? pin?.reasoningEffort;
    return { ...requireSelection(value), ...(level ? { reasoningEffort: level } : {}) };
  };
  const resolvedEffort = (
    deps: SettingsOperationDeps,
    pin: Record<string, unknown> | null,
    value: unknown,
  ): string | undefined =>
    resolveReviewerPinPatch(pinPatch(pin, value) as unknown as ReviewerPinPatch, requireCredentialStore(deps))
      .reasoningEffort;
  return {
    ...reviewerOperation(
      (pin, value) => (value === null ? null : pinPatch(pin, value)),
      (deps, target, value) => {
        if (value === null) return null;
        const pin = reviewerPin(deps, target.item ?? "");
        const selection = value as Partial<ModelSelection>;
        if (typeof selection?.serviceId !== "string") {
          return renderOwn("A model names a serviceId, a billingMode and a modelId.");
        }
        // The selection has to be one this install can run a reviewer on — that
        // is what the writer refuses. A level the pin already carries is NOT
        // compared: it is re-derived exactly as the dialog's own picker
        // re-derives it, and `alsoChanges` is what puts the result on the card.
        return reviewerLevelRefusal(deps, pinPatch(pin, value), requestedReviewerLevel(value));
      },
    ),
    companion: reviewerModelCompanion,
    alsoChanges: (deps, target, value) => {
      const pin = reviewerPin(deps, target.item ?? "");
      const before = pin?.reasoningEffort;
      // Clearing the pin takes the level with it; there is no pin left to hold one.
      const after = value === null ? undefined : resolvedEffort(deps, pin, value);
      return sideChanges([sideChange("reviewers[].reasoningEffort", before, after)]);
    },
  };
}

// Services ------------------------------------------------------------------

/** The `service:mode` key the Services panel stores these under. */
function modeKey(target: SettingsOperationTarget): string {
  if (!target.item?.includes(":")) {
    throw new ServiceError(400, `A service setting is addressed by "service:billingMode", not "${echoSupplied(target.item ?? "")}".`);
  }
  return target.item;
}

function modeAddressed(preflight?: SettingsOperation["preflight"]): SettingsOperation["preflight"] {
  return (deps, target, value) => {
    if (!target.item?.includes(":")) {
      return renderOwn(`This setting is addressed by "service:billingMode" — `
        + "`shipit settings get` lists the ones this install has.");
    }
    return preflight ? preflight(deps, target, value) : null;
  };
}

/**
 * Clearing the background-model pin, where clearing it is not a state the
 * setting can be left in.
 *
 * Unsetting the pin is what makes ShipIt seed one: `seedNonTurnModel` runs from
 * the save hook that stores the clear (`services/settings.ts`), so on an install
 * with an eligible model the value is a different pin before the write returns.
 * Building the payload no longer seeds — that was a read with a side effect
 * (planning#578) — and this refusal does not depend on it. A card saying
 * "not set" would therefore promise something the click cannot produce, and an
 * operation whose full effect cannot be displayed is refused rather than shown
 * wrong (docs/299-agent-settings-access req 4). The seeded model is NOT named
 * back: what the seed picks at apply time is not what it picks now, so naming
 * it would be a second claim the card cannot keep.
 *
 * Where nothing is eligible the clear is a real clear, and it is allowed.
 */
function nonTurnClearRefusal(deps: SettingsOperationDeps, value: unknown): Rendered | null {
  if (value !== null) return null;
  const seeded = nonTurnModelSeedCandidate(deps.credentialStore, deps.agentRegistry);
  if (!seeded) return null;
  return renderOwn("Clearing this does not leave it unset: ShipIt immediately pins the first model it can "
    + "run background work on, so a card promising \"not set\" would be undone by its own write. "
    + "Propose the model you want instead, or tell the user.");
}

/**
 * A label the writer would refuse. The declaration's own limit is wider than
 * what `updateStringCredential` and `ProviderAccountManager.rename` store, and a
 * card that could only ever resolve `refused` is not a change the user makes
 * with one click.
 */
function labelRefusal(label: string): Rendered | null {
  return label.length > MAX_CREDENTIAL_LABEL_LENGTH
    ? renderOwn(`A name is at most ${MAX_CREDENTIAL_LABEL_LENGTH} characters, and this one is ${label.length}.`)
    : null;
}

/** A stored credential's display name, addressed by the route id the read emits. */
const credentialLabelOperation: SettingsOperation = {
  domains: (target, deps) => credentialLabelDomains(requireCredentialStore(deps), target.item ?? ""),
  preflight: (deps, target, value) => {
    const routeId = target.item ?? "";
    if (requireCredentialStore(deps).getCredentialRoute(routeId)) return labelRefusal(asText(value));
    // Through the collection's own projection, like every other message that
    // names stored values (plan.md → `emits` is an allowlist of derived values).
    const collection = findSetting("services.credentials")!;
    const stored = listCredentialRoutes(requireCredentialStore(deps))
      .filter((route) => route.via === "string");
    const outcome = projectSetting(collection, stored);
    const known = outcome.readable && Array.isArray(outcome.value) ? outcome.value : [];
    // `services.credentials` filters its ids for being strings and nothing more,
    // so each one is rendered before it reaches a message (planning#577).
    return renderLine(`No credential with id "${echoSupplied(routeId)}" — ids on this install: `
      + `${known.length > 0 ? joinRendered(known.map(renderValue)) : "none"}.`);
  },
  apply: async (deps, target, value) => {
    const { outcome } = await applyCredentialLabel(
      { sseBroadcast: deps.sseBroadcast, credentialStore: requireCredentialStore(deps) },
      target.item ?? "",
      asText(value),
    );
    return outcome;
  },
  applied: settingIs,
};

/**
 * The `serviceId:accountId` the read emits, as the writer's own arguments: an
 * address names the SERVICE the account belongs to, and `renameProviderAccount`
 * takes the HARNESS whose sign-in owns that service (`requireAccountService`).
 */
function accountAddress(item: string | undefined): { harnessId: AgentId; accountId: string } | null {
  const at = item?.indexOf(":") ?? -1;
  if (!item || at <= 0 || at === item.length - 1) return null;
  const harnessId = harnessForNativeService(item.slice(0, at));
  return harnessId ? { harnessId, accountId: item.slice(at + 1) } : null;
}

/** A connected account's display name. Connecting one is a sign-in and stays unproposable. */
const providerAccountLabelOperation: SettingsOperation = {
  domains: (target) => providerAccountDomains(accountAddress(target.item)?.harnessId ?? ""),
  preflight: (deps, target, value) => {
    const address = accountAddress(target.item);
    if (!address) {
      return renderLine(`No provider account is addressed by "${echoSupplied(target.item ?? "")}" — `
        + "`shipit settings get services.providerAccounts[].label` lists the ones this install has.");
    }
    if (!deps.providerAccountManager) {
      return renderOwn("This install has no provider accounts, so there is none to rename.");
    }
    return labelRefusal(asText(value));
  },
  apply: async (deps, target, value) => {
    const address = accountAddress(target.item);
    if (!address || !deps.providerAccountManager) {
      throw new ServiceError(400, "This card names no provider account that still exists.");
    }
    const { outcome } = await applyProviderAccountLabel(
      {
        sseBroadcast: deps.sseBroadcast,
        credentialStore: requireCredentialStore(deps),
        providerAccountManager: deps.providerAccountManager,
        broadcastProviderAccounts: (accounts) => deps.sseBroadcast("provider_accounts", { accounts }),
      },
      address.harnessId,
      address.accountId,
      asText(value),
    );
    return outcome;
  },
  applied: settingIs,
};

/**
 * Renaming a role, expressed by the KEY of the roles map with the old name as
 * `previousName` rather than by a `name` field.
 */
const roleNameOperation: SettingsOperation = savingOperation(
  (deps, target, value) => {
    const role = storedRole(deps, target.item);
    if (!role) throw new ServiceError(400, `No role named "${echoSupplied(target.item ?? "")}".`);
    return { roles: { [asText(value)]: roleWrite(role, {}) } };
  },
  (target, _deps, value) => domainsOfSave({
    roles: { [asText(value)]: { previousName: target.item ?? "" } },
  }),
  {
    preflight: (deps, target, value) => {
      const role = storedRole(deps, target.item);
      if (!role) {
        const known = namesForMessage(deps.credentialStore?.getRoles().map((r) => r.name) ?? []);
        return renderLine(`No role named "${echoSupplied(target.item ?? "")}" — roles on this install: ${known}.`);
      }
      const next = asText(value);
      if (role.name === RESERVED_ROLE_NAME) {
        return renderOwn(`The "${RESERVED_ROLE_NAME}" role cannot be renamed: "review this" has to keep resolving `
          + "to something. Its description and standing instructions are editable.");
      }
      if (next === RESERVED_ROLE_NAME) {
        return renderOwn(`"${RESERVED_ROLE_NAME}" is the name of the role ShipIt ships, so another role cannot take it.`);
      }
      if (storedRole(deps, next)) {
        return renderLine(`A role called "${echoSupplied(next)}" already exists, and a rename would replace it.`);
      }
      // The write validates the whole role, not the name — a role pinned to a
      // retired model or an uninstalled harness is refused at the click — so the
      // rename runs the same check every other role edit runs.
      return rolePreflight(() => ({}))(deps, target, value);
    },
  },
);

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

const OPERATIONS: Record<string, SettingsOperation> = {
  // Roles. A field is merged into the stored role; the role's own params ride
  // through untouched, which is what keeps the reserved role automatic.
  "roles::add": roleCreateOperation,
  "roles::remove": roleDeleteOperation,
  "roles[].description::set": rolePatchOperation((_role, value) => ({ description: asText(value) })),
  "roles[].prompt::set": rolePatchOperation((_role, value) => ({ prompt: asText(value) })),
  "roles[].model::set": roleModelOperation,
  "roles[].name::set": roleNameOperation,
  "roles[].harness::set": roleHarnessOperation,
  "roles[].reasoningEffort::set": rolePatchOperation((role, value) => {
    const params = pinnedParams(role, { key: "roles[].reasoningEffort", item: role.name });
    const effort = asText(value);
    return {
      params: pinned(
        params.harnessId,
        { serviceId: params.serviceId, billingMode: params.billingMode, modelId: params.modelId },
        effort || undefined,
      ),
    };
  }),

  // Reviewer slots. A slot's model is the pin; its level rides on the pin, so
  // there has to be one to put it on.
  "reviewers[].model::set": reviewerModelOperation(),
  "reviewers[].reasoningEffort::set": reviewerOperation(
    (pin, value) => (pin ? { ...pin, reasoningEffort: asText(value) } : null),
    (deps, target, value) => {
      const pin = reviewerPin(deps, target.item ?? "");
      if (!pin) {
        const slot = echoSupplied(target.item ?? "");
        return renderLine(`The "${slot}" reviewer slot pins no model, so it has no level of its own. `
          + "Pin the model and the level in one card: propose reviewers[].model with the level in the "
          + `value — reviewers[].model={"serviceId":…,"billingMode":…,"modelId":…,"reasoningEffort":"${echoSupplied(asText(value))}"} `
          + `--item ${slot}.`);
      }
      return reviewerLevelRefusal(deps, { ...pin, reasoningEffort: asText(value) }, asText(value));
    },
  ),

  // Credential routing, addressed by service and billing mode.
  "services.credentials[].label::set": credentialLabelOperation,
  "services.providerAccounts[].label::set": providerAccountLabelOperation,
  "services.accountSelectionMode::set": savingOperation(
    (_deps, target, value) => ({ accountSelectionMode: { [modeKey(target)]: value as "strict" | "balanced" } }),
    () => domainsOfSave({ accountSelectionMode: {} }),
    { preflight: modeAddressed() },
  ),
  "services.failoverCutoff.session::set": savingOperation(
    (_deps, target, value) => ({ failoverCutoffs: { [modeKey(target)]: { session: value as number } } }),
    () => domainsOfSave({ failoverCutoffs: {} }),
    { preflight: modeAddressed() },
  ),
  "services.failoverCutoff.weekly::set": savingOperation(
    (_deps, target, value) => ({ failoverCutoffs: { [modeKey(target)]: { weekly: value as number } } }),
    () => domainsOfSave({ failoverCutoffs: {} }),
    { preflight: modeAddressed() },
  ),
  "services.nonTurnModel::set": savingOperation(
    (_deps, _target, value) => ({ nonTurnModel: value as ModelSelection | null }),
    () => domainsOfSave({ nonTurnModel: null }),
    { preflight: (deps, _target, value) => nonTurnClearRefusal(deps, value) },
  ),

  // The release channel writes through its own route. `applyReleaseChannel`
  // keeps the write apart from the update check that follows it, so what throws
  // here is the write — a refusal that stored nothing — and a failed check
  // arrives as an applied outcome saying what it could not confirm.
  "advanced.releaseChannel::set": {
    domains: () => [releaseChannelDomain],
    async apply(deps, _target, value) {
      const { outcome } = await applyReleaseChannel(deps, value as "stable" | "edge");
      return outcome;
    },
    applied: settingIs,
  },

  // Egress.
  "network.egressContained::set": {
    domains: () => [egressScopeDomain(EGRESS_GLOBAL_SCOPE)],
    apply: (deps, _target, value) => applyEgressGlobalEnabled(egressDeps(deps), value === true),
    applied: settingIs,
  },
  "network.egress.hosts[].host::add": {
    domains: () => [egressScopeDomain(EGRESS_GLOBAL_SCOPE)],
    preflight: (_deps, target) => hostPreflight(target.item),
    apply: async (deps, target) =>
      (await applyEgressHostAdd(egressDeps(deps), EGRESS_GLOBAL_SCOPE, target.item ?? "")).outcome,
    wording: { from: "not allowed", to: "allowed" },
    normalizeItem: normalizeHostEntry,
    applied: (target) => `${target.item ?? "the host"} is on the global allowlist`,
  },
  "network.egress.hosts[].host::remove": {
    domains: () => [egressScopeDomain(EGRESS_GLOBAL_SCOPE)],
    preflight: (deps, target) => hostPreflight(target.item) ?? removableRefusal(deps, target.item ?? ""),
    apply: (deps, target) => applyEgressHostRemove(egressDeps(deps), EGRESS_GLOBAL_SCOPE, target.item ?? ""),
    // Membership, not reachability. Entries are patterns, so taking
    // `api.github.com` off leaves the shipped `.github.com` matching it — a card
    // reading "not allowed" would promise, before the click, something the
    // removal cannot deliver.
    wording: { from: "on the list", to: "off the list" },
    normalizeItem: normalizeHostEntry,
    applied: (target) => `${target.item ?? "the host"} is off the global allowlist`,
  },

  // MCP. A whole server is created or deleted; of an existing server, only the
  // one boolean is changed, because every other field is refused by its
  // declaration.
  "mcp.servers::add": mcpCreateOperation,
  "mcp.servers::remove": mcpDeleteOperation,
  "mcp.servers[].enabled::set": {
    domains: (target) => [mcpServerDomain(target.item ?? "")],
    preflight: (deps, target, value) => {
      const server = deps.credentialStore?.getMcpServer(target.item ?? "");
      if (!server) return renderLine(`No MCP server named "${echoSupplied(target.item ?? "")}".`);
      if (value !== true || server.enabled) return null;
      // The writer refuses the eleventh, so a card offering it would only ever
      // resolve `refused` (`services/mcp.ts` → MAX_ENABLED_MCP_SERVERS).
      const enabled = Object.values(deps.credentialStore?.getAllMcpServers() ?? {})
        .filter((s) => s.enabled && s.name !== server.name).length;
      return enabled + 1 > MAX_ENABLED_MCP_SERVERS
        ? renderOwn(`${MAX_ENABLED_MCP_SERVERS} MCP servers are already enabled, which is the limit. `
          + "Turning another one off is what makes room for this.")
        : null;
    },
    async apply(deps, target, value) {
      const credentialStore = requireCredentialStore(deps);
      // One field, through a write that touches one field: an update carrying
      // the stored server reconciles its secrets and deletes the ones the
      // config does not reference (`services/mcp.ts` → `setMcpServerEnabled`).
      const { outcome } = await applyMcpServerEnabled(
        {
          sseBroadcast: deps.sseBroadcast,
          credentialStore,
          serviceManagers: deps.serviceManagers ?? new Map<string, ServiceManager>(),
        },
        target.item ?? "",
        value === true,
      );
      return outcome;
    },
    applied: (target, display) => `the ${echoSupplied(target.item ?? "")} MCP server is ${display}`,
  },

  // Project settings. The repository is the session's own binding, frozen on
  // the card, and re-verified before the write.
  "project.allowAgentMerge::set": repoOperation("allowAgentMerge"),
  "project.allowDockerSocket::set": repoOperation("allowDockerSocket"),
  "project.previewCamera::set": repoOperation("allowPreviewCamera"),
  "project.previewMicrophone::set": repoOperation("allowPreviewMicrophone"),
  "project.previewScreenCapture::set": repoOperation("allowPreviewScreenCapture"),
  "project.colorIndex::set": repoOperation("colorIndex"),
};

/** The allowlist stores a trimmed, lowercased host, and so does the card. */
function normalizeHostEntry(host: string): string {
  return hostEntryProjection(host) ?? host;
}

function hostPreflight(host: string | undefined): Rendered | null {
  if (!host) return renderOwn("Name the host to add or remove.");
  // The allowlist's own projection drops anything not shaped like a host, so an
  // entry shaped otherwise is one the card could not show back (plan.md → an
  // operation whose full effect cannot be displayed is refused). The entry is
  // NOT quoted back: what was typed can be a URL carrying a token, and this
  // message reaches the transcript as tool output.
  return hostEntryProjection(host) !== null
    ? null
    : renderOwn("That entry is not shaped like a host name, so a card could not show what it would allow. "
      + "Name a host such as registry.npmjs.org, or .example.com for a whole subtree.");
}

/**
 * Whether the allowlist can actually drop this entry.
 *
 * The list the read shows is the EFFECTIVE one: ShipIt's built-in defaults, the
 * hosts an operator set in the environment, and the hosts the configured MCP
 * servers need, on top of the user's own. Only the user's own and the built-in
 * defaults can be removed — `applyEgressHostRemove` deletes a row or suppresses
 * a default, and neither reaches the other two — so removing one of those would
 * report "off the allowlist" about a host that is still on it.
 */
function removableRefusal(deps: SettingsOperationDeps, host: string): Rendered | null {
  const store = deps.egressAllowlistStore;
  if (!store) return null;
  const entry = buildEffectiveAllowlist({
    ...(deps.credentialStore ? { credentialStore: deps.credentialStore } : {}),
    globalHosts: store.listHosts(EGRESS_GLOBAL_SCOPE),
    suppressedDefaults: store.listSuppressedDefaults(),
  }).find((candidate) => candidate.host === host);
  if (!entry || entry.removable) return null;
  return entry.source === "mcp"
    ? renderLine(`${host} is on the allowlist because a configured MCP server needs it, so removing it here `
      + "would not take it off. Removing the server is what removes the host.")
    : renderLine(`${host} is on the allowlist because this deployment's operator put it there, so ShipIt `
      + "cannot take it off.");
}

function repoOperation(
  field: "allowAgentMerge" | "allowDockerSocket" | "colorIndex" | PreviewMediaField,
): SettingsOperation {
  return {
    domains: (target) => [repositoryDomain(target.repoUrl ?? "")],
    preflight: (deps, target) => {
      if (!target.repoUrl) {
        return renderOwn("This is a per-repository setting and this session binds no repository.");
      }
      return deps.repoStore?.get(target.repoUrl)
        ? null
        : renderOwn("ShipIt has no record of this session's repository any more.");
    },
    async apply(deps, target, value) {
      if (!deps.repoStore || !deps.chatHistoryManager) {
        throw new ServiceError(503, "This install has no repository store, so nothing can be written to it.");
      }
      const { outcome, notFound } = await applyRepoSettings(
        {
          sseBroadcast: deps.sseBroadcast,
          repoStore: deps.repoStore,
          chatHistoryManager: deps.chatHistoryManager,
          ...(deps.runnerRegistry ? { runnerRegistry: deps.runnerRegistry } : {}),
          ...(deps.agentMergeClaims ? { agentMergeClaims: deps.agentMergeClaims } : {}),
        },
        target.repoUrl ?? "",
        field === "colorIndex" ? { colorIndex: value as number } : { [field]: value === true },
      );
      if (notFound) throw new ServiceError(400, "ShipIt has no record of this session's repository any more.");
      return outcome;
    },
    applied: settingIs,
  };
}

/**
 * Every declared scalar the global settings payload stores, with no entry of its
 * own: a setting declared tomorrow is proposable the same day, which is req 7
 * holding structurally rather than by a list somebody maintains.
 */
function payloadOperation(declaration: AnySettingDeclaration): SettingsOperation {
  const wire = declaration.wire!;
  return savingOperation(
    (_deps, _target, value) => ({ [wire]: value }),
    // Null only names the field: the domains follow from which option is
    // present, and the git identity is the one payload field with a stored
    // object — and so a domain — of its own.
    () => domainsOfSave({ [wire]: null }),
  );
}

/**
 * The registry's own keys, exactly as written. A test that enumerates
 * declarations instead cannot see a MISSPELLED key — it simply drops out of the
 * enumeration and everything passes, while the operation it names is one propose
 * can never reach.
 */
export function registeredOperationKeys(): string[] {
  return Object.keys(OPERATIONS);
}

export function findOperation(
  declaration: AnySettingDeclaration,
  kind: SettingsOperationKind,
): SettingsOperation | undefined {
  const named = OPERATIONS[`${declaration.key}::${kind}`];
  if (named) return named;
  if (kind === "set" && isPayloadDeclaration(declaration)) return payloadOperation(declaration);
  return undefined;
}

/**
 * The entry fields of a collection that a proposal CAN reach.
 *
 * A collection declaration is the aggregate — `roles`, `mcp.servers`,
 * `network.egress.hosts` — and a card never replaces a whole list, so the
 * aggregate carries no operation of its own while its entry fields do. Naming
 * them is what keeps `propose.allowed: true` on the aggregate honest: there is
 * somewhere for a proposal about it to go, and the refusal says where rather
 * than leaving the agent to discover it by attempting the change
 * (docs/299-agent-settings-access req 4).
 */
export function proposableFieldsOf(collectionKey: string): string[] {
  return ALL_SETTINGS
    .filter((declaration) => collectionKeyOf(declaration.key) === collectionKey)
    .filter((declaration) => operationsFor(declaration.key).length > 0)
    .map((declaration) => declaration.key);
}

/** What a `shipit settings propose` refusal says about a setting nothing can write yet. */
export function operationsFor(key: string): SettingsOperationKind[] {
  const declaration = findSetting(key);
  if (!declaration) return [];
  const kinds: SettingsOperationKind[] = ["set", "add", "remove"];
  return kinds.filter((kind) => findOperation(declaration, kind) !== undefined);
}
