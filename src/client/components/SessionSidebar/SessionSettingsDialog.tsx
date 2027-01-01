// eslint-disable-next-line no-restricted-imports -- useEffect: load this session's egress override when the dialog opens (external system sync)
import { useEffect, useState } from "react";
import { Spinner } from "../Spinner.js";
import {
  GlobeIcon,
  ShieldCheckIcon,
  ShieldSlashIcon,
  WarningIcon,
  CheckCircleIcon,
  ClockClockwiseIcon,
  ArrowsClockwiseIcon, } from "@phosphor-icons/react";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "../ui/dialog.js";
import { Button } from "../ui/button.js";
import { Alert } from "../ui/banner.js";
import { WithTooltip } from "../ui/tooltip.js";
import { ICON_SIZE } from "../../design-tokens.js";
import { useUiStore } from "../../stores/ui-store.js";
import { useSessionStore } from "../../stores/session-store.js";
import { useApi, ApiError } from "../../hooks/useApi.js";
import { SandboxCapabilityToggles } from "../SandboxCapabilityToggles.js";
import { SessionAgentCardsOff } from "../SessionAgentCardsOff.js";
import { SessionAgentMerge } from "../SessionAgentMerge.js";
import { SessionChildLimit } from "../SessionChildLimit.js";
import { SessionInstructions } from "../SessionInstructions.js";
import { SessionSshHostGrants } from "../SessionSshHostGrants.js";
import { DEFAULT_SANDBOX_CAPABILITIES } from "../../../server/shared/types.js";
import {
  NETWORK_MODE_LABEL,
  enforcementWarning,
  notifySessionNetworkModeChanged,
  resolvesToContained,
  useSessionNetworkMode,
} from "../../hooks/useSessionNetworkMode.js";
import type {
  SandboxCapabilitiesView,
  SessionCapabilities,
} from "../../../server/shared/types.js";

/**
 * Per-session settings: a sandbox's capability grants (docs/279), any other session's network
 * mode (docs/172), and SSH grants for all (docs/305-ssh-hosts). A sandbox has no containment
 * control, because its Network capability is that control.
 * The server reports the changes that the running container cannot apply. A change here
 * never restarts it: the restart is a button, disabled during a turn, because it would kill the
 * agent.
 */

