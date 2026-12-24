import { ArrowClockwiseIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { Spinner } from "./Spinner.js";
// eslint-disable-next-line no-restricted-imports -- useEffect: one-shot /api/oauth/usage fetch when the mobile status dropdown mounts it (external system sync)
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { ICON_SIZE } from "../design-tokens.js";
import { useApi } from "../hooks/useApi.js";
import { Badge } from "./ui/badge.js";
import type {
  CredentialRoute,
  LimitsRefreshOutcome,
  LimitsRefreshResult,
  SubscriptionLimits,
  SubscriptionLimitsMap,
  SubscriptionLimitsWindow,
} from "../../server/shared/types.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { useUiStore } from "../stores/ui-store.js";
import {
  credentialStatusWord,
  isUnconnectedAttempt,
  type CredentialStatusWord,
} from "../utils/credential-state.js";
import { serviceLabel } from "../utils/service-label.js";
import {
  allServices,
  modeReportsQuota,
  nativeServiceForHarness,
  subQuotaRefreshable,
} from "../../server/shared/catalogue/index.js";

/**
 * Stable ordering of pills in the header.
 *
 * docs/252 req 10 — one group per `(service, billing mode)` rather than per
 * agent, since quota belongs to a service's subscription and not to the CLI.
 * Only subscription modes appear at all: a key has no allowance and nothing
 * that resets, and req 10 keeps that slot empty rather than showing a
 * placeholder. First-party services keep their historical position so muscle
 * memory works — Claude first, Codex second — with the rest in catalogue order.
 */
function pillOrder(): string[] {
  const first = ["claude", "codex"]
    .map((harness) => nativeServiceForHarness(harness as never))
    .filter((id): id is string => id !== undefined);
  const rest = allServices()
    .map((service) => service.id)
    .filter((id) => !first.includes(id));
  return [...first, ...rest]
    .filter((id) => allServices().some((s) => s.id === id && s.modes.some((m) => m.kind === "sub")))
    .map((id) => `${id}:sub`);
}

const STALE_AFTER_MS = 15 * 60_000;

const SESSION_WINDOW_MS = 5 * 60 * 60_000;      
const WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60_000;      

/**
 * Minimum gap between two **automatic** refreshes (`autoRefresh`, i.e. opening
 * the mobile status dropdown). Manual button presses are never throttled here.
 *
 * `/api/oauth/usage` allows only a handful of calls per ~30 min before a 429
 * lockout (docs/161), so the on-open fetch is rate-limited client-side: at
 * worst 6 automatic calls per 30 minutes, which stays inside the budget. A
 * reading up to 5 minutes old is also well inside `STALE_AFTER_MS`, so a
 * throttled open still shows a number the user reads as current.
 */
export const AUTO_REFRESH_MIN_INTERVAL_MS = 5 * 60_000;

/**
 * Last refresh attempt per **route**, module-scoped so it survives the
 * mount/unmount cycle of the popover that hosts the pill (Radix unmounts
 * `PopoverContent` on close, so component state can't carry the throttle).
 *
 * Keyed by route, not by provider: the upstream budget is per subscription, and
 * a provider-keyed throttle meant the second account's pill was silently
 * skipped on every dropdown open — it never got its own baseline reading.
 */
const lastRefreshAttemptAt = new Map<string, number>();

export function resetAutoRefreshThrottle(): void {
  lastRefreshAttemptAt.clear();
}

interface SubscriptionLimitsBadgeProps {
  limits: SubscriptionLimitsMap;

  autoRefresh?: boolean;
  /** Each name in full above its pill: for a column, which has room below and little beside. */
  stacked?: boolean;
}

export function SubscriptionLimitsBadge({ limits, autoRefresh, stacked }: SubscriptionLimitsBadgeProps) {
  const accounts = useSettingsStore((s) => s.providerAccounts);
  const routes = useSettingsStore((s) => s.credentialRoutes);
  const pills = buildPills(limits, accounts, routes);
  if (pills.length === 0) return null;

  const rendered = pills.map(({ key, serviceId, routeId, label, snapshot, attention }) => (
    <SubscriptionLimitPill
      key={key}
      serviceId={serviceId}
      routeId={routeId}
      label={label}
      snapshot={snapshot}
      {...(attention ? { attention } : {})}

      showRefresh={subQuotaRefreshable(serviceId)}
      autoRefresh={autoRefresh}
      stacked={stacked}
    />
  ));
  if (stacked) return <>{rendered}</>;
  // One row for every name and every set of meters, so the names share a shortage among themselves.
  return <div className="flex min-w-0">{rendered}</div>;
}

interface SubscriptionPill {
  key: string;
  serviceId: string;
  routeId: string;
  label: string;
  snapshot?: SubscriptionLimits;
  attention?: CredentialStatusWord;
}

/**
 * How many pills the header would render right now.
 *
 * Exported because the header has to size its own layout around the answer
 * (docs/150): each connected account adds a full pill, and past two or three of
 * them the row stops fitting beside the logo. `AppLayout` reads the count to
 * decide whether the status group renders inline or collapses into the status
 * dropdown.
 */
export function useSubscriptionPillCount(limits: SubscriptionLimitsMap): number {
  const accounts = useSettingsStore((s) => s.providerAccounts);
  const routes = useSettingsStore((s) => s.credentialRoutes);
  return buildPills(limits, accounts, routes).length;
}

function buildPills(
  limits: SubscriptionLimitsMap,
  accounts: CredentialRoute[],
  /**
   * Every credential the user holds — the superset that also carries the
   * **supplied secrets** (an env-delivered token, a pasted plan key), which are
   * not provider-account rows and so are absent from `accounts`. Read only for
   * their state: what a supplied secret's pill says, and whether it gets one at
   * all when it has never reported a quota.
   */
  routes: CredentialRoute[],
): SubscriptionPill[] {
  const pills: SubscriptionPill[] = [];
  for (const modeKey of pillOrder()) {
    const serviceId = modeKey.slice(0, modeKey.lastIndexOf(":"));
    const byRoute = limits[modeKey];
    /*
      docs/274 req 16 — a subscription ShipIt has no reader for gets no METERS.
      Without this the two windows render as `5h · —  7d · —` forever, with no
      refresh button beside them (`subQuotaRefreshable` is already false), which
      is a pill that looks broken rather than one that says nothing: the user
      who reported it read the blanks as "ShipIt lost my numbers". They are not
      pending — OpenCode Go's vendor publishes no per-key usage API, so nothing
      will ever fill them. The Settings credential row reached this conclusion first
      (`ServicesPanel`, `modeReportsQuota` rather than `billingMode === "sub"`):
      an empty pill says "no usage" where the truth is "not measured".

      Gated per mode rather than in `pillOrder`, because the pill still has a
      second job that has nothing to do with quota — see the `attention` skip
      below.
    */
    const reportsQuota = modeReportsQuota(serviceId, "sub");

    // A row that has never been anything but a sign-in attempt is not a
    // credential yet ({@link isUnconnectedAttempt}), and the header must ask

    // needs reconnecting, about an account that was never connected.
    const modeAccounts = accounts.filter(
      (account) => account.serviceId === serviceId && !isUnconnectedAttempt(account),
    );

    // event yet, but its pill must remain available so the user can request a

    for (const account of modeAccounts) {
      // ...and the second job: a credential that cannot run a turn says so

      if (!reportsQuota && !credentialStatusWord(account)) continue;
      pills.push({
        key: `${modeKey}:${account.id}`,
        serviceId,
        routeId: account.id,
        label: account.label,
        snapshot: byRoute?.[account.id],
        // A credential that cannot authenticate a turn has no quota worth

        ...(credentialStatusWord(account) ? { attention: credentialStatusWord(account) } : {}),
      });
    }

    // the user never named; but it IS a credential with a state, and planning#358

    const modeSecrets = new Map(
      routes
        .filter((r) => r.serviceId === serviceId && r.billingMode === "sub" && r.via === "string")
        .map((r) => [r.id, r] as const),
    );

    const fromSnapshot = new Set<string>();
    for (const snapshot of Object.values(byRoute ?? {})) {
      if (modeAccounts.some((account) => account.id === snapshot.routeId)) continue;
      fromSnapshot.add(snapshot.routeId);
      const secret = modeSecrets.get(snapshot.routeId);
      const secretAttention = secret ? credentialStatusWord(secret) : undefined;

      if (!reportsQuota && !secretAttention) continue;
      pills.push({
        key: `${modeKey}:${snapshot.routeId}`,
        serviceId,
        routeId: snapshot.routeId,
        label: serviceLabel(serviceId),
        snapshot,
        ...(secretAttention ? { attention: secretAttention } : {}),
      });
    }

    // actually refused — never a second pill for a healthy one.
    for (const secret of modeSecrets.values()) {
      if (fromSnapshot.has(secret.id)) continue;
      const attention = credentialStatusWord(secret);
      if (!attention) continue;
      pills.push({
        key: `${modeKey}:${secret.id}`,
        serviceId,
        routeId: secret.id,
        label: serviceLabel(serviceId),
        attention,
      });
    }
  }
  return pills;
}

interface SubscriptionLimitPillProps {
  serviceId?: string;

  routeId?: string;
  /**
   * Whose quota this is — omitted where the surrounding row already says so.
   *
   * In the header a pill floats free and must name its account (docs/150 req
   * 10). On a Settings → Model providers credential row (docs/252 req 19) the row IS
   * the account's name, and repeating it inside the pill spends the width the
   * compaction was for. The pill is otherwise identical, deliberately: the
   * meters, the elapsed-time marker, the staleness dimming and the refresh
   * button are one implementation, not a second read-out that can disagree.
   *
   * A labelled pill is laid out by its container: two flex items for the row
   * `SubscriptionLimitsBadge` makes, or `stacked` for a column.
   */
  label?: string;
  snapshot?: SubscriptionLimits;
  showRefresh?: boolean;

  autoRefresh?: boolean;

  attention?: CredentialStatusWord;
  /** With a `label`: the name goes on a line above the pill, not into the row beside it. */
  stacked?: boolean;
}

/**
 * Which of the two meters this pill draws — **the windows the plan has**, never
 * a fixed pair (planning#454).
 *
 * The pill drew both slots for every subscription, on the assumption that every
 * plan has a 5-hour window and a weekly one. Several do not. SuperGrok has a
 * single weekly pool and no short window at all; the user reporting this also
 * had a ChatGPT plan and a GLM plan whose readings carry no 5-hour figure. All
 * three rendered a `5h · —` that nothing could ever fill, beside a real weekly
 * number — the same permanently-empty read-out as the pill this feature was
 * opened to fix, just one slot narrower.
 *
 * **No service is named here, and the answer is not inferred here either.** The
 * provider states it (`SubscriptionLimits.availableWindows`), because only the
 * provider can. Deriving it from a null window was tried first and is WRONG:
 * Claude's `rate_limit_event` carries one window per event, so the first
 * reading of a session has the other side null on a plan that has both, and
 * this function would have dropped a real 7d meter for the whole of that turn —
 * longer if the `/api/oauth/usage` seed had been 429'd. A null window means
 * "absent" from a reader whose payload describes the whole plan and "not yet"
 * from one whose readings arrive piecemeal, and nothing at this end can tell
 * those apart.
 *
 * Silence therefore means "draw everything": a provider that says nothing is
 * treated as making no claim, so Claude's pill is untouched and a reading that
 * carries only a lockout countdown still shows both slots pending — which the
 * refresh button beside them can still make false.
 */
export function windowsShown(
  snapshot: SubscriptionLimits | undefined,
): { session: boolean; weekly: boolean } {
  const declared = snapshot?.availableWindows;
  if (declared === undefined || declared.length === 0) return { session: true, weekly: true };
  return { session: declared.includes("session"), weekly: declared.includes("weekly") };
}

/** Starts without its countdown and grows into spare room, so no label shrinks while a countdown shows (docs/150 plan, amended 2026-10-05). */
const GROWS_INTO_SPARE_ROOM = "basis-[min-content] grow max-w-max";

/** In a row a labelled pill is two flex items drawn as one, because one box cannot be cut down to its meters and no further (docs/150 plan, amended 2026-10-05). */
const NAME_HALF = "rounded-r-none bg-(--color-bg-hover) pt-0 pb-0.5 min-w-0 basis-0 grow-[999999] max-w-max";
const METERS_HALF = `rounded-l-none pl-0 shrink-0 mr-3 last:mr-0 ${GROWS_INTO_SPARE_ROOM}`;

export function SubscriptionLimitPill({ serviceId, routeId, label, snapshot, showRefresh, autoRefresh, attention, stacked }: SubscriptionLimitPillProps) {
  const now = Date.now();
  const resolvedServiceId = snapshot?.serviceId ?? serviceId;
  const resolvedRouteId = routeId ?? snapshot?.routeId;
  const shows = windowsShown(snapshot);
  const placement =
    label === undefined ? "pl-2 min-w-0" : stacked ? "pl-2 min-w-0 max-w-full" : METERS_HALF;

  const meters = attention ? (
    <Badge numeric className={`gap-2 pr-2 pt-0 pb-0.5 bg-(--color-bg-hover) ${placement}`}>
      <CredentialAttention attention={attention} />
    </Badge>
  ) : (
    <Badge
      numeric
      className={`gap-2 ${showRefresh ? "pr-1" : "pr-2"} pt-0 pb-0.5 bg-(--color-bg-hover) ${placement}`}
    >
      {shows.session && (
        <Meter
          shortLabel="5h"
          longLabel="5h window"
          window={snapshot?.session ?? null}
          windowMs={SESSION_WINDOW_MS}
          fetchedAt={snapshot?.fetchedAt}
          now={now}
          countdownYields={label !== undefined}
        />
      )}
      {shows.weekly && (
        <Meter
          shortLabel="7d"
          longLabel="7d window"
          window={snapshot?.weekly ?? null}
          windowMs={WEEKLY_WINDOW_MS}
          fetchedAt={snapshot?.fetchedAt}
          now={now}
          countdownYields={label !== undefined}
        />
      )}
      {showRefresh && resolvedServiceId && (
        <LimitsRefreshButton
          serviceId={resolvedServiceId}
          routeId={resolvedRouteId}
          lockedUntil={snapshot?.lockedUntil}
          autoRefresh={autoRefresh}
        />
      )}
    </Badge>
  );
  if (label === undefined) return meters;

  const title = !attention && snapshot?.plan ? `${label} — ${snapshot.plan}` : label;
  if (stacked) {
    return (
      <span className="flex flex-col items-start gap-0.5 min-w-0 max-w-full">
        <span className="wrap-anywhere max-w-full px-2 text-xs font-medium text-(--color-text-secondary)" title={title}>
          {label}
        </span>
        {meters}
      </span>
    );
  }
  return (
    <>
      <Badge className={NAME_HALF}>
        <span className="truncate" title={title}>
          {label}
        </span>
      </Badge>
      {meters}
    </>
  );
}

/**
 * The attention word inside a header pill, and the way out of the state it
 * names: pressing it opens the Settings tab where the credential's remedy
 * lives — by default Model providers, with *Reconnect* for an account and
 * *Replace* for a supplied secret.
 *
 * It is a button rather than a label because the alternative is a dead end —
 * the whole failure this fixes is a user who could see that something was
 * wrong only after going looking for it. The word is the same one the Settings
 * row says ({@link credentialStatusWord}), so the two surfaces cannot disagree
 * about what is wrong or about what to do next.
 */
export function CredentialAttention({
  attention,
  settingsTab = "services",
  title = "Open Settings → Model providers to fix this credential",
}: {
  attention: CredentialStatusWord;
  settingsTab?: "services" | "integrations";
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={() => {
        useUiStore.getState().setSettingsTab(settingsTab);
        useUiStore.getState().setSettingsOpen(true);
      }}
      className={`inline-flex items-center gap-1 whitespace-nowrap hover:underline ${
        attention.tone === "error" ? "text-(--color-error)" : "text-(--color-warning)"
      }`}
      title={title}
      data-credential-attention={attention.text}
    >
      <WarningCircleIcon size={ICON_SIZE.XS} weight="fill" />
      {attention.text}
    </button>
  );
}

interface MeterProps {
  shortLabel: string;
  longLabel: string;
  window: SubscriptionLimitsWindow | null;

  windowMs: number;
  fetchedAt?: number;
  now: number;
  /** Beside an account label the countdown gives way first; alone it keeps its width. */
  countdownYields: boolean;
}

export function timeElapsedPct(
  resetAt: string,
  windowMs: number,
  now: number,
  startedAt?: string,
): number | null {
  const startMs = startedAt === undefined ? Date.parse(resetAt) - windowMs : Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return null;
  const pct = ((now - startMs) / windowMs) * 100;
  if (!Number.isFinite(pct)) return null;
  return Math.max(0, Math.min(100, pct));
}

type MeterDisplay =
  | { kind: "known"; pct: number; stale: boolean }
  | { kind: "reset" }
  | { kind: "unknown" };

/**
 * Classify how a window should render. The three "no live number" flavors are
 * deliberately distinct (docs/161): a window whose reset has elapsed reads as
 * **reset** (rolled over — the cached number is meaningless), a window the
 * provider never gave a number for reads as **unknown** (`—`), and a known
 * number older than `STALE_AFTER_MS` reads as **known but stale** (dimmed).
 */
export function meterDisplay(
  window: SubscriptionLimitsWindow,
  fetchedAt: number,
  now: number,
): MeterDisplay {
  const resetMs = Date.parse(window.resetAt);
  const elapsed = !Number.isNaN(resetMs) && resetMs <= now;
  if (elapsed) return { kind: "reset" };
  if (window.usedPct === null) return { kind: "unknown" };
  return { kind: "known", pct: window.usedPct, stale: now - fetchedAt > STALE_AFTER_MS };
}

const METER_WITH_YIELDING_COUNTDOWN = `inline-grid grid-cols-[max-content_minmax(0,auto)] ${GROWS_INTO_SPARE_ROOM}`;

/** Half of `3d 12h` reads as a different time, so with less than a whole pixel past `--countdown-min` the countdown goes whole. */
const COUNTDOWN_YIELDS =
  "inline-flex overflow-hidden max-w-[calc(round(down,100%_-_var(--countdown-min),1px)*9999)]";
/** The width of `… 3d 12h`. */
const countdownMin = (time: string) => ({ "--countdown-min": `${time.length + 3}ch` }) as CSSProperties;

function Meter({ shortLabel, longLabel, window, windowMs, fetchedAt, now, countdownYields }: MeterProps) {
  const title = window
    ? `${formatWindowLine(longLabel, window, now)}${fetchedAt === undefined ? "" : `\nUpdated ${formatAge(fetchedAt, now)}`}`
    : `${longLabel}: usage not reported yet${fetchedAt === undefined ? "" : `\nUpdated ${formatAge(fetchedAt, now)}`}`;

  if (!window) {
    return (
      <span
        className="inline-flex items-center whitespace-nowrap text-(--color-text-secondary)"
        data-meter-pct="unreported"
        title={title}
      >
        {shortLabel} · —
      </span>
    );
  }

  const display = meterDisplay(window, fetchedAt ?? 0, now);

  if (display.kind === "reset") {
    return (
      <span
        className="inline-flex items-center whitespace-nowrap text-(--color-text-secondary)"
        data-meter-pct="reset"
        title={title}
      >
        {shortLabel} · reset
      </span>
    );
  }

  if (display.kind === "unknown") {
    return (
      <span
        className="inline-flex items-center whitespace-nowrap text-(--color-text-secondary)"
        data-meter-pct="unknown"
        title={title}
      >
        {shortLabel} · —
      </span>
    );
  }

  const pct = display.pct;
  const fillWidth = `${Math.max(0, Math.min(100, pct))}%`;
  const color = tierColor(pct);
  const countdown = pct > 90 ? formatResetCountdown(window.resetAt, now) : null;
  const elapsedPct = timeElapsedPct(window.resetAt, windowMs, now, window.startedAt);

  const yields = countdownYields && countdown !== null;

  return (
    <span
      className={`${yields ? METER_WITH_YIELDING_COUNTDOWN : "inline-flex"} items-center whitespace-nowrap${
        display.stale ? " opacity-50" : ""
      }`}
      data-meter-pct={Math.round(pct)}
      style={{ color }}
      title={title}
    >
      <span className="relative inline-flex pb-0.5" data-meter-value>
        {shortLabel} {formatPct(pct)}
        <span
          aria-hidden
          data-meter-track
          className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-(--color-text-secondary)/25"
        >
          <span
            aria-hidden
            data-meter-fill
            className="absolute inset-y-0 left-0 rounded-full"
            style={{ width: fillWidth, backgroundColor: color }}
          />
          {elapsedPct !== null && (
            <span
              aria-hidden
              data-time-marker
              className="absolute -top-[1px] -bottom-[1px] w-0.5 -translate-x-1/2 rounded-full bg-(--color-text-primary)"
              style={{ left: `${elapsedPct}%` }}
            />
          )}
        </span>
      </span>
      {countdown && (
        <span
          className={`ml-1 text-(--color-text-secondary)${yields ? ` ${COUNTDOWN_YIELDS}` : ""}`}
          style={yields ? countdownMin(countdown) : undefined}
        >
          <span className={yields ? "truncate" : undefined}>resets in</span>{" "}
          <span className={yields ? "ml-1 shrink-0" : undefined}>{countdown}</span>
        </span>
      )}
    </span>
  );
}

/**
 * Explanations for the outcomes a refresh can end on without producing new
 * numbers. Shown in the button's tooltip — the whole point is that a press
 * which changes nothing on screen still says why.
 *
 * planning#339 — named after the service rather than hard-coded to "Anthropic",
 * now that GLM's plan has a reader too: a GLM pill reporting that *Anthropic*
 * rate-limited it names the wrong vendor and sends the user to the wrong place.
 * The two outcomes that are about the *credential* rather than the vendor say
 * "credential", because it can be either a sign-in or a pasted key.
 */
function outcomeMessage(outcome: LimitsRefreshOutcome, serviceName: string): string | null {
  switch (outcome) {
    case "updated":
    case "skipped":
      return null;
    case "locked":
    case "rate-limited":
      return `Usage refresh rate-limited by ${serviceName}`;
    case "no-credentials":
      return "This credential has no usable sign-in or key — fix it in Settings";
    case "expired-token":
      return "This credential's sign-in expired — reconnect it in Settings";
    case "failed":
      return `Couldn't reach ${serviceName}'s usage endpoint`;
    case "unavailable":
      return "Usage refresh isn't available for this credential";
  }
}

/**
 * Per-subscription refresh button. Fires one on-demand `/api/oauth/usage` fetch
 * for **this pill's route** via `POST /api/limits/refresh`; the server is
 * single-flight and 429-lockout-guarded, and the numbers return over the
 * `subscription_limits` SSE broadcast. While `lockedUntil` is in the future the
 * button is disabled with a countdown so it can't re-trip the upstream rate
 * limit (docs/161).
 *
 * Sending `routeId` is load-bearing, not tidiness. Without it the server fans
 * the fetch out over every connected account, so with two subscriptions each
 * press spent both accounts' share of a budget that allows only a handful of
 * calls per ~30 min — pressing the pill that showed no numbers was the fastest
 * way to lock out the pill that did.
 *
 * A failed attempt is reported, not swallowed. Every non-success path in the
 * provider is a silent early return, so the previous "swallow, the SSE is the
 * source of truth" left a button that spun and did nothing with no way to tell
 * a rate-limit from a signed-out account.
 *
 * With `autoRefresh` the same fetch also fires once on mount — the mobile
 * status dropdown opens straight into fresh numbers instead of requiring a tap
 * on the glyph. The button stays for an explicit re-fetch (and so a throttled
 * open still has an override), and shows its spinner for either trigger since
 * both go through this component's state.
 */
function LimitsRefreshButton({
  serviceId,
  routeId,
  lockedUntil,
  autoRefresh,
}: {
  serviceId: string;
  routeId?: string;
  lockedUntil?: number;
  autoRefresh?: boolean;
}) {
  const api = useApi();
  const serviceName = serviceLabel(serviceId);
  const [refreshing, setRefreshing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const now = Date.now();
  const locked = lockedUntil !== undefined && lockedUntil > now;
  const lockCountdown = locked
    ? formatResetCountdown(new Date(lockedUntil).toISOString(), now)
    : null;

  const throttleKey = `${serviceId}:sub:${routeId ?? "*"}`;

  const refresh = useCallback(async () => {
    lastRefreshAttemptAt.set(throttleKey, Date.now());
    setRefreshing(true);
    try {
      const res = await api.post<{ ok: boolean; results?: LimitsRefreshResult[] }>(
        "/api/limits/refresh",

        routeId ? { serviceId, billingMode: "sub", routeId } : { serviceId, billingMode: "sub" },
      );

      const mine = res.results?.find((r) => r.routeId === routeId) ?? res.results?.[0];
      setProblem(mine ? outcomeMessage(mine.outcome, serviceName) : null);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : "Usage refresh failed");
    } finally {
      setRefreshing(false);
    }
  }, [api, routeId, serviceId, serviceName, throttleKey]);

  const autoFired = useRef(false);
  // eslint-disable-next-line no-restricted-syntax -- mount IS the event here: Radix unmounts PopoverContent on close, so this component mounting is the dropdown opening, and the fetch is an external-system sync with no event-handler equivalent.
  useEffect(() => {
    if (!autoRefresh || autoFired.current) return;
    autoFired.current = true;
    if (locked) return;
    const last = lastRefreshAttemptAt.get(throttleKey) ?? 0;
    if (Date.now() - last < AUTO_REFRESH_MIN_INTERVAL_MS) return;
    void refresh();
  }, [autoRefresh, locked, refresh, throttleKey]);

  const title = locked
    ? `Usage refresh rate-limited — retry in ${lockCountdown}`
    : problem ?? `Refresh usage from ${serviceName}`;

  const failed = !locked && problem !== null;

  return (
    <button
      type="button"
      onClick={refresh}
      disabled={refreshing || locked}
      className={`inline-flex items-center justify-center rounded-full -ml-1 p-1 translate-y-px transition-colors hover:bg-(--color-bg-hover) hover:text-(--color-text-primary) disabled:cursor-not-allowed disabled:opacity-40 ${
        failed ? "text-(--color-context-high)" : "text-(--color-text-secondary)"
      }`}
      title={title}
      aria-label="Refresh subscription usage"
      data-refresh-problem={problem ?? undefined}
    >
      {refreshing ? (
        <Spinner size={ICON_SIZE.XS} />
      ) : failed ? (
        <WarningCircleIcon size={ICON_SIZE.XS} />
      ) : (
        <ArrowClockwiseIcon size={ICON_SIZE.XS} />
      )}
    </button>
  );
}

export function tierColor(pct: number): string {
  if (pct >= 90) return "var(--color-context-full)";
  if (pct >= 75) return "var(--color-context-high)";
  if (pct >= 60) return "var(--color-context-mid)";
  return "var(--color-text-secondary)";
}

export function formatPct(pct: number): string {
  return `${Math.round(pct)}%`;
}

export function formatResetCountdown(iso: string, nowMs = Date.now()): string {
  const resetMs = Date.parse(iso);
  if (Number.isNaN(resetMs)) return iso;
  const diffMs = resetMs - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "now";

  const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}m`;

  const totalHours = Math.ceil(totalMinutes / 60);
  if (totalHours < 24) return `${totalHours}h`;

  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (hours === 0) return `${days}d`;
  return `${days}d ${hours}h`;
}

export function formatAge(fetchedAt: number, nowMs = Date.now()): string {
  const diffMs = nowMs - fetchedAt;
  if (!Number.isFinite(diffMs) || diffMs < 60_000) return "just now";
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function formatWindowLine(label: string, window: SubscriptionLimitsWindow, now: number): string {
  const resetMs = Date.parse(window.resetAt);
  const elapsed = !Number.isNaN(resetMs) && resetMs <= now;
  if (elapsed) return `${label}: just reset — refresh to update`;
  if (window.usedPct === null) {
    return `${label}: usage not reported — click refresh to fetch (resets ${formatReset(window.resetAt)})`;
  }
  const src = window.source === "usage-api" ? " · from /usage" : "";
  return `${label}: ${formatPct(window.usedPct)} used (resets ${formatReset(window.resetAt)})${src}`;
}

function formatReset(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  return new Date(t).toLocaleString();
}
