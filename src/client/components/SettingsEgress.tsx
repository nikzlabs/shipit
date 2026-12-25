import { ShieldCheckIcon, WarningIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { Alert } from "./ui/banner.js";
import { useEgressStore } from "../stores/egress-store.js";
import { DeclaredSettings } from "./Settings/DeclaredSettings.js";
import { useSetting } from "./Settings/declared-setting.js";

/**
 * Settings → Network. Global only; the per-session override lives in `SessionSettingsDialog`.
 */
export function SettingsEgress() {
  const loaded = useEgressStore((s) => s.loaded);
  const enforcementActive = useEgressStore((s) => s.enforcementActive);
  // Read the setting itself, not the allowlist copy, so the warning cannot lag the toggle.
  const contained = useSetting("network.egressContained").value === true;

  const showEnforcementWarning = loaded && contained && !enforcementActive;

  return (
    <div className="space-y-4" data-testid="settings-egress">
      <DeclaredSettings
        tab="network"
        notes={{
          "": (
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <span className="text-(--color-text-secondary)"><ShieldCheckIcon size={ICON_SIZE.SM} /></span>
                <h3 className="text-sm font-medium text-(--color-text-primary)">Network egress</h3>
              </div>
              <p className="text-sm text-(--color-text-secondary)">
                When contained, session containers can only reach an allowlist of known hosts (the agent&rsquo;s
                API, your git host, package registries, and your connected MCP servers). This is the main
                defense against a prompt-injected agent exfiltrating your credentials. Contained or open, sessions
                cannot reach this machine, private networks or the tailnet, except an SSH destination you grant.
              </p>
            </div>
          ),
        }}
        /* Both of these report on the containment toggle rather than on the
           section, and a section `note` renders above its rows. */
        rowNotes={{
          "network.egressContained": (
            <div className="space-y-3">
              {showEnforcementWarning && (
                <Alert variant="warning" data-testid="settings-egress-enforcement-warning">
                  <span className="mt-0.5 shrink-0 text-(--color-warning)"><WarningIcon size={ICON_SIZE.SM} weight="fill" /></span>
                  <div className="space-y-0.5">
                    <p className="text-sm font-medium text-(--color-warning)">Contained — NOT enforced on this deployment</p>
                    <p className="text-xs text-(--color-text-tertiary)">
                      The containment policy is on, but this deployment can&rsquo;t enforce it. Build/provide the egress
                      sidecar image, or this host can&rsquo;t run the required NET_ADMIN sidecar — see the install notes.
                      Until then, contained sessions fail to start (or run as Open, with no allowlist, if egress limits are switched off).
                    </p>
                  </div>
                </Alert>
              )}
              <p className="text-xs text-(--color-text-tertiary)">
                To contain or open a single session, use <span className="text-(--color-text-secondary)">Network access</span> on
                that session&rsquo;s menu in the sidebar.
              </p>
            </div>
          ),
        }}
      />
    </div>
  );
}