export function SessionSettingsDialog({
  sessionId,
  open,
  onOpenChange,
}: {
  sessionId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {

  const [capabilityPendingRestart, setCapabilityPendingRestart] = useState(false);
  const [restarting, setRestarting] = useState(false);

  // `undefined` until loaded; the toggles render disabled meanwhile.
  const [capabilities, setCapabilities] = useState<SessionCapabilities | undefined>(undefined);
  const [savingCapabilities, setSavingCapabilities] = useState(false);

  const api = useApi();

  const isSandbox = useSessionStore(
    (s) => s.sessions.find((session) => session.id === sessionId)?.kind === "sandbox",
  );

  const agentRunning = useSessionStore((s) => s.isLoading);

  /**
   * Shared with the composer's control, so a change in one refreshes the other. `null` while
   * closed or for a sandbox.
   */
  const net = useSessionNetworkMode(open && !isSandbox ? sessionId : null);
  const mode = net.loaded ? net.mode : undefined;

  // eslint-disable-next-line no-restricted-syntax -- external system sync: read this sandbox's grants when the dialog opens
  useEffect(() => {
    if (!open || !isSandbox) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/capabilities`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const view = (await res.json()) as SandboxCapabilitiesView;
        if (!cancelled) {
          setCapabilities(view.capabilities);
          setCapabilityPendingRestart(view.pendingRestart);
        }
      } catch (err) {

        console.error("[session-capabilities] failed to read grants:", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, open, isSandbox]);

  /**
   * Optimistic, then shows the normalized set the server stored, which may differ from what
   * was sent.
   */
  const handleCapabilitiesChange = async (next: SessionCapabilities) => {
    const prev = capabilities;
    setCapabilities(next);
    setSavingCapabilities(true);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/capabilities`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capabilities: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const view = (await res.json()) as SandboxCapabilitiesView;
      setCapabilities(view.capabilities);
      setCapabilityPendingRestart(view.pendingRestart);
    } catch (err) {
      setCapabilities(prev);
      useUiStore.getState().setToast({ message: "Failed to update this session's capabilities" });
      console.error("[session-capabilities] failed to write grants:", err);
    } finally {
      setSavingCapabilities(false);
    }
  };

  const handleRestart = async () => {
    if (restarting || agentRunning) return;
    setRestarting(true);
    try {
      await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/container/restart`);

      window.dispatchEvent(new CustomEvent("shipit:reconnect-ws"));

      // The network half's pending flag lives in the shared hook, so it only
      // clears when that hook re-reads what the new container started with.
      notifySessionNetworkModeChanged(sessionId);
      setCapabilityPendingRestart(false);
      useUiStore.getState().setToast({
        message: isSandbox
          ? "Restarting container to apply the new capabilities"
          : "Restarting container to apply the new network mode",
      });
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      useUiStore.getState().setToast({ message: `Failed to restart container: ${message}` });
      console.error("[session-egress] restart-to-apply failed:", err);
    } finally {
      setRestarting(false);
    }
  };

  const pendingRestart = isSandbox ? capabilityPendingRestart : net.pendingRestart;

  const enforcementNotice = mode !== undefined && resolvesToContained(mode, net.globalEnabled)
    ? enforcementWarning(net.enforcementStatus)
    : null;

  const globalLabel = net.globalEnabled ? "Contained" : "Open";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[460px] max-w-[92vw] p-0" data-testid="session-settings-dialog">
        <div className="flex items-center gap-2.5 px-5 pt-4.5 pb-1.5">
          <span className="w-8.5 h-8.5 rounded-lg bg-(--color-bg-tertiary) text-(--color-text-secondary) flex items-center justify-center shrink-0">
            <GlobeIcon size={ICON_SIZE.MD} />
          </span>
          <div>
            <DialogTitle className="text-base">Session settings</DialogTitle>
            <DialogDescription className="text-xs">
              {isSandbox
                ? "What the agent in this sandbox may use. GitHub access and starting sessions apply at once; Docker and Network apply the next time its container starts."
                : "Network access and SSH destinations for this session only."}
            </DialogDescription>
          </div>
        </div>

        {isSandbox ? (
          <div className="px-5 pt-1.5 pb-1" data-testid="session-settings-capabilities">
            <SandboxCapabilityToggles
              capabilities={capabilities ?? DEFAULT_SANDBOX_CAPABILITIES}
              onChange={(next) => void handleCapabilitiesChange(next)}
              disabled={capabilities === undefined || savingCapabilities}
            />
          </div>
        ) : (
          <div className="px-5 pt-2 pb-1" role="radiogroup" aria-label="Network access">
            <ModeOption
              icon={<ShieldCheckIcon size={ICON_SIZE.SM} />}
              title={NETWORK_MODE_LABEL.inherit}
              desc={`Follow the workspace setting (currently ${globalLabel}). Change it in Settings → Network.`}
              selected={mode === "inherit"}
              disabled={mode === undefined}
              onSelect={() => net.setMode("inherit")}
            />
            <ModeOption
              icon={<ShieldCheckIcon size={ICON_SIZE.SM} weight="fill" />}
              title="Contained"
              desc="Default-deny — only the allowlist (LLM API, GitHub, registries, your added hosts) is reachable, with inline prompts for new hosts."
              selected={mode === "contained"}
              disabled={mode === undefined}
              onSelect={() => net.setMode("contained")}
            />
            <ModeOption
              icon={<ShieldSlashIcon size={ICON_SIZE.SM} />}
              title="Open"
              desc="Internet access with no allowlist or prompts — but not this machine, private networks or the tailnet."
              selected={mode === "open"}
              disabled={mode === undefined}
              onSelect={() => net.setMode("open")}
            />
          </div>
        )}

        {/* docs/305 req 6 — any session kind may be granted a destination, so
            this sits OUTSIDE the sandbox/other split above. Its edit route is
            deliberately not behind the capability editor's sandbox guard. */}
        <div className="px-5 pt-2 pb-1">
          <SessionSshHostGrants sessionId={sessionId} open={open} />
        </div>

        <SessionAgentCardsOff sessionId={sessionId} />

        <SessionAgentMerge sessionId={sessionId} isSandbox={isSandbox} />

        <SessionChildLimit sessionId={sessionId} />

        <SessionInstructions sessionId={sessionId} />

        {pendingRestart && (
          <div
            className="mx-5 mb-1 flex items-center gap-2 rounded-md border border-(--color-border-secondary) bg-(--color-bg-secondary) px-3 py-2"
            data-testid="session-settings-pending"
          >
            <span className="shrink-0 text-(--color-text-tertiary)"><ClockClockwiseIcon size={ICON_SIZE.SM} /></span>
            <p className="flex-1 text-xs text-(--color-text-secondary)">
              Pending · applies on next container start
            </p>
            <WithTooltip
              label={
                agentRunning
                  ? "Wait for the current turn to finish"
                  : isSandbox
                    ? "Restart this session's container to apply the new capabilities now"
                    : "Restart this session's container to apply the new network mode now"
              }
            >
              {/* span wrapper so the tooltip still shows while the button is disabled */}
              <span>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={agentRunning || restarting}
                  onClick={() => void handleRestart()}
                  data-testid="session-settings-restart"
                >
                  {restarting
                    ? <Spinner size={ICON_SIZE.XS} />
                    : <ArrowsClockwiseIcon size={ICON_SIZE.XS} />}
                  Restart to apply now
                </Button>
              </span>
            </WithTooltip>
          </div>
        )}

        {enforcementNotice && (
          <Alert
            variant="warning"
            className="mx-5 mb-1"
            data-testid="session-settings-enforcement-warning"
          >
            <span className="mt-0.5 shrink-0 text-(--color-warning)"><WarningIcon size={ICON_SIZE.SM} weight="fill" /></span>
            <p>{enforcementNotice}</p>
          </Alert>
        )}

        <p className="px-5 pb-4.5 pt-2 text-[11px] text-(--color-text-tertiary)">
          {isSandbox ? (
            <>
              Turning a capability off removes the agent&rsquo;s access to it — it deletes no files or
              images. Restarting the container to apply a change does restart this session&rsquo;s
              services. Network access off isn&rsquo;t an air-gap either: the agent&rsquo;s lifeline
              (the LLM API and ShipIt) always stays open.
            </>
          ) : (
            <>
              Containment can&rsquo;t fully air-gap a session — the agent&rsquo;s lifeline (the LLM API and
              ShipIt) always stays open. For a workspace with no internet beyond that, start a new
              <span className="text-(--color-text-secondary)"> Sandbox</span> session with Network access off.
            </>
          )}
        </p>
      </DialogContent>
    </Dialog>
  );
}

function ModeOption({
  icon,
  title,
  desc,
  selected,
  disabled,
  onSelect,
}: {
  icon: React.ReactNode;
  title: string;
  desc: string;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={title}
      disabled={disabled}
      onClick={onSelect}
      className={`flex w-full gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors mb-1.5 last:mb-0 disabled:opacity-50 ${
        selected
          ? "border-(--color-accent) bg-(--color-accent-subtle)"
          : "border-(--color-border-secondary) bg-(--color-bg-secondary) hover:bg-(--color-bg-hover)"
      }`}
    >
      <span
        className={`mt-0.5 shrink-0 ${selected ? "text-(--color-accent)" : "text-(--color-text-secondary)"}`}
      >
        {icon}
      </span>
      <div className="flex-1 min-w-0">
        <div className="text-[13px] font-semibold text-(--color-text-primary)">{title}</div>
        <p className="text-xs text-(--color-text-secondary) mt-0.5">{desc}</p>
      </div>
      {selected && (
        <span className="mt-0.5 shrink-0 text-(--color-accent)">
          <CheckCircleIcon size={ICON_SIZE.SM} weight="fill" />
        </span>
      )}
    </button>
  );
}
