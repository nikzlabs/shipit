import { useState } from "react";
import { Spinner } from "./Spinner.js";
import {
  WarningIcon,
  PlugsIcon,
  KeyIcon,
  GlobeIcon,
  CheckCircleIcon,
  ClockClockwiseIcon,
  ArrowsClockwiseIcon,
  XIcon,
  HourglassMediumIcon,
} from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import {
  usePluginReposStore,
  type PluginHostGrantScope,
  type PluginRepoRefreshOutcome,
} from "../stores/plugin-repos-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useApi, ApiError } from "../hooks/useApi.js";
import type { PluginRepoCardView } from "../../server/shared/plugin-repos.js";
import type { EgressHostGrantOutcome, EgressHostReach } from "../../server/shared/types.js";
import { egressBlockedReason, summarizeEgressGrant } from "./egress-grant-summary.js";
import { RichErrorText } from "./PrLifecycleCard/RichErrorText.js";

export function PluginReposPanel() {
  const snapshot = usePluginReposStore((s) => s.snapshot);

  if (!snapshot) {
    return <div className="p-4 text-sm text-(--color-text-tertiary)">Loading plugin declarations…</div>;
  }

  return (
    <div className="h-full overflow-y-auto p-3 space-y-3">
      {snapshot.warnings.length > 0 && (
        <div className="rounded-lg border border-(--color-border-primary) bg-(--color-warning-subtle) p-3 text-sm">
          <div className="flex items-center gap-2 font-medium text-(--color-warning)">
            <WarningIcon size={ICON_SIZE.SM} />
            Declaration problems in shipit.yaml
          </div>
          <ul className="mt-2 space-y-1 text-(--color-text-secondary)">
            {snapshot.warnings.map((w, i) => (
              <li key={i} className="break-words">
                {w}
              </li>
            ))}
          </ul>
        </div>
      )}

      {snapshot.repos.map((repo) => (
        <PluginRepoCard key={repo.name} repo={repo} consumerRepoUrl={snapshot.consumerRepoUrl} />
      ))}

      {snapshot.repos.length === 0 && snapshot.warnings.length === 0 && (
        <div className="flex flex-col items-center gap-2 p-8 text-center text-sm text-(--color-text-tertiary)">
          <PlugsIcon size={ICON_SIZE.LG} />
          <p>
            This project declares no plugin repositories yet. Add a{" "}
            <code className="font-mono text-xs">plugins:</code> block to shipit.yaml to pull in
            plugins from other repositories.
          </p>
        </div>
      )}
    </div>
  );
}

const STATUS_LABEL: Record<PluginRepoCardView["status"], string | null> = {

  self: null,
  active: null,
  activating: "activating…",
  // req 15 — a failed refresh over a live prior version is not "never fetched".
  degraded: "stale",
  unavailable: "unavailable",
};

