import { DeclaredSettings } from "./Settings/DeclaredSettings.js";
import { IssueRulesSettings } from "./Settings/IssueRulesSettings.js";

/**
 * Settings → Integrations (docs/201-integrations-settings-tab). Rows and order come from the
 * settings catalogue; only section notes live here.
 */
export function SettingsIntegrations({ onOpenSession }: { onOpenSession?: ((sessionId: string) => void) | undefined }) {
  return (
    <div className="flex h-full flex-col gap-6 overflow-y-auto px-5 py-4" data-testid="settings-integrations">
      <DeclaredSettings
        tab="integrations"
        notes={{
          "Connected services": (
            <p className="text-xs text-(--color-text-secondary)">
              Managed by ShipIt. Credentials are brokered and never enter the session container;
              their data renders inline in chat.
            </p>
          ),
          "Issue rules": <IssueRulesSettings onOpenSession={onOpenSession} />,
        }}
      />
    </div>
  );
}
