/**
 * The GitHub credential row (docs/308-data-driven-settings inventory.md P2, P10,
 * P13, req 3).
 *
 * A component because the write's answer is used and removal has its own address.
 */

import { useState } from "react";
import { GithubLogoIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../../design-tokens.js";
import { useSettingsStore } from "../../../stores/settings-store.js";
import { useUiStore } from "../../../stores/ui-store.js";
import { errorText } from "../../../utils/response-error.js";
import { usePrStore } from "../../../stores/pr-store.js";
import { GitHubTokenForm } from "../../GitHubTokenForm.js";
import { ConnectedServiceCard, ConnectionStatus } from "./ConnectedServiceCard.js";
import type { SettingKey } from "../../../../server/shared/settings-catalogue/index.js";

export function GitHubConnection({ settingKey }: { settingKey: SettingKey }) {
  const status = useSettingsStore((s) => s.githubStatus);
  const [confirmingLogout, setConfirmingLogout] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [connecting, setConnecting] = useState(false);

  const connected = status.authenticated;

  // Seeds the Add Repository list; `false` makes the form report a refused token.
  const connect = async (token: string): Promise<boolean> => {
    setConnecting(true);
    try {
      const result = await useSettingsStore.getState().submitGitHubToken(token);
      if (!result) return false;
      usePrStore.getState().setImportSearchResults(result.repos);
      return true;
    } finally {
      setConnecting(false);
    }
  };

  // `gitHubLogout` leaves the status alone when refused, so the card stays truthful.
  const disconnect = () => {
    if (!confirmingLogout) {
      setConfirmingLogout(true);
      return;
    }
    setDisconnecting(true);
    setConfirmingLogout(false);
    void useSettingsStore.getState().gitHubLogout()
      .catch((err: unknown) => {
        useUiStore.getState().setToast({ message: `Failed to disconnect GitHub: ${errorText(err)}`, variant: "error" });
        console.error("[settings] disconnecting GitHub failed:", err);
      })
      .finally(() => { setDisconnecting(false); });
  };

  return (
    <ConnectedServiceCard
      settingKey={settingKey}
      mark={<GithubLogoIcon size={ICON_SIZE.MD} weight="fill" />}
      testId="settings-github"
      headerAction={connected ? (
        <button
          onClick={disconnect}
          onBlur={() => { if (!disconnecting) setConfirmingLogout(false); }}
          /*
            The two writes are one credential and must not overlap: a validation
            that lands after a logout stores a token the user has just removed,
            and a connect's answer arriving late puts a connection back on screen
            that the server no longer holds. Both are one card's state, so
            disabling each other is the whole of the fix.
          */
          disabled={disconnecting || connecting}
          className={`rounded-md border px-3 py-1.5 text-sm transition-colors ${
            disconnecting || connecting
              ? "cursor-not-allowed border-(--color-border-secondary) bg-(--color-bg-elevated) text-(--color-text-tertiary) opacity-50"
              : confirmingLogout
                ? "border-(--color-error)/50 bg-(--color-error-subtle) text-(--color-error)"
                : "border-(--color-border-secondary) bg-(--color-bg-elevated) text-(--color-text-secondary) hover:bg-(--color-bg-hover) hover:text-(--color-text-primary)"
          }`}
          data-testid="settings-disconnect"
          /* The visible text carries the confirmation step, so the accessible
             name has to carry it too — otherwise the second press disconnects
             with no warning a screen reader ever gave. */
          aria-label={
            disconnecting
              ? "Disconnecting GitHub"
              : confirmingLogout ? "Click again to disconnect GitHub" : "Disconnect GitHub"
          }
        >
          {disconnecting ? "Disconnecting..." : confirmingLogout ? "Click again to disconnect" : "Disconnect"}
        </button>
      ) : undefined}
    >
      <ConnectionStatus
        connected={connected}
        detail={connected ? `Connected as ${status.username ?? "GitHub"}` : "Not connected"}
        testId="settings-github-status"
      />
      <GitHubTokenForm
        onSubmit={connect}
        autoFocus={false}
        disabled={disconnecting}
        {...(connected ? { submitLabel: "Replace" } : {})}
      />
    </ConnectedServiceCard>
  );
}