function PluginRepoCard({
  repo,
  consumerRepoUrl,
}: {
  repo: PluginRepoCardView;
  /** The CONSUMING project's remote — the store "Add key…" must open. */
  consumerRepoUrl: string | null;
}) {
  const isSelf = repo.status === "self";
  const statusLabel = STATUS_LABEL[repo.status];

  const keys = repo.uses.flatMap((u) => (u.credentials ?? []).map((c) => ({ alias: u.alias, ...c })));
  const hosts = repo.uses.flatMap((u) => (u.hosts ?? []).map((h) => ({ alias: u.alias, ...h })));
  // Every declared credential this repo's plugins LACK and cannot work without.
  const missingKeys = keys.filter((c) => !c.satisfied && !c.optional);

  const optionalKeys = keys.filter((c) => !c.satisfied && c.optional);

  const setKeys = keys.filter((c) => c.satisfied);

  const allowedHosts = hosts.filter((h) => h.reach === "allowed");

  const grantableHosts = hosts.filter((h) => h.reach === "grantable" && !h.optional);

  const ungrantableHosts = hosts.filter(
    (h) => !h.optional && (h.reach === "blocked-by-session" || h.reach === "blocked-by-deployment"),
  );

  const optionalHosts = hosts.filter((h) => h.optional && h.reach !== "allowed");
  const blockedReason = ungrantableHosts[0] ? egressBlockedReason(ungrantableHosts[0].reach) : null;

  // Optional gaps are not counted: an alarm the user has chosen not to clear gets ignored.
  const needCount = missingKeys.length + grantableHosts.length + ungrantableHosts.length;

  // Held on the card, not on the host row: a successful grant removes the gap, and the row
  // unmounts with it.
  const [grant, setGrant] = useState<EgressHostGrantOutcome | null>(null);
  const [failedHost, setFailedHost] = useState<string | null>(null);

  const refreshRepo = usePluginReposStore((s) => s.refreshRepo);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshed, setRefreshed] = useState<PluginRepoRefreshOutcome | null>(null);

  const canRefresh = !isSelf && !repo.pinned;
  const runRefresh = async () => {
    setRefreshing(true);
    setRefreshed(null);
    try {
      setRefreshed(await refreshRepo(repo.name));
    } finally {
      setRefreshing(false);
    }
  };
  return (
    <div className="rounded-lg border border-(--color-border-primary) bg-(--color-bg-secondary) overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-(--color-border-primary) px-3 py-2 text-sm">
        <span className="font-semibold">{repo.name}</span>
        {/* req 19 — the repo identity stays visible in every card state. */}
        <Chip mono>{isSelf ? "self · live working tree" : repo.source}</Chip>
        {!isSelf && (

          <Chip mono>
            {repo.ref
              ? `${repo.ref} @ ${repo.commit ? repo.commit.slice(0, 9) : "—"}`
              : repo.commit?.slice(0, 9) ?? "—"}
          </Chip>
        )}
        {statusLabel ? (
          <Chip tone={repo.status === "unavailable" ? "error" : "warn"}>{statusLabel}</Chip>
        ) : (

          repo.issues.length > 0 && (
            <Chip tone="warn">{`${repo.issues.length} problem${repo.issues.length > 1 ? "s" : ""}`}</Chip>
          )
        )}
        {/* docs/262-plugins reqs 23, 24: a missing required credential or host is a need, not a
            failure. */}
        {needCount > 0 && (
          <Chip tone="warn">{`${needCount} need${needCount > 1 ? "s" : ""}`}</Chip>
        )}
        {/* Disabled while a round runs: that round is this refresh, and a second one would
            queue behind it. */}
        {canRefresh && (
          <CardAction
            className="ml-auto"
            disabled={refreshing || repo.status === "activating"}
            title={
              repo.status === "activating"
                ? "This repository is already updating"
                : `Fetch ${repo.name} at its declared ref and activate it now`
            }
            onClick={() => void runRefresh()}
          >
            {refreshing || repo.status === "activating" ? (
              <Spinner size={ICON_SIZE.XS} className="mr-1 inline" />
            ) : (
              <ArrowsClockwiseIcon size={ICON_SIZE.XS} className="mr-1 inline" />
            )}
            Refresh
          </CardAction>
        )}
      </div>

      {repo.uses.length > 0 ? (
        <div className="px-3 py-2 text-sm text-(--color-text-secondary)">
          uses{" "}
          {repo.uses.map((u, i) => (
            <span key={u.alias}>
              {i > 0 && " · "}
              <span className="font-medium text-(--color-text-primary)">{u.plugin}</span>
              {u.alias !== u.plugin && (
                <>
                  {" as "}
                  <code className="font-mono text-xs">{u.alias}</code>
                </>
              )}
            </span>
          ))}
        </div>
      ) : (
        <div className="px-3 py-2 text-sm text-(--color-text-tertiary)">
          files only — no plugins activated
        </div>
      )}

      {setKeys.length > 0 && (
        <div
          className="px-3 pb-2 text-xs text-(--color-text-tertiary)"
          data-testid="plugin-credentials-set"
        >
          keys set:{" "}
          {setKeys.map((k, i) => (
            <span key={`${k.alias}:${k.name}`}>
              {i > 0 && " · "}
              <code className="font-mono">{k.name}</code> for {k.alias}
            </span>
          ))}
        </div>
      )}

      {allowedHosts.length > 0 && (
        <div
          className="px-3 pb-2 text-xs text-(--color-text-tertiary)"
          data-testid="plugin-hosts-allowed"
        >
          hosts allowed:{" "}
          {allowedHosts.map((h, i) => (
            <span key={`${h.alias}:${h.host}`}>
              {i > 0 && " · "}
              <code className="font-mono">{h.host}</code> for {h.alias}
            </span>
          ))}
        </div>
      )}

      {/* docs/262-plugins req 23: "Add key…" opens the consuming project's secret store, never the
          plugin repository's. */}
      {missingKeys.map((need) => (
        <div
          key={`${need.alias}:${need.name}`}
          className="flex flex-wrap items-center gap-2 border-t border-(--color-border-primary) px-3 py-2 text-sm"
          data-testid={`plugin-credential-need-${need.alias}-${need.name}`}
        >
          <KeyIcon size={ICON_SIZE.SM} className="flex-none text-(--color-warning)" />
          <span className="min-w-0 break-words">
            <code className="font-mono text-xs">{need.name}</code> is not set for this project —{" "}
            <span className="font-medium">{need.alias}</span> needs it
          </span>
          <AddKeyAction consumerRepoUrl={consumerRepoUrl} />
        </div>
      ))}

      {grantableHosts.map((need) => (
        <HostNeedRow
          key={`${need.alias}:${need.host}`}
          alias={need.alias}
          host={need.host}
          reach={need.reach}
          optional={false}
          onGranted={(outcome) => {
            setFailedHost(null);
            setGrant(outcome);
          }}
          onFailed={(host) => {
            setGrant(null);
            setFailedHost(host);
          }}
        />
      ))}

      {/* planning#383: no button, because no grant can reach these hosts. */}
      {blockedReason && (
        <div
          className="flex flex-wrap items-start gap-2 border-t border-(--color-border-primary) px-3 py-2 text-sm"
          data-testid="plugin-hosts-ungrantable"
        >
          <GlobeIcon size={ICON_SIZE.SM} className="mt-0.5 flex-none text-(--color-warning)" />
          <div className="min-w-0 flex-1 space-y-0.5 break-words">
            <p className="text-(--color-text-primary)">
              <RichErrorText
                text={`${ungrantableHosts.map((h) => `\`${h.host}\``).join(", ")} — ${blockedReason.headline}`}
                links={false}
              />
            </p>
            <p className="text-xs text-(--color-text-secondary)">{blockedReason.detail}</p>
          </div>
        </div>
      )}

      {/* docs/262-plugins reqs 23, 24: the optional half of both lists: an offer, not a gap. */}
      {optionalKeys.map((need) => (
        <div
          key={`${need.alias}:${need.name}`}
          className="flex flex-wrap items-center gap-2 border-t border-(--color-border-primary) px-3 py-2 text-sm text-(--color-text-secondary)"
          data-testid={`plugin-credential-optional-${need.alias}-${need.name}`}
        >
          <KeyIcon size={ICON_SIZE.SM} className="flex-none text-(--color-text-tertiary)" />
          <span className="min-w-0 break-words">
            <span className="font-medium">{need.alias}</span> can use{" "}
            <code className="font-mono text-xs">{need.name}</code> — optional, and not set for this
            project
          </span>
          <AddKeyAction consumerRepoUrl={consumerRepoUrl} />
        </div>
      ))}

      {optionalHosts.map((need) => (
        <HostNeedRow
          key={`${need.alias}:${need.host}`}
          alias={need.alias}
          host={need.host}
          reach={need.reach}
          optional
          onGranted={(outcome) => {
            setFailedHost(null);
            setGrant(outcome);
          }}
          onFailed={(host) => {
            setGrant(null);
            setFailedHost(host);
          }}
        />
      ))}

      {refreshed && (
        <RefreshOutcomeRow outcome={refreshed} onDismiss={() => setRefreshed(null)} />
      )}

      {grant && <HostGrantOutcomeRow grant={grant} onDismiss={() => setGrant(null)} />}

      {failedHost && (
        <div
          className="flex flex-wrap items-start gap-2 border-t border-(--color-border-primary) px-3 py-2 text-sm"
          data-testid="plugin-host-grant-failed"
        >
          <WarningIcon size={ICON_SIZE.SM} className="mt-0.5 flex-none text-(--color-error)" />
          <p className="min-w-0 flex-1 break-words text-(--color-text-secondary)">
            {/* Deliberately covers both failures with one true sentence: the
                route answers 503 for "saved, but the live refresh failed
                closed", and the browser cannot tell that from a write that
                never landed. */}
            <RichErrorText
              text={`Allowing \`${failedHost}\` failed. It may have been saved without the live refresh — check Settings → Network, then try again.`}
              links={false}
            />
          </p>
          <button
            type="button"
            onClick={() => setFailedHost(null)}
            aria-label="Dismiss"
            className="ml-auto flex-none text-(--color-text-tertiary) hover:text-(--color-text-primary) transition-[color] duration-(--duration-fast)"
          >
            <XIcon size={ICON_SIZE.SM} />
          </button>
        </div>
      )}

      {repo.issues.map((issue, i) => (
        <div
          key={i}
          className="flex items-start gap-2 border-t border-(--color-border-primary) px-3 py-2 text-sm"
        >
          <WarningIcon size={ICON_SIZE.SM} className="mt-0.5 flex-none text-(--color-warning)" />
          {/* `links={false}`: an issue can carry git output or a plugin's install stderr,
              which must not become links here. */}
          <span className="min-w-0 break-words"><RichErrorText text={issue} links={false} /></span>
        </div>
      ))}

      {/* planning#511: a cost, not a problem, so it is never counted in `issues`. */}
      {repo.depStoreNotice && (
        <div className="flex items-start gap-2 border-t border-(--color-border-primary) px-3 py-2 text-xs text-(--color-text-tertiary)">
          <HourglassMediumIcon size={ICON_SIZE.SM} className="mt-0.5 flex-none" />
          <span className="min-w-0 break-words">
            <RichErrorText text={repo.depStoreNotice} links={false} />
          </span>
        </div>
      )}

      {!isSelf && repo.status === "active" && (
        <div className="border-t border-(--color-border-primary) px-3 py-2 text-xs text-(--color-text-tertiary)">
          {/* State only the checkout as fact: the update message does not wait for container
              preparation or service reconciliation. */}
          Checked out at this exact commit. Its files, companion CLIs, skills and services follow
          it — anything that could not be updated is reported above.
        </div>
      )}
      {!isSelf && repo.status === "degraded" && (
        <div className="border-t border-(--color-border-primary) px-3 py-2 text-xs text-(--color-text-tertiary)">
          The prior version stays active — files and commands are unchanged.
        </div>
      )}
      {!isSelf && repo.status === "unavailable" && (
        <div className="border-t border-(--color-border-primary) px-3 py-2 text-xs text-(--color-text-tertiary)">
          The session continues without this repository.
        </div>
      )}
      {isSelf && (
        <div className="border-t border-(--color-border-primary) px-3 py-2 text-xs text-(--color-text-tertiary)">
          This repository's own exports, live from the working tree — services, commands, skills
          and settings, with edits applying without a refresh (req 27).
        </div>
      )}
      {repo.pinned && (

        <div className="border-t border-(--color-border-primary) px-3 py-2 text-xs text-(--color-text-tertiary)">
          {/* Names the ONE edit that moves it, not "shipit.yaml changes":
              editing a service, a setting or another plugin in the same file
              leaves this repository exactly where it is (review finding). */}
          Pinned to an exact revision — it moves only when this repository's{" "}
          <code className="font-mono">pin:</code> in{" "}
          <code className="font-mono">shipit.yaml</code> changes, so there is nothing to refresh.
        </div>
      )}
    </div>
  );
}

