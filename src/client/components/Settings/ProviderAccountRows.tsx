import type { LoginIntegrationId } from "../../../server/shared/catalogue/types.js";
import { useState } from "react";
import { ArrowSquareOutIcon, XIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../design-tokens.js";
import type { AgentOption } from "../../agent-types.js";
import type { AgentId, CredentialRoute, SubscriptionLimits, SubscriptionLimitsMap } from "../../../server/shared/types.js";
import { getService, loginIntegrationForService, modeReportsQuota, nativeServiceForHarness, subQuotaRefreshable } from "../../../server/shared/catalogue/index.js";
import { Button, buttonVariants } from "../ui/button.js";
import { cn } from "../../utils/cn.js";
import { DropdownMenuItem } from "../ui/dropdown-menu.js";
import { SubscriptionLimitPill } from "../SubscriptionLimitsBadge.js";
import { useUiStore } from "../../stores/ui-store.js";
import type { ProviderAccountNotice } from "../../stores/settings-store.js";
import {
  useSettingsStore,
  providerAccountAuthKey,
  EMPTY_AUTH_DIAGNOSTICS,
} from "../../stores/settings-store.js";
import { CredentialRowShell } from "./CredentialRowShell.js";
import { credentialStatusWord, isUnconnectedAttempt } from "../../utils/credential-state.js";
import { useRowDrag } from "./useRowDrag.js";

/**
 * The account rows of an account-backed subscription, and the sign-in pieces that
 * the add-service dialog renders (docs/252-custom-models req 17).
 */

export function serviceIdForProvider(provider: AgentId): string {
  return nativeServiceForHarness(provider) ?? provider;
}

export function loginForProvider(provider: AgentId): LoginIntegrationId | undefined {
  return loginIntegrationForService(serviceIdForProvider(provider));
}

/** The catalogue's name for that service — "Anthropic", never "Claude". */
export function serviceNameForProvider(provider: AgentId): string {
  const serviceId = serviceIdForProvider(provider);
  return getService(serviceId)?.name ?? serviceId;
}

/**
 * Harnesses whose sign-in runs their CLI. Used only to reserve the output
 * disclosure before the first line: output that arrives is shown for any harness.
 * OpenCode is absent because it has no login of its own.
 */
const CLI_DRIVEN_SIGN_INS: ReadonlySet<AgentId> = new Set<AgentId>([
  "claude",
  "antigravity",
  "codex",
  "grok",
]);

const harnessNames: Record<AgentId, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  opencode2: "OpenCode 2",
  grok: "Grok Build",
  antigravity: "Antigravity",
};

function NoticeLine({
  notice,
  onDismiss,
  testId,
}: {
  notice: ProviderAccountNotice;

  onDismiss?: () => void;
  testId: string;
}) {
  return (
    <div
      className={`flex items-start justify-between gap-2 rounded-md border px-2 py-1.5 text-xs ${
        notice.kind === "error"
          ? "border-(--color-error) text-(--color-error)"
          : "border-(--color-border-secondary) text-(--color-text-secondary)"
      }`}
      role={notice.kind === "error" ? "alert" : "status"}
      data-testid={testId}
    >
      <span className="min-w-0">{notice.message}</span>
      {onDismiss && (
        <button
          onClick={onDismiss}
          aria-label="Dismiss"
          className="shrink-0 text-(--color-text-tertiary) hover:text-(--color-text-primary)"
          data-testid={`${testId}-dismiss`}
        >
          <XIcon size={ICON_SIZE.XS} />
        </button>
      )}
    </div>
  );
}

export function useProviderAccounts(provider: AgentId): CredentialRoute[] {
  return useAllProviderAccounts(provider).filter((account) => !isUnconnectedAttempt(account));
}

export function useAllProviderAccounts(provider: AgentId): CredentialRoute[] {
  return providerAccountsOf(useSettingsStore((s) => s.providerAccounts), provider);
}

