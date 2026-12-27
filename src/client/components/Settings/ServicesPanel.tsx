/**
 * Settings → Model providers (docs/252-custom-models): what the user configured, one card per
 * `(service, billing mode)`.
 * A mode that holds accounts and string credentials is still one card with both bodies, so
 * that no credential is hidden. API-key cards get no routing controls, because keys do not
 * fail over (req 12).
 * Onboarding hosts this panel too (docs/257), so it takes no props and brings no padding,
 * scroll container or background-work setting.
 */

// eslint-disable-next-line no-restricted-imports -- the reconnect dialog starts its sign-in on mount
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { CheckIcon, CircleHalfIcon, InfoIcon, MinusIcon, PlusIcon, WarningIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../design-tokens.js";
import type { AgentOption } from "../../agent-types.js";
import type {
  AgentId,
  CredentialRoute,
  SubscriptionLimits,
  SubscriptionLimitsMap,
} from "../../../server/shared/types.js";
import { credentialModeKey } from "../../../server/shared/types/domain-types/credential-route.js";
import {
  allServices,
  harnessForNativeService,
  harnessServiceSupport,
  harnessSupportsMode,
  modeAllowsMultipleCredentials,
  modeCredentialFor,
  modeReportsQuota,
  subQuotaRefreshable,
  type BillingMode,
  type ServiceDef,
} from "../../../server/shared/catalogue/index.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog.js";
import { DropdownMenuItem } from "../ui/dropdown-menu.js";
import { providerAccountAuthKey, useSettingsStore } from "../../stores/settings-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import { ServiceLogo } from "../ServiceLogo.js";
import { SubscriptionLimitPill } from "../SubscriptionLimitsBadge.js";
import { isUnconnectedAttempt } from "../../utils/credential-state.js";
import { responseError } from "../../utils/response-error.js";
import { CredentialRowShell } from "./CredentialRowShell.js";
import { useRowDrag, type RowDragProps } from "./useRowDrag.js";
import {
  AccountChallenge,
  ChallengePlaceholder,
  AuthPanel,
  AuthCliOutput,
  useAuthStatus,
  ProviderAccountRows,
  abandonAccount,
  cancelAccountLogin,
  leaveAccountLogin,
  challengeHasDeadline,
  createAccount,
  providerAccountsOf,
  signInBlockedReason,
  startAccountLogin,
  useAllProviderAccounts,
  useProviderAccounts,
  loginForProvider,} from "./ProviderAccountRows.js";
import { MODE_LABEL, ServiceCard } from "./ServiceCard.js";
import { SupportedModelsDialog } from "./SupportedModelsDialog.js";
import { CredentialSelectionModeControl, FailoverCutoffControls } from "./CredentialRouting.js";

/**
 * Sign-ins whose CLI prints a URL and then reads a pasted authorization code,
 * rather than showing a device code to type at the provider. The placeholder has
 * to match the shape of the field that will replace it.
 */
const PASTE_SHAPED_SIGN_INS = new Set<AgentId>(["claude", "antigravity"]);

function catalogueModes(): { service: ServiceDef; billingMode: BillingMode }[] {
  return allServices().flatMap((service) =>
    service.modes.map((mode) => ({ service, billingMode: mode.kind })),
  );
}

function modelIds(service: ServiceDef, billingMode: BillingMode): string[] {
  return service.modes.find((m) => m.kind === billingMode)?.models.map((m) => m.id) ?? [];
}

/**
 * The harness whose accounts belong to this `(service, mode)`, if any. Read from the
 * catalogue, not from the credential routes: connecting an account broadcasts
 * `provider_accounts` and not `credential_routes`.
 */
function accountProviderFor(service: ServiceDef, billingMode: BillingMode): AgentId | undefined {
  if (!modeCredentialFor(service.id, billingMode, "account")) return undefined;
  return harnessForNativeService(service.id);
}

/**
 * An attempt the add-flow would **adopt** rather than compete with: the one it
 * is already conducting, or one stranded by a reload — invisible in the panel
 * ({@link isUnconnectedAttempt}) and holding the provider's single login slot
 * with nothing on screen to release it.
 *
 * One function because the answer is read in three places — the render, the
 * click that starts a sign-in, and the check for whether one can start — and a
 * second copy of the rule is how they come to disagree.
 */
function adoptableAttempt(
  accounts: CredentialRoute[],
  signInAccountId?: string,
): CredentialRoute | undefined {
  return (signInAccountId ? accounts.find((a) => a.id === signInAccountId) : undefined)
    ?? accounts.find(isUnconnectedAttempt);
}

/**
 * This mode accepts an account and nothing else, so step 3 has no choice to offer.
 */
function signInIsTheWholeStep(service: ServiceDef, billingMode: BillingMode): boolean {
  return !!modeCredentialFor(service.id, billingMode, "account")
    && !modeCredentialFor(service.id, billingMode, "string");
}

/**
 * Leaves the hosted sign-in. The login is always cancelled, because a live one blocks the
 * next with a 409.
 * The account is deleted only when this dialog created it and it never connected:
 * `isUnconnectedAttempt` alone would delete a working account whose identity could not be
 * read, once a reconnect moves it to `authenticating`.
 */
function standDown(
  provider: AgentId,
  account: CredentialRoute | undefined,
  weMintedIt: boolean,
): void {
  if (!account) return;
  if (weMintedIt && isUnconnectedAttempt(account)) void abandonAccount(provider, account.id);
  else void leaveAccountLogin(provider, account.id);
}

export function ServicesPanel() {
  // A registered component takes the setting's key and nothing else, so what a
  // panel needs beyond its own value has to be a read.
  const agentList = useUiStore((s) => s.agentList);
  const routes = useSettingsStore((s) => s.credentialRoutes);
  const accounts = useSettingsStore((s) => s.providerAccounts);
  const notices = useSettingsStore((s) => s.providerAccountNotices);

  const connectedAccounts = accounts.filter((a) => !isUnconnectedAttempt(a));
  /** `null` is closed, `{}` adds a service, and a reconnect fills all three fields. */
  const [dialog, setDialog] = useState<
    { service?: ServiceDef; mode?: BillingMode; accountId?: string } | null
  >(null);

  const [modelsFor, setModelsFor] = useState<string | null>(null);

  /** A card exists only for a credential or a pending notice. */
  const configured = catalogueModes().filter(({ service, billingMode }) => {
    const provider = accountProviderFor(service, billingMode);

    const loginId = provider ? loginForProvider(provider) : undefined;
    return routes.some((r) => r.serviceId === service.id && r.billingMode === billingMode && r.via === "string")
      || (provider !== undefined
        && connectedAccounts.some((a) => a.serviceId === service.id && a.billingMode === billingMode))
      || (loginId !== undefined && notices[loginId] !== undefined);
  });

  const cards = configured.map(({ service, billingMode }) => (
    <ServiceModeCard
      key={credentialModeKey(service.id, billingMode)}
      service={service}
      billingMode={billingMode}
      routes={routes.filter((r) => r.serviceId === service.id && r.billingMode === billingMode)}
      agentList={agentList}
      // Only opens the dialog: `startSignIn` owns the cancel, the start and the `left` ref. A
      // login started from the click would have no owner to cancel it.
      onReconnect={(accountId) => setDialog({ service, mode: billingMode, accountId })}
      onShowModels={() => setModelsFor(service.id)}
    />
  ));

  const empty = configured.length === 0;

  return (
    <div className="flex flex-col gap-3" data-testid="services-panel">
      <div className="flex items-baseline gap-2">
        <div className="min-w-0">
        <h3 className="text-sm font-medium text-(--color-text-primary)">Model providers</h3>
        <p
          className="mt-0.5 text-xs text-(--color-text-tertiary)"
          {...(empty ? { "data-testid": "services-empty" } : {})}
        >
          {empty
            ? "Connect one to start — a subscription you already pay for, or an API key."
            : "ShipIt defines the providers; you supply the credential."}
        </p>
        </div>
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => setModelsFor("")}
          className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-(--color-text-tertiary) hover:bg-(--color-bg-hover) hover:text-(--color-text-primary) focus:outline-none focus-visible:bg-(--color-bg-hover)"
          data-testid="services-supported-models"
        >
          <InfoIcon aria-hidden size={ICON_SIZE.XS} /> Supported models
        </button>
      </div>

      {cards}

      <div>
        <Button
          variant={empty ? "primary" : "secondary"}

          size="md"
          className="rounded-md"
          onClick={() => setDialog({})}
          data-testid={empty ? "services-add-empty" : "services-add"}
        >
          <PlusIcon size={ICON_SIZE.XS} /> Add a model provider
        </Button>
      </div>

      <InstalledHarnesses agentList={agentList} />
      {/* `modelsFor` is the service to land on; "" starts at the top. */}
      {modelsFor !== null && (
        <SupportedModelsDialog
          agentList={agentList}
          {...(modelsFor ? { initialServiceId: modelsFor } : {})}
          onClose={() => setModelsFor(null)}
        />
      )}
      {dialog && (
        <AddServiceDialog
          {...(dialog.service ? { initialService: dialog.service } : {})}
          {...(dialog.mode ? { initialMode: dialog.mode } : {})}
          {...(dialog.accountId ? { reconnectAccountId: dialog.accountId } : {})}
          agentList={agentList}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

/**
 * Which installed harnesses can run a model with the stored credentials. A statement, not a
 * control: harnesses come from the image, and without this a user with a working key and no
 * matching harness sees no reason why chat is unavailable.
 */
function InstalledHarnesses({ agentList }: { agentList: AgentOption[] }) {
  const installed = agentList.filter((a) => a.installed);

  if (agentList.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5" data-testid="installed-harnesses">
      <h3 className="text-sm font-medium text-(--color-text-primary)">Installed harnesses</h3>
      {installed.length === 0 ? (
        <p className="text-xs text-(--color-text-tertiary)">
          None. A provider credential cannot run a turn on its own — this install has no harness
          to drive it.
        </p>
      ) : (

        <ul className="flex flex-wrap items-center gap-1">
          {installed.map((agent) => (
            <li
              key={agent.id}
              className="flex items-center gap-1.5 rounded-md bg-(--color-bg-secondary) px-2 py-1 text-xs text-(--color-text-secondary)"
              data-testid={`installed-harness-${agent.id}`}
            >
              <span
                aria-hidden
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  agent.hasRunnableModels ? "bg-(--color-success)" : "bg-(--color-text-tertiary)"
                }`}
              />
              {agent.name}
              {!agent.hasRunnableModels && (
                <span className="text-(--color-text-tertiary)">· no model it can run yet</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ServiceModeCard({
  service,
  billingMode,
  routes,
  agentList,
  onReconnect,
  onShowModels,
}: {
  service: ServiceDef;
  billingMode: BillingMode;
  routes: CredentialRoute[];
  agentList: AgentOption[];

  onReconnect: (accountId: string) => void;

  onShowModels: () => void;
}) {

  const provider = accountProviderFor(service, billingMode);

  const providerAccounts = useProviderAccounts(provider ?? "claude");
  const accounts = provider ? providerAccounts : [];
  const stringRoutes = routes.filter((r) => r.via === "string");
  const multiple = modeAllowsMultipleCredentials(billingMode);

  const credentialCount = accounts.length + stringRoutes.length;
  /**
   * Both shapes are PRESENT, not merely possible. Accounts and string credentials are
   * separate routing pools (`service-routing.ts`), so a mixed card must not present them as
   * one.
   */
  const mixedDelivery = accounts.length > 0 && stringRoutes.length > 0;

  const noun = accounts.length > 0 && stringRoutes.length === 0 ? "account" : "credential";

  const routedByAccount = accounts.length > 0;
  const routedCredentials = routedByAccount ? accounts : stringRoutes;
  const routedNoun = routedByAccount ? "account" : "credential";
  const [reordering, setReordering] = useState(false);
  const [reorderError, setReorderError] = useState("");

  /**
   * Owned by the card because the endpoint takes the complete order (docs/252-custom-models
   * req 21).
   */
  const reorderStrings = async (routeIds: string[]): Promise<void> => {
    setReordering(true);
    setReorderError("");
    try {
      const res = await fetch(`/api/credential-routes/${service.id}/${billingMode}/order`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ routeIds }),
      });
      if (!res.ok) throw await responseError(res);
      const data = (await res.json()) as { routes: CredentialRoute[] };
      useSettingsStore.getState().setCredentialRoutes(data.routes);
    } catch (err) {
      setReorderError(err instanceof Error && err.message ? err.message : "Failed to reorder the credentials");
      console.error("[services] credential reorder failed:", err);
    } finally {
      setReordering(false);
    }
  };

  const stringDrag = useRowDrag(
    stringRoutes.map((r) => r.id),
    (next) => void reorderStrings(next),
    reordering,
  );

  const routing = !multiple ? undefined : routedCredentials.length > 1 ? (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <CredentialSelectionModeControl
        serviceId={service.id}
        billingMode={billingMode}
        serviceName={service.name}
        noun={routedNoun}
      />
      {/* Keyed on the mode, not on the delivery shape: quota is recorded per route, so a
          string credential reports it too. */}
      {modeReportsQuota(service.id, billingMode) && (
        <FailoverCutoffControls
          serviceId={service.id}
          billingMode={billingMode}
          serviceName={service.name}
          noun={routedNoun}
          {...(provider ? { provider } : {})}
        />
      )}
    </div>
  ) : undefined;

  return (
    <ServiceCard
      service={service}
      billingMode={billingMode}
      credentialCount={credentialCount}
      countNoun={noun}
      modelCount={modelIds(service, billingMode).length}
      onShowModels={onShowModels}
      routing={routing}
      testId={`service-card-${credentialModeKey(service.id, billingMode)}`}
    >
      {/* The service's own standing hazard, where the credential lives — see
          {@link MODE_NOTICES}. Nothing renders for a mode with none. */}
      <ModeNotice serviceId={service.id} billingMode={billingMode} />
      {/* The docs/150 account rows, whole: the login flow and the fallback
          order live there and are not reimplemented here. */}
      {provider && (
        <ProviderAccountRows
          provider={provider}
          agent={agentList.find((a) => a.id === provider)}
          billingMode={billingMode}
          onReconnect={onReconnect}
        />
      )}
      {stringRoutes.length > 0 && (
        <div className="space-y-1">
          {stringRoutes.map((route) => (
            <StringCredentialRow
              key={route.id}
              route={route}

              // The reorder endpoint takes every route of the mode, so a mixed card cannot
              // reorder keys alone.
              drag={multiple && !mixedDelivery ? stringDrag(route.id) : undefined}
            />
          ))}
          {reorderError && (
            <p
              className="px-1 text-[11px] text-(--color-error)"
              role="alert"
              data-testid={`credential-reorder-error-${credentialModeKey(service.id, billingMode)}`}
            >
              {reorderError}
            </p>
          )}
        </div>
      )}
    </ServiceCard>
  );
}

/**
 * A standing billing hazard that no control on the card can show. Keep this map short:
 * docs/252-custom-models req 19 removed per-card prose.
 */
const MODE_NOTICES: Record<string, string> = {
  // docs/272-opencode-inference req 6
  [credentialModeKey("opencode", "sub")]:
    "ShipIt cannot read OpenCode Go's usage — the provider publishes no per-key quota API — so this card shows no remaining figure and reacts only to the plan's own limit errors. If “Use balance” is enabled in the OpenCode console, running out of Go usage continues on your metered Zen credits instead of stopping, and ShipIt is not told.",
};

function ModeNotice({
  serviceId,
  billingMode,
}: {
  serviceId: string;
  billingMode: BillingMode;
}) {
  const notice = MODE_NOTICES[credentialModeKey(serviceId, billingMode)];
  if (!notice) return null;
  return (
    <p
      className="flex items-start gap-1.5 text-[11px] text-(--color-text-tertiary)"
      data-testid={`mode-notice-${credentialModeKey(serviceId, billingMode)}`}
    >
      <WarningIcon
        aria-hidden
        size={ICON_SIZE.XS}
        className="mt-0.5 shrink-0 text-(--color-warning)"
      />
      <span>{notice}</span>
    </p>
  );
}

function snapshotFor(
  limits: SubscriptionLimitsMap,
  route: CredentialRoute,
): SubscriptionLimits | undefined {
  return limits[credentialModeKey(route.serviceId, route.billingMode)]?.[route.id];
}

function StringCredentialRow({
  route,
  drag,
}: {
  route: CredentialRoute;
  drag?: RowDragProps | undefined;
}) {
  const limits = useUiStore((s) => s.subscriptionLimits);
  const [busy, setBusy] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draftLabel, setDraftLabel] = useState("");
  const [value, setValue] = useState("");

  const [error, setError] = useState("");

  const remove = async (): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/credential-routes/${route.id}`, { method: "DELETE" });
      if (!res.ok) throw await responseError(res);
      const data = (await res.json()) as { routes: CredentialRoute[] };
      useSettingsStore.getState().setCredentialRoutes(data.routes);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Failed to remove the credential");
      console.error("[services] credential delete failed:", err);
    } finally {
      setBusy(false);
    }
  };

  const patch = async (body: { label: string } | { secret: string }): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/credential-routes/${route.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw await responseError(res);
      const data = (await res.json()) as { routes: CredentialRoute[] };
      useSettingsStore.getState().setCredentialRoutes(data.routes);
      setValue("");
      setReplacing(false);
      setRenaming(false);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Failed to update the credential");
      console.error("[services] credential update failed:", err);
    } finally {
      setBusy(false);
    }
  };

  const commitRename = (): void => {
    const label = draftLabel.trim();

    // Close on a no-op save too.
    if (!label || label === route.label) { setRenaming(false); return; }
    void patch({ label });
  };

  return (
    <CredentialRowShell
      testId={`credential-row-${route.id}`}
      label={route.label}
      {...(drag ? { drag } : {})}
      menuLabel={`Manage ${route.label}`}
      menuSettingKey="services.credentials"
      quota={

        modeReportsQuota(route.serviceId, route.billingMode) ? (
          <SubscriptionLimitPill
            serviceId={route.serviceId}
            routeId={route.id}
            {...(snapshotFor(limits, route) ? { snapshot: snapshotFor(limits, route) } : {})}
            showRefresh={subQuotaRefreshable(route.serviceId)}
          />
        ) : undefined
      }
      menu={
        <>
          <DropdownMenuItem
            onSelect={() => { setDraftLabel(route.label); setRenaming(true); }}
            data-testid={`credential-rename-${route.id}`}
          >
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => setReplacing(true)}
            data-testid={`credential-replace-${route.id}`}
          >
            Replace secret
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => void remove()}
            disabled={busy}
            className="text-(--color-error) hover:text-(--color-error) focus:text-(--color-error)"
            data-testid={`credential-remove-${route.id}`}
          >
            Remove
          </DropdownMenuItem>
        </>
      }
      error={
        error ? (
          <p
            className="px-1 pb-1 text-[11px] text-(--color-error)"
            role="alert"
            data-testid={`credential-error-${route.id}`}
          >
            {error}
          </p>
        ) : undefined
      }
    >
      {renaming && (
        <input
          autoFocus
          value={draftLabel}
          onChange={(e) => setDraftLabel(e.target.value)}
          data-escape-cancels
          onKeyDown={(e) => {
            if (e.key === "Enter") commitRename();
            if (e.key === "Escape") setRenaming(false);
          }}
          onBlur={commitRename}
          aria-label={`Name for ${route.label}`}
          className="mt-1 w-full rounded border border-(--color-border-secondary) bg-(--color-bg-primary) px-1.5 py-0.5 text-xs text-(--color-text-primary) focus:border-(--color-border-focus) focus:outline-none"
          data-testid={`credential-rename-input-${route.id}`}
        />
      )}
      {replacing && (
        <div className="mt-1 flex gap-1">
          <input
            autoFocus
            type="password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            data-escape-cancels
            onKeyDown={(e) => { if (e.key === "Escape") { setReplacing(false); setValue(""); } }}
            placeholder="Paste the new key"
            aria-label={`New credential for ${route.label}`}
            className="min-w-0 flex-1 rounded border border-(--color-border-secondary) bg-(--color-bg-primary) px-1.5 py-0.5 text-xs text-(--color-text-primary) focus:border-(--color-border-focus) focus:outline-none"
            data-testid={`credential-replace-input-${route.id}`}
          />
          <Button
            variant="secondary"
            size="sm"
            className="rounded"
            disabled={busy || !value.trim()}
            onClick={() => void patch({ secret: value })}
            data-testid={`credential-replace-submit-${route.id}`}
            aria-label={`Save the new credential for ${route.label}`}
          >
            Save
          </Button>
        </div>
      )}
    </CredentialRowShell>
  );
}

/**
 * The floor is `min-content`, the longest `nowrap` name, so that a name is never cut. Below
 * the pair's total width the grid scrolls (`STEP_1_SCROLLER`).
 */
const STEP_1_LIST_COLUMN = "minmax(min-content, 26rem)";

/**
 * One column of step 1's support table, shared by the heads and the cells so the
 * two cannot drift apart. Measured, not guessed: at `4.5rem` the head "Claude
 * Code" clipped to "CLAUDE C…". A longer name now **wraps** inside the column
 * rather than truncating — the grid gives that row's whole track the extra
 * height, so a wrapped head cannot push the columns out of line.
 */
const HARNESS_COLUMN = "w-[5.5rem] shrink-0 text-center";

function addServiceDialogWidth(step1: boolean, harnessCount: number): string {
  if (!step1 || harnessCount === 0) return "28rem";
  return `min(calc(26rem + 1rem + ${harnessCount} * 5.5rem + ${harnessCount - 1} * 0.25rem + 2rem), calc(100vw - 2rem))`;
}

/**
 * Fixed, not a cap: the harness columns arrive with the agent list, and a cap would let the
 * step grow while the user reads it (docs/252-custom-models req 26).
 */
const STEP_1_BODY_HEIGHT = "24rem";

/**
 * Step 1's body, **only where the dialog is a window.** Below `md` it is a
 * fullscreen sheet whose height is the viewport's, and fixing it there would
 * scroll the list (562px at 390px, its rows wrapping) for no gain.
 */
const STEP_1_BODY = "md:h-(--add-service-body)";

/**
 * The sign-in's box has a fixed height, so the dialog does not move during a login
 * (docs/252-custom-models req 26).
 * Each height fits that provider's tallest state, the challenge. The deadline sentence adds
 * two lines (see {@link challengeHasDeadline}), and the narrow sheet wraps taller than the
 * window. Taller content scrolls.
 */
const SIGN_IN_STAGE_HEIGHT = {
  plain: "h-[13rem] md:h-[12rem] overflow-y-auto",
  deadline: "h-[15.5rem] md:h-[14.5rem] overflow-y-auto",
} as const;

/**
 * Two reserved lines for a rejected key, on a step whose height is otherwise its content's.
 * It needs no `shrink-0` only while the stage has no height of its own: in a fixed-height
 * stage this scrollable flex child would shrink to 0 and hide the error.
 */
const KEY_ERROR_SLOT = "h-8 overflow-y-auto";

/**
 * The list and the table scroll as one unit, with the names (`sticky left-0`) and the heads
 * (`sticky top-0`) pinned.
 * Both axes must scroll on THIS element: sticky resolves against the nearest scrolling
 * ancestor, so vertical scrolling one level up would let the heads scroll away.
 */
const STEP_1_SCROLLER = "overflow-x-auto md:min-h-0 md:flex-1 md:overflow-y-auto";

/**
 * Whether a harness can run a service, asked of the catalogue before any credential exists: a
 * tick when it can run every billing mode, a half circle for some. A mode counts when any of
 * its models runs.
 * A fact, not a control: a harness can be added to an image later, so the row stays
 * selectable.
 */
function HarnessSupportCell({ harness, service }: { harness: AgentOption; service: ServiceDef }) {
  const support = harnessServiceSupport(harness.id as AgentId, service.id);
  const supported = support !== "none";
  const runnableModes = service.modes
    .filter((mode) => harnessSupportsMode(harness.id as AgentId, service.id, mode.kind))
    .map((mode) => (mode.kind === "sub" ? "subscription" : "API key"))
    .join(", ");
  const answer =
    support === "some"
      ? `${harness.name} runs ${service.name} (${runnableModes} only)`
      : `${harness.name} ${supported ? "runs" : "cannot run"} ${service.name}`;
  return (
    <span

      className={`${HARNESS_COLUMN} border border-transparent py-2 text-xs`}
      title={answer}
      data-testid={`add-service-support-${service.id}-${harness.id}`}
      data-supported={supported ? "yes" : "no"}
      data-support={support}
    >
      {/*
        The answer is a glyph and nothing else, so it is also said in words, as
        `sr-only` TEXT — review found an `aria-label` here unreliable, this span
        having a generic role.

        **Each cell names BOTH sides**, which is what makes the table readable
        without looking at it: the cells sit in their own column, away from the
        service names, so "runs" alone would be an answer to a question the
        listener cannot see. "Codex cannot run GLM (Z.ai)" stands on its own
        wherever it is read.
      */}
      <span className="sr-only">{answer}</span>
      {support === "all" ? (
        <CheckIcon
          aria-hidden
          size={ICON_SIZE.SM}
          weight="bold"
          className="mx-auto text-(--color-success)"
        />
      ) : support === "some" ? (
        <CircleHalfIcon
          aria-hidden
          size={ICON_SIZE.SM}
          weight="bold"
          className="mx-auto text-(--color-warning)"
        />
      ) : (
        <MinusIcon aria-hidden size={ICON_SIZE.SM} className="mx-auto text-(--color-text-tertiary)" />
      )}
    </span>
  );
}

/**
 * The panel's one flow for adding a credential: service → billing mode → credential
 * (docs/252-custom-models req 17).
 * The account row is created before its login completes ({@link isUnconnectedAttempt}). An
 * unfinished one can also be adopted from an earlier attempt, so leaving cancels its login
 * but deletes it only if this dialog created it.
 */
function AddServiceDialog({
  initialService,
  initialMode,
  reconnectAccountId,
  agentList = [],
  onClose,
}: {
  initialService?: ServiceDef;
  initialMode?: BillingMode;
  /**
   * An existing account that signs in again. Cancelling must leave it connected and in the
   * same position (docs/252-custom-models, plan.md "The compact card").
   */
  reconnectAccountId?: string;

  agentList?: AgentOption[];
  onClose: () => void;
}) {
  const [service, setService] = useState<ServiceDef | undefined>(initialService);
  const [billingMode, setBillingMode] = useState<BillingMode | undefined>(initialMode);
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [startingSignIn, setStartingSignIn] = useState(false);

  const [signInAccountId, setSignInAccountId] = useState<string | undefined>(reconnectAccountId);

  const left = useRef(false);
  /**
   * This dialog created the account it is signing in, which is the only right to delete one
   * on the way out. `isUnconnectedAttempt` cannot answer that: a connected account may have
   * no `externalId`, and a reconnect moves it to `authenticating`. See {@link standDown}.
   */
  const mintedHere = useRef(false);
  /**
   * True once a reconnected account has left `ready`; without it the dialog opens on the
   * success screen until the `authenticating` broadcast lands. It gates `signedIn` only: a
   * refused start leaves the account `ready`, and `attemptUnseen` reports that.
   */
  const [reconnectLeftReady, setReconnectLeftReady] = useState(reconnectAccountId === undefined);
  /**
   * A login was requested and no evidence of it (status, challenge or reason) has arrived, so
   * what the store holds still describes the previous attempt. Armed at each start; disarmed
   * by evidence or by a start that throws.
   */
  const [attemptUnseen, setAttemptUnseen] = useState(reconnectAccountId !== undefined);

  const pickMode = (forService: ServiceDef, mode: BillingMode): void => {
    setBillingMode(mode);
    const provider = accountProviderFor(forService, mode);
    if (!provider || !signInIsTheWholeStep(forService, mode)) return;
    if (!(agentList.find((a) => a.id === provider)?.installed ?? true)) return;
    const known = providerAccountsOf(useSettingsStore.getState().providerAccounts, provider);
    if (signInBlockedReason(known, adoptableAttempt(known, signInAccountId)?.id)) return;
    void startSignIn(forService, mode);
  };

  const pickService = (next: ServiceDef): void => {
    setService(next);
    setError("");

    if (next.modes.length === 1) pickMode(next, next.modes[0].kind);
    else setBillingMode(undefined);
  };

  const acceptsString =
    service && billingMode ? !!modeCredentialFor(service.id, billingMode, "string") : false;
  const acceptsAccount =
    service && billingMode ? !!modeCredentialFor(service.id, billingMode, "account") : false;

  const autoStarts = service && billingMode ? signInIsTheWholeStep(service, billingMode) : false;
  const signInProvider = service && billingMode ? accountProviderFor(service, billingMode) : undefined;
  const providerAccounts = useAllProviderAccounts(signInProvider ?? "claude");
  const accounts = signInProvider ? providerAccounts : [];
  const signInAccount = signInAccountId
    ? accounts.find((a) => a.id === signInAccountId)
    : undefined;
  /**
   * Frozen when the dialog opens: a successful login can rename the account, and a longer
   * title would move the dialog (docs/252-custom-models req 26).
   */
  const openingLabel = useRef(signInAccount?.label);
  if (openingLabel.current === undefined && signInAccount) openingLabel.current = signInAccount.label;

  if (!reconnectLeftReady && signInAccount && signInAccount.status !== "ready") {
    setReconnectLeftReady(true);
  }
  const signedIn = signInAccount?.status === "ready" && reconnectLeftReady;
  const harnessInstalled = signInProvider
    ? (agentList.find((a) => a.id === signInProvider)?.installed ?? true)
    : true;
  /**
   * Installed harnesses only. With none, or before the agent list loads, no table is drawn.
   */
  const supportHarnesses = agentList.filter((a) => a.installed);
  const adoptable = adoptableAttempt(accounts, signInAccountId);

  const blockedBySignIn = signInProvider ? signInBlockedReason(accounts, adoptable?.id) : undefined;
  const signInLoginId = signInProvider ? loginForProvider(signInProvider) : undefined;
  const authKey = signInLoginId && signInAccountId
    ? providerAccountAuthKey(signInLoginId, signInAccountId)
    : undefined;

  const authStatus = useAuthStatus(signInProvider === "claude" ? signInAccountId : undefined);
  const pendingAuth = useSettingsStore((s) => (authKey ? s.providerAccountAuths[authKey] : undefined));
  const authError = useSettingsStore((s) => (authKey ? s.providerAccountAuthErrors[authKey] : undefined));

  /**
   * Used as the box's key: a new challenge URI gets a new box, so an earlier scroll cannot
   * hide it.
   */
  const challengeUri = pendingAuth?.verificationUri;

  if (attemptUnseen && (signInAccount?.status === "authenticating" || pendingAuth || authError)) {
    setAttemptUnseen(false);
  }
  /**
   * The attempt stopped without connecting. Each clause excludes a state that only looks
   * stopped:
   * - `startingSignIn`: the row is created `unavailable` before its login is requested.
   * - `attemptUnseen`: the store still describes the previous attempt.
   * - the status: `authenticating` without a challenge is a login that is starting, while a
   * login that dies without a reason leaves that status.
   * `reconnectLeftReady` is left out on purpose: a refused reconnect leaves the row `ready`.
   */
  const signInStalled = !!signInAccount && !signedIn && !pendingAuth && !startingSignIn
    && !attemptUnseen
    && (!!authError || signInAccount.status !== "authenticating");

  /**
   * Nothing is in flight or connected. This hides the token field while a sign-in runs:
   * beside the challenge it reads as a second place for the authorization code, and saving
   * the code there stores a credential that cannot work.
   */
  const signInIdle = !pendingAuth && !signedIn && !startingSignIn
    && (!signInAccount || signInStalled);

  /**
   * The user has started on the token path, so *Save* becomes the primary button instead of
   * *Sign in*.
   */
  const tokenEntered = acceptsString && !!secret.trim();

  /**
   * The `(service, mode)` are arguments rather than closure reads because
   * {@link pickMode} calls this from the very click that chose them: `service`
   * and `billingMode` are still the previous render's values there. Both
   * default to state for the ordinary caller — the button.
   */
  const startSignIn = async (
    forService = service,
    forMode = billingMode,
  ): Promise<void> => {
    const provider = forService && forMode ? accountProviderFor(forService, forMode) : undefined;
    if (!provider) return;

    const known = providerAccountsOf(useSettingsStore.getState().providerAccounts, provider);
    setStartingSignIn(true);

    setAttemptUnseen(true);
    setError("");
    try {

      const existing = adoptableAttempt(known, signInAccountId);
      /**
       * Clear the previous reason synchronously, before the first `await`: `attemptUnseen`
       * disarms on any reason and would take the old one for this attempt.
       */
      const startingLoginId = loginForProvider(provider);
      if (existing && startingLoginId) {
        useSettingsStore.getState().setProviderAccountAuthError(startingLoginId, existing.id, null);
      }
      const account = existing ?? await createAccount(provider, known.map((a) => a.id));
      // Set before any exit below: from here on this dialog may delete the account.
      if (!existing && account) mintedHere.current = true;
      if (!account) {
        setError("Could not start the sign-in — no account was created.");
        setAttemptUnseen(false);
        return;
      }

      setSignInAccountId(account.id);
      /**
       * Whoever leaves last cleans up: a user who pressed Esc while the create was in flight
       * closed the dialog before it had an id to abandon. `left` is a ref so that the answer
       * is not a render behind.
       */
      if (left.current) {
        standDown(provider, account, !existing);
        return;
      }

      if (existing) {
        const refused = await cancelAccountLogin(provider, account.id);
        const loginId = loginForProvider(provider);
        if (refused) {
          const store = useSettingsStore.getState();
          // Without a challenge on screen the row can still read `authenticating`, and only a reason in the store ends the wait.
          if (loginId && !store.providerAccountAuths[providerAccountAuthKey(loginId, account.id)]) {
            store.setProviderAccountAuthError(loginId, account.id, refused.message);
          } else setError(refused.message);
          setAttemptUnseen(false);
          return;
        }

        if (loginId) useSettingsStore.getState().setProviderAccountAuth(loginId, account.id, null);
      }
      if (left.current) {
        standDown(provider, account, !existing);
        return;
      }
      await startAccountLogin(provider, account.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start the sign-in");
      setAttemptUnseen(false);
    } finally {
      setStartingSignIn(false);
    }
  };

  /**
   * A reconnect signs in on mount, because this dialog is mounted by the *Reconnect* click.
   * The ref keeps it to one sign-in: `startSignIn` is re-created on every render and cannot
   * be a dependency.
   */
  const reconnectStarted = useRef(false);

  // eslint-disable-next-line no-restricted-syntax -- mount IS the event: this dialog is mounted BY the Reconnect click, and the start must own `startingSignIn`/`left`, which only `startSignIn` does.
  useEffect(() => {
    if (reconnectAccountId === undefined || reconnectStarted.current) return;
    reconnectStarted.current = true;
    void startSignIn(initialService, initialMode);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- run-once by `reconnectStarted`; `startSignIn` is re-created each render and must not re-trigger it, and the three props are fixed for this dialog's life (a reconnect never becomes an add)
  }, []);

  /**
   * Every way out of an unfinished flow (Cancel, Esc, backdrop, close) abandons it: a service
   * the user has not finished connecting is never listed (docs/252-custom-models req 17).
   */
  const cancel = (): void => {

    left.current = true;
    if (signInProvider && signInAccountId && !signedIn) {
      standDown(signInProvider, signInAccount, mintedHere.current);
    }
    onClose();
  };

  const save = async (): Promise<void> => {
    if (!service || !billingMode) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/credential-routes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serviceId: service.id, billingMode, secret }),
      });
      const data = (await res.json()) as { routes?: CredentialRoute[]; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.routes) useSettingsStore.getState().setCredentialRoutes(data.routes);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save the credential");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(isOpen) => { if (!isOpen) cancel(); }}>
      {/* Only step 1 is wide, by exactly the harness table. Step 1 and the sign-in have fixed
          heights, because only they change while open (docs/252-custom-models req 26). */}
      <DialogContent
        className="rounded-lg border-(--color-border-secondary) p-4 md:w-(--add-service-width) md:max-w-(--add-service-width)"
        style={
          {
            "--add-service-width": addServiceDialogWidth(!service, supportHarnesses.length),
            "--add-service-body": STEP_1_BODY_HEIGHT,
          } as CSSProperties
        }
        data-testid="add-service-dialog"
      >
        {/* On a reconnect the title names the account, so the user knows which credential
            changes. */}
        {/* Always two lines, clamped: a title that wraps on a later step would move the
            dialog. `pr-7` clears the close button. */}
        <DialogTitle
          className="h-10 line-clamp-2 pr-7 text-sm font-semibold"
          data-testid="add-service-title"
        >
          {reconnectAccountId === undefined ? "Add a model provider" : "Reconnect"}
          {service ? ` — ${service.name}` : ""}
          {reconnectAccountId !== undefined && openingLabel.current ? ` · ${openingLabel.current}` : ""}
        </DialogTitle>

        {!service && (
          /* A flex column so the list takes the body's height and the caption
             under it stays put: the list is the part that grows with the
             catalogue, and it is the part that should scroll. */
          <div className={`mt-3 md:flex md:flex-col ${STEP_1_BODY}`} data-testid="add-service-step-service">
            {/* The list and the table are subgrids over the same rows, so a row that wraps
                keeps its ticks level. */}
            <div className={STEP_1_SCROLLER}>
              <div
                className="grid gap-x-4 gap-y-1"
                style={{
                  gridTemplateColumns:
                    supportHarnesses.length > 0
                      ? `${STEP_1_LIST_COLUMN} auto`
                      : STEP_1_LIST_COLUMN,
                  gridTemplateRows: `repeat(${allServices().length + 1}, auto)`,
                }}
              >
                {/* `sticky left-0` keeps the names beside the ticks while those scroll. The
                    answers stay out of the row, which is a control. */}
                <div className="sticky left-0 z-10 row-span-full grid grid-rows-subgrid gap-y-1 bg-(--color-bg-elevated) pr-1">
                  {/* Both heads are `sticky top-0` because the step's body is
                      fixed (req 26) and the list outgrows it as the
                      catalogue does — one more service and it scrolls. Without
                      this that scroll takes the harness names with it and leaves
                      a grid of ticks above no labels, which would make the body's
                      height load-bearing for whether the table can be read. */}
                  <p className="sticky top-0 z-10 bg-(--color-bg-elevated) pb-0.5 text-[10px] uppercase tracking-wider text-(--color-text-tertiary)">
                    1 · Which provider
                  </p>
                  {allServices().map((s) => (
                    <button
                      key={s.id}
                      onClick={() => pickService(s)}
                      className="flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-0.5 rounded-md border border-(--color-border-secondary) px-2.5 py-2 text-left text-xs text-(--color-text-primary) hover:bg-(--color-bg-hover)"
                      data-testid={`add-service-option-${s.id}`}
                    >
                      <span className="flex items-center gap-2">
                        <span className="flex w-3 shrink-0 justify-center">
                          <ServiceLogo service={s} />
                        </span>
                        {/*
                          `whitespace-nowrap` is what makes the column's
                          `min-content` floor mean "the longest title": a name
                          that cannot break is a minimum the grid must honour,
                          so the title is never cut and never split across two
                          lines either. The modes wrap under it instead.
                        */}
                        <span className="whitespace-nowrap">{s.name}</span>
                      </span>
                      <span className="shrink-0 text-(--color-text-tertiary)">
                        {s.modes.map((m) => MODE_LABEL[m.kind]).join(" · ")}
                      </span>
                    </button>
                  ))}
                </div>

                {/* A subgrid over the list's rows; both walk `allServices()` in the same
                    order. */}
                {supportHarnesses.length > 0 && (
                  <div
                    className="row-span-full grid grid-rows-subgrid gap-y-1"
                    data-testid="add-service-support-table"
                  >
                    {/* Sticky for the same reason as the list's head beside it:
                        a tick means nothing under a name that has scrolled off. */}
                    <div className="sticky top-0 z-10 flex items-end gap-1 bg-(--color-bg-elevated) pb-0.5">
                      {supportHarnesses.map((harness) => (
                        <span
                          key={harness.id}
                          className={`${HARNESS_COLUMN} break-words text-[10px] uppercase tracking-wider text-(--color-text-tertiary)`}
                          data-testid={`add-service-support-head-${harness.id}`}
                        >
                          {harness.name}
                        </span>
                      ))}
                    </div>
                    {allServices().map((s) => (
                      <div key={s.id} className="flex items-center gap-1">
                        {supportHarnesses.map((harness) => (
                          <HarnessSupportCell key={harness.id} harness={harness} service={s} />
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
            {supportHarnesses.length > 0 && (
              <p className="pt-2 text-[11px] text-(--color-text-tertiary)">
                A tick means that harness can run the provider&rsquo;s models. A provider no column
                ticks has no harness here to drive it.
              </p>
            )}
          </div>
        )}

        {service && !billingMode && (
          /* Two rows and a sentence, and nothing here changes while the step is
             open — so it is exactly that tall. Held to step 1's height it was
             250px of white space with the rows floating in the middle of it. */
          <div className="mt-3 space-y-1" data-testid="add-service-step-mode">
            <p className="text-[10px] uppercase tracking-wider text-(--color-text-tertiary)">
              2 · How do you pay for it
            </p>
            {service.modes.map((m) => (
              <button
                key={m.kind}
                onClick={() => pickMode(service, m.kind)}
                className="flex w-full items-center justify-between gap-3 rounded-md border border-(--color-border-secondary) px-2.5 py-2 text-left text-xs text-(--color-text-primary) hover:bg-(--color-bg-hover)"
                data-testid={`add-service-mode-${m.kind}`}
              >
                {/* Wraps, like the service names one step earlier: the label is
                    what the button is, and the count beside it is `shrink-0`. */}
                <span className="min-w-0 break-words">{MODE_LABEL[m.kind]}</span>
                <span className="shrink-0 text-(--color-text-tertiary)">
                  {m.models.length} model{m.models.length === 1 ? "" : "s"}
                </span>
              </button>
            ))}
            <p className="pt-1 text-[11px] text-(--color-text-tertiary)">
              These are not interchangeable: they can offer different models and they bill
              differently, so you pick one per credential.
            </p>
          </div>
        )}

        {service && billingMode && (
          <div className="mt-3 space-y-2" data-testid="add-service-step-credential">
            {/* Titled for the primary path: a mode that takes an account is connected by
                signing in. */}
            <p className="text-[10px] uppercase tracking-wider text-(--color-text-tertiary)">
              3 · {acceptsAccount ? "Sign in" : "Paste the key"}
            </p>
            {/* The sign-in content that changes stays inside this box. The model chips stay
                outside because they are the same in every state. */}
            <div
              key={challengeUri ?? "no-challenge"}
              className={`flex flex-col gap-2 ${
                acceptsAccount
                  ? SIGN_IN_STAGE_HEIGHT[
                    signInProvider && challengeHasDeadline(signInProvider) ? "deadline" : "plain"
                  ]
                  : ""
              }`}
              data-testid="add-service-stage"
            >
              {acceptsAccount && (
                <div className="space-y-2" data-testid="add-service-account-only">
                  {signedIn ? (
                    <p className="text-xs text-(--color-success)" data-testid="add-service-signed-in">
                      Connected. {service.name} {MODE_LABEL[billingMode].toLowerCase()} is ready —
                      its models are selectable now.
                    </p>
                  ) : signInStalled ? (

                    <AuthPanel>
                      <p className="text-xs text-(--color-text-error)" data-testid="add-service-signin-stalled">
                        {authError ?? "The sign-in stopped before the account connected."} Try again
                        below, or close this to add nothing.
                      </p>
                      {signInProvider && signInAccountId && (
                        <AuthCliOutput provider={signInProvider} accountId={signInAccountId} />
                      )}
                    </AuthPanel>
                  ) : signInAccount || startingSignIn ? (
                    <>
                      {pendingAuth && signInAccount ? (

                        <AccountChallenge
                          provider={signInProvider ?? "claude"}
                          account={signInAccount}
                          serviceName={service.name}
                          onError={setError}
                        />
                      ) : (

                        <ChallengePlaceholder
                          shape={signInProvider && PASTE_SHAPED_SIGN_INS.has(signInProvider) ? "paste" : "code"}
                          {...(authStatus ? { status: authStatus } : {})}
                          testId="add-service-signin-starting"
                        >
                          {/* The buffer, collapsed, and in the same place it will
                              be a moment from now — so the panel is the whole of
                              the sign-in and the arrival of the field moves
                              nothing. */}
                          {signInProvider && (
                            <AuthCliOutput
                              provider={signInProvider}
                              {...(signInAccountId ? { accountId: signInAccountId } : {})}
                              evenWhenEmpty
                            />
                          )}
                        </ChallengePlaceholder>
                      )}
                      <p className="text-[11px] text-(--color-text-tertiary)">
                        Keep this open until the account connects — this step will say so.
                        Closing it, however you close it, calls the sign-in off and adds nothing.
                      </p>
                    </>
                  ) : (
                    <p className="text-xs text-(--color-text-secondary)">
                      {service.name}&rsquo;s {MODE_LABEL[billingMode].toLowerCase()} is connected by
                      signing in, which happens right here — ShipIt never sees your password.
                    </p>
                  )}
                  {!harnessInstalled && (
                    <p className="text-xs text-(--color-text-error)" data-testid="add-service-harness-missing">
                      The harness that runs this sign-in is not installed, so this subscription
                      cannot be connected on this install.
                    </p>
                  )}
                  {!signInAccount && blockedBySignIn && (
                    <p className="text-xs text-(--color-text-error)" data-testid="add-service-signin-blocked">
                      {blockedBySignIn}
                    </p>
                  )}
                </div>
              )}
              {acceptsString && (!acceptsAccount || signInIdle) && (
                <>
                  {acceptsAccount && (
                    <p
                      className="pt-1 text-[10px] uppercase tracking-wider text-(--color-text-tertiary)"
                      data-testid="add-service-string-alternative"
                    >
                      Or paste a token
                    </p>
                  )}
                  <input

                    autoFocus={!acceptsAccount}
                    type="password"
                    value={secret}
                    onChange={(e) => { setSecret(e.target.value); setError(""); }}
                    placeholder="…"
                    aria-label={`${service.name} credential`}
                    className="w-full rounded-md border border-(--color-border-secondary) bg-(--color-bg-primary) px-2 py-1.5 text-xs text-(--color-text-primary) focus:border-(--color-border-focus) focus:outline-none"
                    data-testid="add-service-secret"
                  />
                  <p className="text-[11px] text-(--color-text-tertiary)">
                    {modeAllowsMultipleCredentials(billingMode)
                      ? "ShipIt fails over between the credentials of one subscription when one runs out."
                      : "One key per provider. Metered — no quota to report, so its card shows no usage."}
                  </p>
                  {/* The same hazard the card will carry, said BEFORE the key is
                      pasted — the one moment the user can still decide against
                      the mode. */}
                  <ModeNotice serviceId={service.id} billingMode={billingMode} />
                </>
              )}
              {acceptsAccount ? (
                error && (
                  <p className="text-xs text-(--color-text-error)" data-testid="add-service-error">{error}</p>
                )
              ) : (
                <div className={KEY_ERROR_SLOT} data-testid="add-service-error-slot">
                  {error && (
                    <p className="text-xs text-(--color-text-error)" data-testid="add-service-error">{error}</p>
                  )}
                </div>
              )}
            </div>
            <div className="flex flex-wrap gap-1" data-testid="add-service-models">
              {modelIds(service, billingMode).map((id) => (
                <span
                  key={id}
                  className="rounded bg-(--color-bg-secondary) px-1.5 py-0.5 text-[10px] text-(--color-text-tertiary)"
                >
                  {id}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* ONE row of `md` buttons, in every state: which buttons are in it
            changes as the sign-in proceeds (Cancel becomes Done, Save and Sign
            in come and go), and its height must not — it sits below the fixed
            box, so a second row here would move the window as surely as a taller
            panel would. `flex-nowrap` is the default and is written out
            because it is load-bearing; a guard test pins it and the size. */}
        <div className="mt-4 flex flex-nowrap justify-end gap-2" data-testid="add-service-footer">
          {/* Once the account is connected there is nothing left to call off,
              so the way out stops being "Cancel" and becomes "Done" — which is
              also the confirmation, since the flow's last screen is the one
              saying the service is ready. */}
          {signedIn ? (
            <Button
              variant="primary"
              size="md"
              className="rounded-md"
              onClick={onClose}
              data-testid="add-service-done"
            >
              Done
            </Button>
          ) : (
            <Button variant="ghost" size="md" className="rounded-md" onClick={cancel}>
              Cancel
            </Button>
          )}
          {/* Save shares the `signInIdle` gate with its field, so it cannot outlive the input
              it acts on. Where an account path exists, it is primary only once a token is
              entered. */}
          {acceptsString && (!acceptsAccount || signInIdle) && (
            <Button

              variant={acceptsAccount && !tokenEntered ? "secondary" : "primary"}
              size="md"
              className="rounded-md"
              disabled={!service || !billingMode || !secret.trim() || saving}
              onClick={() => void save()}
              data-testid="add-service-save"
            >
              {saving ? "Saving..." : "Save"}
            </Button>
          )}
          {/* `signInIdle` hides this from the click that starts a sign-in: a press during the
              login would restart it. A login that hangs without sending a code is recovered
              by closing the dialog. */}
          {acceptsAccount && signInIdle && (
            <Button

              variant={autoStarts || tokenEntered ? "secondary" : "primary"}
              size="md"
              className="rounded-md"
              disabled={!harnessInstalled || !!blockedBySignIn}
              onClick={() => void startSignIn()}
              data-testid="add-service-sign-in"
            >
              {signInStalled ? "Try again" : `Sign in to ${service?.name ?? "the provider"}`}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