/**
 * plan §3's store trap, in one place because both credential rows need it:
 * "Add key…" opens the CONSUMING project's secret store, never the plugin
 * repository's — `setProjectSettingsRepoUrl` selects the store `/api/secrets`
 * writes to, so the plugin's URL would save the key where nothing reads it.
 * Absent when the session has no repository to save into.
 */
function AddKeyAction({ consumerRepoUrl }: { consumerRepoUrl: string | null }) {
  if (!consumerRepoUrl) return null;
  return (
    <CardAction
      className="ml-auto"
      onClick={() => useUiStore.getState().setProjectSettingsRepoUrl(consumerRepoUrl, "secrets")}
    >
      Add key…
    </CardAction>
  );
}

/**
 * What the Refresh press did (docs/262-plugins req 12). Shown because a refresh can leave
 * the card identical, so the button would look broken. `links={false}`: the detail can carry git
 * output and install stderr.
 */
function RefreshOutcomeRow({
  outcome,
  onDismiss,
}: {
  outcome: PluginRepoRefreshOutcome;
  onDismiss: () => void;
}) {
  const short = outcome.commit ? outcome.commit.slice(0, 9) : null;
  const headline = outcome.kind === "failed"
    ? `Refresh failed${short ? ` — still on \`${short}\`` : ""}.`
    : outcome.kind === "activated"
      ? `Updated to \`${short ?? "a new commit"}\`.`
      : outcome.kind === "reinstalled"

        ? `Re-installed \`${short ?? "the live commit"}\`.`
        : `Already at \`${short ?? "the declared version"}\` — nothing to update.`;
  return (
    <div
      className="flex flex-wrap items-start gap-2 border-t border-(--color-border-primary) px-3 py-2 text-sm"
      data-testid="plugin-refresh-outcome"
    >
      <span className="mt-0.5 flex-none">
        {outcome.kind === "failed" ? (
          <WarningIcon size={ICON_SIZE.SM} className="text-(--color-error)" />
        ) : outcome.kind === "unchanged" ? (
          <CheckCircleIcon size={ICON_SIZE.SM} className="text-(--color-text-tertiary)" />
        ) : (
          <CheckCircleIcon size={ICON_SIZE.SM} className="text-(--color-success)" />
        )}
      </span>
      <div className="min-w-0 flex-1 space-y-0.5 break-words">
        <p className="text-(--color-text-primary)">
          <RichErrorText text={headline} links={false} />
        </p>
        {outcome.detail && (
          <p className="text-xs text-(--color-text-secondary)">
            <RichErrorText text={outcome.detail} links={false} />
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss"
        className="ml-auto flex-none text-(--color-text-tertiary) hover:text-(--color-text-primary) transition-[color] duration-(--duration-fast)"
      >
        <XIcon size={ICON_SIZE.SM} />
      </button>
    </div>
  );
}

/**
 * A declared host the session may not reach (docs/262-plugins req 24). Says that the host is not in
 * the allowlist, not that a call was blocked: enforcement differs per surface. `optional` changes
 * only the wording and the tone.
 */
function HostNeedRow({
  alias,
  host,
  reach,
  optional,
  onGranted,
  onFailed,
}: {
  alias: string;
  host: string;
  reach: EgressHostReach;
  optional: boolean;
  onGranted: (outcome: EgressHostGrantOutcome) => void;
  onFailed: (host: string) => void;
}) {
  const allowHost = usePluginReposStore((s) => s.allowHost);
  const [busy, setBusy] = useState(false);

  const grant = async (scope: PluginHostGrantScope) => {
    setBusy(true);
    try {
      const outcome = await allowHost(host, scope);
      if (outcome) onGranted(outcome);
    } catch {

      onFailed(host);
    } finally {
      setBusy(false);
    }
  };

  const blocked = egressBlockedReason(reach);
  return (
    <div
      className={`flex flex-wrap items-center gap-2 border-t border-(--color-border-primary) px-3 py-2 text-sm${
        optional ? " text-(--color-text-secondary)" : ""
      }`}
      data-testid={`plugin-host-${optional ? "optional" : "need"}-${alias}-${host}`}
    >
      <GlobeIcon
        size={ICON_SIZE.SM}
        className={`flex-none ${optional ? "text-(--color-text-tertiary)" : "text-(--color-warning)"}`}
      />
      <div className="min-w-0 flex-1 space-y-0.5 break-words">
        {optional ? (

          <p>
            <span className="font-medium">{alias}</span> can use{" "}
            <code className="font-mono text-xs">{host}</code> — optional, and{" "}
            {blocked ? "not reachable from this session" : "not in this session's egress allowlist"}
          </p>
        ) : (
          <p>
            <code className="font-mono text-xs">{host}</code> is not in this session's egress
            allowlist — <span className="font-medium">{alias}</span> declares it
          </p>
        )}
        {/* planning#383 — where no grant can reach the host, say so instead of
            offering a button that writes an inert entry. */}
        {blocked && <p className="text-xs text-(--color-text-tertiary)">{blocked.headline}</p>}
      </div>
      {!blocked && (
        <span className="ml-auto flex flex-none items-center gap-2">
          {/* Only the server knows what took effect, so that is reported after the click
              (planning#376). */}
          <CardAction
            disabled={busy}
            title="Add it to this session's allowlist — this session only. What it took effect on is reported here afterwards."
            onClick={() => void grant("session")}
          >
            Allow for session
          </CardAction>
          <CardAction
            disabled={busy}
            title="Add it to the instance-wide allowlist, for this and future sessions. What it took effect on is reported here afterwards."
            onClick={() => void grant("global")}
          >
            Allow for ShipIt
          </CardAction>
        </span>
      )}
    </div>
  );
}

/**
 * Reports the server's `grant` (planning#376). No restart while a turn runs: it would kill
 * the agent.
 */
function HostGrantOutcomeRow({
  grant,
  onDismiss,
}: {
  grant: EgressHostGrantOutcome;
  onDismiss: () => void;
}) {
  const summary = summarizeEgressGrant(grant);
  const api = useApi();
  const agentRunning = useSessionStore((s) => s.isLoading);
  const [restarting, setRestarting] = useState(false);

  const restart = async (sessionId: string) => {
    if (restarting || agentRunning) return;
    setRestarting(true);
    try {
      await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/container/restart`);

      window.dispatchEvent(new CustomEvent("shipit:reconnect-ws"));
      useUiStore.getState().setToast({ message: "Restarting the container to apply the allowlist" });
      onDismiss();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      useUiStore.getState().setToast({ message: `Failed to restart container: ${message}`, variant: "error" });
      console.error("[plugin-hosts] restart-to-apply failed:", err);
    } finally {
      setRestarting(false);
    }
  };

  return (
    <div
      className="flex flex-wrap items-start gap-2 border-t border-(--color-border-primary) px-3 py-2 text-sm"
      data-testid="plugin-host-grant-outcome"
    >
      <span className="mt-0.5 flex-none">
        {summary.kind === "excluded" ? (
          <WarningIcon size={ICON_SIZE.SM} className="text-(--color-warning)" />
        ) : summary.kind === "live-everywhere" ? (
          <CheckCircleIcon size={ICON_SIZE.SM} className="text-(--color-success)" />
        ) : (
          <ClockClockwiseIcon size={ICON_SIZE.SM} className="text-(--color-text-tertiary)" />
        )}
      </span>
      <div className="min-w-0 flex-1 space-y-0.5 break-words">
        <p className="text-(--color-text-primary)">
          <RichErrorText text={summary.headline} links={false} />
        </p>
        <p className="text-xs text-(--color-text-secondary)">{summary.detail}</p>
      </div>
      <span className="ml-auto flex flex-none items-center gap-2">
        {summary.restartSessionId && (
          <CardAction
            disabled={agentRunning || restarting}
            title={
              agentRunning
                ? "Wait for the current turn to finish — a restart would kill it"
                : "Restart this session's container so the agent and its services pick up the new allowlist now"
            }
            onClick={() => void restart(summary.restartSessionId!)}
          >
            {restarting ? (
              <Spinner size={ICON_SIZE.XS} className="mr-1 inline" />
            ) : null}
            Restart to apply now
          </CardAction>
        )}
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="text-(--color-text-tertiary) hover:text-(--color-text-primary) transition-[color] duration-(--duration-fast)"
        >
          <XIcon size={ICON_SIZE.SM} />
        </button>
      </span>
    </div>
  );
}

function CardAction({
  children,
  onClick,
  disabled = false,
  title,
  className = "",
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      {...(title ? { title } : {})}
      className={`rounded-md border border-(--color-border-primary) px-2 py-1 text-xs hover:bg-(--color-bg-hover) disabled:opacity-50 ${className}`}
    >
      {children}
    </button>
  );
}

function Chip({
  children,
  mono = false,
  tone,
}: {
  children: React.ReactNode;
  mono?: boolean;
  tone?: "warn" | "error";
}) {
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs whitespace-nowrap ${
        tone === "error"
          ? "border-(--color-error) text-(--color-error)"
          : tone === "warn"
            ? "border-(--color-warning) text-(--color-warning)"
            : "border-(--color-border-primary) text-(--color-text-tertiary)"
      } ${mono ? "font-mono" : ""}`}
    >
      {children}
    </span>
  );
}