/**
 * The same narrowing as a plain function, for a caller that must read the list
 * **inside an event handler** rather than at render: the click that chooses a
 * billing mode also starts that mode's sign-in, and the hook above is keyed on
 * the mode already in state — a render behind.
 */
export function providerAccountsOf(
  allAccounts: CredentialRoute[],
  provider: AgentId,
): CredentialRoute[] {

  const serviceId = serviceIdForProvider(provider);
  return allAccounts.filter((account) => account.serviceId === serviceId);
}

function signingInAccount(accounts: CredentialRoute[]): CredentialRoute | undefined {
  return accounts.find((account) => account.status === "authenticating");
}

const messageOf = (err: unknown, fallback: string): string =>
  err instanceof Error && err.message ? err.message : fallback;

async function request<T>(url: string, init?: RequestInit): Promise<T> {

  const hasBody = init?.body !== undefined && init?.body !== null;
  const res = await fetch(url, {
    ...init,
    headers: hasBody ? { "Content-Type": "application/json" } : {},
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

/** Separate from {@link createAccount}, so that a failed attempt can be retried on the same account. */
export const startAccountLogin = (provider: AgentId, accountId: string): Promise<unknown> =>
  request(`/api/provider-accounts/${provider}/${accountId}/login`, { method: "POST" });

export async function createAccount(
  provider: AgentId,
  knownAccountIds: Iterable<string>,
): Promise<CredentialRoute | undefined> {
  const known = new Set(knownAccountIds);
  const result = await request<{ account?: CredentialRoute; accounts: CredentialRoute[] }>(
    "/api/provider-accounts",
    { method: "POST", body: JSON.stringify({ provider }) },
  );
  useSettingsStore.getState().setProviderAccounts(result.accounts);
  if (result.account) return result.account;
  const serviceId = serviceIdForProvider(provider);
  return result.accounts.find(
    (account) => account.serviceId === serviceId && !known.has(account.id),
  );
}

/** Resolves with the error of a refused cancel; the caller decides who hears of it. */
export async function cancelAccountLogin(provider: AgentId, accountId: string): Promise<Error | undefined> {
  try {
    await request(`/api/provider-accounts/${provider}/${accountId}/login/cancel`, { method: "POST" });
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

// The dialog is already closed. An account that is gone needs no cancel, so its error is not news.
function toastSignInLeftBehind(accountId: string, err: unknown): void {
  if (!useSettingsStore.getState().providerAccounts.some((account) => account.id === accountId)) return;
  useUiStore.getState().setToast({ message: `Could not cancel the sign-in: ${messageOf(err, "the request failed")}`, variant: "error" });
}

export async function leaveAccountLogin(provider: AgentId, accountId: string): Promise<void> {
  const err = await cancelAccountLogin(provider, accountId);
  if (err) toastSignInLeftBehind(accountId, err);
}

export async function abandonAccount(provider: AgentId, accountId: string): Promise<void> {
  const refused = await cancelAccountLogin(provider, accountId);
  try {
    const result = await request<{ accounts: CredentialRoute[] }>(
      `/api/provider-accounts/${provider}/${accountId}`,
      { method: "DELETE" },
    );
    useSettingsStore.getState().setProviderAccounts(result.accounts);
  } catch (err) {
    toastSignInLeftBehind(accountId, err);
    // Its challenge is still good, because the server kept the sign-in.
    if (refused && useSettingsStore.getState().providerAccounts.some((account) => account.id === accountId)) return;
  }
  const loginId = loginForProvider(provider);
  if (loginId) useSettingsStore.getState().setProviderAccountAuth(loginId, accountId, null);
}

export function signInBlockedReason(accounts: CredentialRoute[], accountId?: string): string | undefined {
  const signingIn = signingInAccount(accounts);
  if (!signingIn || signingIn.id === accountId) return undefined;
  return `Finish or cancel the sign-in on "${signingIn.label}" first.`;
}

const CHALLENGE_BOX =
  "space-y-2 rounded-md border border-(--color-border-secondary) bg-(--color-bg-primary) p-3";

const PULSE = "animate-pulse rounded bg-(--color-bg-secondary)";

/** Shared by the waiting, challenge and failure states of a sign-in, so that the box stays and its contents change. */
export function AuthPanel({
  busy,
  testId,
  children,
}: {
  busy?: boolean;
  testId?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={CHALLENGE_BOX} data-testid={testId} {...(busy ? { "aria-busy": true } : {})}>
      {children}
    </div>
  );
}

/**
 * Stands in for {@link AccountChallenge} until the link arrives, with the same box
 * and slot heights, so that the button and the field appear where their
 * placeholders were.
 */
export function ChallengePlaceholder({
  shape,
  status,
  testId,
  children,
}: {
  shape: "code" | "paste";

  status?: string;
  testId?: string;
  children?: React.ReactNode;
}) {
  return (
    <AuthPanel busy testId={testId}>
      {/* `h-8`: the slot this stands in for is a full-width `md` button, and the
          stand-in has to be the same height or the box changes height. */}
      {status ? (
        <div className="flex h-8 items-center">
          <p className="truncate text-xs text-(--color-text-secondary)">{status}</p>
        </div>
      ) : (
        <div className={`h-8 w-full ${PULSE}`} />
      )}
      {shape === "code" ? (
        <div>
          <div className={`h-4 w-40 ${PULSE}`} />
          <div className={`mt-1 h-7 w-44 ${PULSE}`} />
        </div>
      ) : (

        <div className="flex gap-2">
          <div className={`h-[34px] min-w-0 flex-1 ${PULSE}`} />
          <div className={`h-[34px] w-28 ${PULSE}`} />
        </div>
      )}
      {children}
    </AuthPanel>
  );
}

/** ShipIt's own message about the phase of the sign-in, not the CLI's output. */
export function useAuthStatus(accountId: string | undefined): string | undefined {
  const all = useSettingsStore((s) => s.authDiagnostics);
  const diagnostics = (accountId ? all[accountId] : undefined) ?? EMPTY_AUTH_DIAGNOSTICS;
  return diagnostics.message ?? undefined;
}

/** Labelled by harness, not by service, because the log describes that CLI's sign-in. */
export function AuthCliOutput({
  provider,
  accountId,
  evenWhenEmpty,
}: {
  provider: AgentId;

  accountId?: string;

  evenWhenEmpty?: boolean;
}) {
  const allDiagnostics = useSettingsStore((s) => s.authDiagnostics);
  const diagnostics = (accountId ? allDiagnostics[accountId] : undefined)
    ?? EMPTY_AUTH_DIAGNOSTICS;
  // Held in the store, because the waiting panel and the challenge each render
  // this disclosure during one sign-in, and local state would close it between them.
  const open = useSettingsStore((s) => (accountId ? s.authOutputOpen[accountId] ?? false : false));
  const setOpen = useSettingsStore((s) => s.setAuthOutputOpen);
  const { entries } = diagnostics;
  if (entries.length === 0 && !(evenWhenEmpty && CLI_DRIVEN_SIGN_INS.has(provider))) return null;

  return (
    <details
      className="group"
      open={open}
      onToggle={(event) => { if (accountId) setOpen(accountId, event.currentTarget.open); }}
      data-testid={`provider-account-diagnostics-${accountId ?? "pending"}`}
    >
      <summary className="cursor-pointer select-none text-xs text-(--color-text-link) transition-colors hover:text-(--color-accent)">
        {harnessNames[provider]} CLI output{entries.length > 0 ? ` (${entries.length})` : ""}
      </summary>
      {/* `flex-col-reverse` keeps the newest line in view without fighting a user who scrolled up. */}
      <div
        className="mt-2 flex max-h-48 flex-col-reverse overflow-auto rounded-md border border-(--color-border-secondary) bg-(--color-bg-secondary) p-2"
        data-testid={`provider-account-diagnostics-scroll-${accountId ?? "pending"}`}
      >
        <pre className="whitespace-pre-wrap break-words font-mono text-[10px] leading-[14px] text-(--color-text-secondary)">
          {entries.map((entry) =>
            `${entry.timestamp} ${entry.level.toUpperCase()} ${entry.source}: ${entry.message}`,
          ).join("\n")}
        </pre>
      </div>
    </details>
  );
}

/**
 * A challenge the provider closes on its own clock, said before the user starts
 * it. Antigravity's CLI prints `Waiting for authentication (timeout 60s)` and
 * gives up there (measured, docs/301-antigravity-harness/probes/signin-exit-shape.md) —
 * a whole Google consent round trip inside a minute, so an unhurried user loses
 * the attempt and only learns the rule from the failure.
 */
const CHALLENGE_DEADLINE: Partial<Record<AgentId, string>> = {
  antigravity: "The code expires about 60 seconds after this link appears. If it lapses, start again.",
};

/** The deadline takes two lines, which the sign-in's fixed-height box must reserve (docs/252-custom-models req 26). */
export function challengeHasDeadline(provider: AgentId): boolean {
  return CHALLENGE_DEADLINE[provider] !== undefined;
}

/** The only challenge UI, so that a first and a later account connect the same way (docs/150-multiple-provider-subscriptions req 16). */
export function AccountChallenge({
  provider,
  account,
  serviceName,
  onError,
}: {
  provider: AgentId;
  account: CredentialRoute;
  serviceName: string;
  onError: (message: string) => void;
}) {
  const auths = useSettingsStore((s) => s.providerAccountAuths);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  // The submitted code is spent, not the challenge: a different code re-enables the
  // button in case the event that ends this sign-in is lost, and a new link retires both.
  const [submittedFor, setSubmittedFor] = useState<{ uri: string; code: string } | null>(null);
  const loginId = loginForProvider(provider);
  const pendingAuth = loginId ? auths[providerAccountAuthKey(loginId, account.id)] ?? null : null;
  if (!pendingAuth) return null;
  const submitted = submittedFor?.uri === pendingAuth.verificationUri;
  const alreadySent = submitted && submittedFor?.code === code.trim();

  const submit = async () => {
    const trimmed = code.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await request(`/api/provider-accounts/${provider}/${account.id}/login/code`, {
        method: "POST",
        body: JSON.stringify({ code: trimmed }),
      });
      setSubmittedFor({ uri: pendingAuth.verificationUri, code: trimmed });
    } catch (err) {
      onError(messageOf(err, "Failed to submit authorization code"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthPanel testId={`provider-account-challenge-${account.id}`}>
      {/* Button-styled, but still an `<a>`, so cmd-click and long-press work.
          The label truncates and the icon does not: the icon is what says this
          leaves ShipIt, and the base class is `whitespace-nowrap`, so without
          both the label pushes the icon to zero width in a narrow dialog. */}
      <a
        href={pendingAuth.verificationUri}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(buttonVariants({ variant: "cta", size: "md" }), "w-full")}
      >
        <span className="min-w-0 truncate">Open {serviceName} authentication page</span>
        <ArrowSquareOutIcon aria-hidden size={ICON_SIZE.SM} className="shrink-0" />
      </a>
      {pendingAuth.userCode ? (
        <div>
          <p className="text-xs text-(--color-text-secondary)">Enter this code on that page:</p>
          <p
            className="mt-1 font-mono text-lg tracking-widest text-(--color-text-primary)"
            data-testid={`provider-account-user-code-${account.id}`}
          >
            {pendingAuth.userCode}
          </p>
        </div>
      ) : (
        <div className="space-y-1">
          <div className="flex gap-2">
            <input
              value={code}
              onChange={(event) => setCode(event.target.value)}
              placeholder="Paste authorization code"
              aria-label={`Authorization code for ${account.label}`}
              className="min-w-0 flex-1 rounded-md border border-(--color-border-secondary) bg-(--color-bg-secondary) px-2 py-1.5 text-sm text-(--color-text-primary) focus:border-(--color-border-focus) focus:outline-none"
            />
            <Button
              variant="primary"
              size="md"
              disabled={busy || !code.trim() || alreadySent}
              onClick={() => void submit()}
            >
              Submit code
            </Button>
          </div>
          {/* Reserved, so that the confirmation does not grow the panel under the pointer. */}
          <div className="h-4">
            {submitted ? (
              <p
                className="truncate text-xs leading-4 text-(--color-text-secondary)"
                data-testid={`provider-account-code-submitted-${account.id}`}
              >
                Code submitted — completing sign-in…
              </p>
            ) : null}
          </div>
        </div>
      )}

      {CHALLENGE_DEADLINE[provider] ? (
        <p className="text-xs text-(--color-text-secondary)">{CHALLENGE_DEADLINE[provider]}</p>
      ) : null}

      {/* For every harness: some sign-in failures are explained only by the CLI's own output. */}
      <AuthCliOutput provider={provider} accountId={account.id} />
    </AuthPanel>
  );
}

function snapshotFor(
  limits: SubscriptionLimitsMap,
  account: CredentialRoute,
): SubscriptionLimits | undefined {
  return limits[`${account.serviceId}:sub`]?.[account.id];
}

export function ProviderAccountRows({
  provider,
  agent,
  billingMode,
  onReconnect,
}: {
  provider: AgentId;
  agent: AgentOption | undefined;

  billingMode: string;
  /** Opens the add-service dialog, the only sign-in surface: do not start a login here. */
  onReconnect: (accountId: string) => void;
}) {
  const accounts = useProviderAccounts(provider);
  const limits = useUiStore((s) => s.subscriptionLimits);
  const setProviderAccounts = useSettingsStore((s) => s.setProviderAccounts);
  const accountAuthErrors = useSettingsStore((s) => s.providerAccountAuthErrors);
  const setProviderAccountAuth = useSettingsStore((s) => s.setProviderAccountAuth);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [draftLabels, setDraftLabels] = useState<Record<string, string>>({});

  const [rowNotices, setRowNotices] = useState<Record<string, ProviderAccountNotice>>({});

  const loginId = loginForProvider(provider);
  const cardNotice = useSettingsStore((s) => (loginId ? s.providerAccountNotices[loginId] : undefined));
  const setCardNotice = useSettingsStore((s) => s.setProviderAccountNotice);

  const serviceName = serviceNameForProvider(provider);
  const installed = agent?.installed ?? true;

  const failRow = (accountId: string, err: unknown, fallback: string): void => {
    setRowNotices((current) => ({
      ...current,
      [accountId]: { kind: "error", message: messageOf(err, fallback) },
    }));
  };

  const clearRow = (accountId: string): void => {
    setRowNotices((current) => {
      if (!(accountId in current)) return current;
      const { [accountId]: _cleared, ...rest } = current;
      return rest;
    });
  };

  const cancelRename = (accountId: string): void => {
    setDraftLabels((current) => Object.fromEntries(
      Object.entries(current).filter(([id]) => id !== accountId),
    ));
  };

  const saveLabel = async (account: CredentialRoute) => {
    const label = (draftLabels[account.id] ?? account.label).trim();

    if (!label || label === account.label) {
      cancelRename(account.id);
      return;
    }
    setSavingId(account.id);
    clearRow(account.id);
    try {
      const result = await request<{ accounts: CredentialRoute[] }>(`/api/provider-accounts/${provider}/${account.id}`, {
        method: "PATCH",
        body: JSON.stringify({ label }),
      });
      setProviderAccounts(result.accounts);
      cancelRename(account.id);
    } catch (err) {
      failRow(account.id, err, "Failed to rename account");
    } finally {
      setSavingId(null);
    }
  };

  // The server requires every account exactly once, so one added or removed meanwhile fails the reorder.
  const reorderAccounts = async (nextIds: string[]) => {
    const moved = nextIds.find((id, index) => accounts[index]?.id !== id);
    setSavingId(moved ?? null);
    if (moved) clearRow(moved);
    try {
      const result = await request<{ accounts: CredentialRoute[] }>(`/api/provider-accounts/${provider}/order`, {
        method: "PUT",
        body: JSON.stringify({ accountIds: nextIds }),
      });
      setProviderAccounts(result.accounts);
    } catch (err) {
      if (moved) failRow(moved, err, "Failed to reorder accounts");
    } finally {
      setSavingId(null);
    }
  };

  const disconnect = async (account: CredentialRoute) => {
    setSavingId(account.id);
    clearRow(account.id);
    if (loginId) setCardNotice(loginId, null);
    try {
      const result = await request<{ accounts: CredentialRoute[] }>(
        `/api/provider-accounts/${provider}/${account.id}`,
        { method: "DELETE" },
      );
      setProviderAccounts(result.accounts);
    } catch (err) {
      failRow(account.id, err, "Failed to disconnect account");
    } finally {
      setSavingId(null);
    }
  };

  const cancelLogin = async (account: CredentialRoute) => {
    setSavingId(account.id);
    clearRow(account.id);
    try {
      await request(`/api/provider-accounts/${provider}/${account.id}/login/cancel`, { method: "POST" });
      if (loginId) setProviderAccountAuth(loginId, account.id, null);
    } catch (err) {
      failRow(account.id, err, "Failed to cancel sign-in");
    } finally {
      setSavingId(null);
    }
  };

  const blockedBy = (accountId: string): string | undefined =>
    signInBlockedReason(accounts, accountId);

  const dragFor = useRowDrag(
    accounts.map((a) => a.id),
    (next) => void reorderAccounts(next),
    savingId !== null,
  );

  return (
    <div className="space-y-2" data-testid={`provider-account-rows-${provider}`}>
      {!installed && (
        <NoticeLine
          notice={{ kind: "error", message: `${harnessNames[provider]} CLI is not installed, so this subscription cannot be connected.` }}
          testId={`provider-not-installed-${provider}`}
        />
      )}

      {cardNotice && (
        <NoticeLine
          notice={cardNotice}
          onDismiss={() => loginId && setCardNotice(loginId, null)}
          testId={`provider-accounts-notice-${provider}`}
        />
      )}

      {accounts.length > 0 && (
        <div className="space-y-1">
          {accounts.map((account) => {
            const busy = savingId === account.id;
            const authError = loginId
              ? accountAuthErrors[providerAccountAuthKey(loginId, account.id)] ?? null
              : null;
            const renaming = account.id in draftLabels;
            const blocked = blockedBy(account.id);
            return (
              <CredentialRowShell
                key={account.id}
                testId={`provider-account-row-${account.id}`}
                label={account.label}
                {...(credentialStatusWord(account) ? { status: credentialStatusWord(account) } : {})}
                drag={dragFor(account.id)}
                menuLabel={`Manage ${account.label}`}
                menuSettingKey="services.providerAccounts"
                quota={

                  billingMode === "sub"
                  && account.status === "ready"
                  && modeReportsQuota(account.serviceId, billingMode) ? (
                    <SubscriptionLimitPill
                      serviceId={account.serviceId}
                      routeId={account.id}
                      {...(snapshotFor(limits, account) ? { snapshot: snapshotFor(limits, account) } : {})}
                      showRefresh={subQuotaRefreshable(account.serviceId)}
                    />
                  ) : undefined
                }
                menu={
                  <>
                    <DropdownMenuItem
                      onSelect={() => setDraftLabels((current) => ({ ...current, [account.id]: account.label }))}
                      data-testid={`provider-account-rename-${account.id}`}
                    >
                      Rename
                    </DropdownMenuItem>
                    {account.status === "authenticating" ? (
                      <DropdownMenuItem
                        onSelect={() => void cancelLogin(account)}
                        disabled={busy}
                        data-testid={`provider-account-cancel-login-${account.id}`}
                      >
                        Cancel sign-in
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem
                        onSelect={() => onReconnect(account.id)}
                        disabled={busy || !!blocked}
                        {...(blocked ? { title: blocked } : {})}
                        data-testid={`provider-account-connect-${account.id}`}
                      >
                        {account.status === "ready" ? "Reconnect" : "Connect"}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem
                      onSelect={() => void disconnect(account)}
                      disabled={busy}
                      className="text-(--color-error) hover:text-(--color-error) focus:text-(--color-error)"
                      data-testid={`provider-account-disconnect-${account.id}`}
                    >
                      {busy ? "Working…" : "Disconnect"}
                    </DropdownMenuItem>
                  </>
                }
                error={
                  <>
                    {authError && (
                      <p className="px-1 pb-1 text-[11px] text-(--color-error)" data-testid={`provider-account-error-${account.id}`}>
                        {authError}
                      </p>
                    )}
                    {rowNotices[account.id] && (
                      <div className="pb-1 pt-1">
                        <NoticeLine
                          notice={rowNotices[account.id]}
                          testId={`provider-account-notice-${account.id}`}
                        />
                      </div>
                    )}
                  </>
                }
              >
                {renaming && (
                  <input
                    autoFocus
                    value={draftLabels[account.id] ?? account.label}
                    onChange={(e) => setDraftLabels((current) => ({ ...current, [account.id]: e.target.value }))}
                    data-escape-cancels
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void saveLabel(account);
                      if (e.key === "Escape") cancelRename(account.id);
                    }}
                    onBlur={() => void saveLabel(account)}
                    className="mt-1 w-full rounded border border-(--color-border-secondary) bg-(--color-bg-primary) px-1.5 py-0.5 text-xs text-(--color-text-primary) focus:border-(--color-border-focus) focus:outline-none"
                    aria-label={`${serviceName} account label`}
                    data-testid={`provider-account-rename-input-${account.id}`}
                  />
                )}
              </CredentialRowShell>
            );
          })}
        </div>
      )}

      {accounts.length > 0 && !accounts.some((a) => a.status === "ready") && (
        <ClearStoredCredentials provider={provider} serviceName={serviceName} />
      )}
    </div>
  );
}

/**
 * Provider-wide, unlike a row's Disconnect: it also clears credentials from
 * before accounts existed that were never migrated and so have no row. Only Anthropic's route also clears
 * the API key, hence the two button labels.
 */
function ClearStoredCredentials({
  provider,
  serviceName,
}: {
  provider: AgentId;
  serviceName: string;
}) {
  const [clearing, setClearing] = useState(false);
  const setCardNotice = useSettingsStore((s) => s.setProviderAccountNotice);

  const loginId = loginForProvider(provider);
  const clearsKeyToo = provider === "claude";
  const clear = async (): Promise<void> => {
    setClearing(true);
    if (loginId) setCardNotice(loginId, null);
    try {

      const result = await request<{ agents?: AgentOption[]; accounts?: CredentialRoute[] }>(
        clearsKeyToo ? "/api/auth/api-key" : `/api/provider-accounts/${provider}`,
        { method: "DELETE" },
      );
      if (result.agents) useUiStore.getState().setAgentList(result.agents);
      if (result.accounts) useSettingsStore.getState().setProviderAccounts(result.accounts);
    } catch (err) {
      if (loginId) {
        setCardNotice(loginId, {
          kind: "error",
          message: messageOf(err, `Failed to clear stored ${serviceName} credentials`),
        });
      }
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="px-1" data-testid={`provider-stale-credentials-${provider}`}>
      <p className="text-xs text-(--color-text-tertiary)">
        None of these {serviceName} credentials could be verified.
      </p>
      <button
        onClick={() => void clear()}
        disabled={clearing}
        className="mt-0.5 text-xs text-(--color-text-link) transition-colors hover:text-(--color-accent) disabled:cursor-not-allowed disabled:opacity-50"
        data-testid={`provider-clear-credentials-${provider}`}
      >
        {clearing ? "Clearing..." : `Clear every stored ${serviceName} ${clearsKeyToo ? "credential" : "account"}`}
      </button>
    </div>
  );
}
