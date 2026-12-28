import { Button } from "../ui/button.js";
import { useMcpStore } from "../../stores/mcp-store.js";
import { McpTestResult } from "./McpTestResult.js";
import { SignInBadge, SignInButtons, SignInStepPanel } from "./McpServerSignIn.js";
import { useMcpServerSignIn } from "./hooks/useMcpServerSignIn.js";
import { canSignIn, isAuthRequired } from "./utils/auth.js";
import { isViaShipIt } from "./utils/payload.js";
import { RelayKeyPanel } from "./RelayKeyPanel.js";
import type { McpServerConfig, McpTestResult as McpTestResultData } from "../../../server/shared/types.js";

export function StatusBadge({ name }: { name: string }) {
  const status = useMcpStore((s) => s.statuses[name]);
  if (!status) return null;
  const color =
    status.state === "loaded"
      ? "text-(--color-success)"
      : status.state === "failed"
        ? "text-(--color-error)"
        : status.state === "crashed"
          ? "text-(--color-warning)"
          : "text-(--color-text-tertiary)";
  return (
    <span className={`text-xs ${color}`} title={status.reason}>
      ● {status.state}
      {status.reason ? ` — ${status.reason}` : ""}
    </span>
  );
}

export function McpServerRow({
  server,
  result,
  isToggling,
  isDeleting,
  hasActiveSession,
  managedBy,
  onToggle,
  onTest,
  onNewKey,
  onEdit,
  onDelete,
}: {
  server: McpServerConfig;
  result: McpTestResultData | "loading" | undefined;
  isToggling: boolean;
  isDeleting: boolean;
  hasActiveSession: boolean;
  managedBy: string | null;
  onToggle: () => void;
  onTest: () => void;
  onNewKey: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const isTesting = result === "loading";
  const signIn = useMcpStore((s) => s.signIns[server.name]);
  const status = useMcpStore((s) => s.statuses[server.name]);
  const { step, connect, proceed, finishFromAddress, cancel, disconnect } = useMcpServerSignIn(server.name);
  const offersSignIn = !managedBy && canSignIn(server);
  const viaShipIt = isViaShipIt(server);
  const newRelayKey = useMcpStore((s) => s.newRelayKeys[server.name]);
  const forgetRelayKey = useMcpStore((s) => s.forgetRelayKey);
  // ShipIt itself tests a server that no session can reach.
  const canTest = hasActiveSession || viaShipIt;
  return (
    <li
      className="rounded-lg border border-(--color-border-secondary) bg-(--color-bg-secondary) p-3 flex flex-col gap-2"
      data-testid={`mcp-server-${server.name}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="text-sm font-medium text-(--color-text-primary) truncate">
            {server.name}
          </span>
          <span className="text-xs text-(--color-text-tertiary)">{server.type}</span>
          {managedBy && (
            <span
              className="text-xs text-(--color-text-tertiary)"
              title={`Authentication is managed by your ${managedBy} connection above. Use Disconnect there to revoke access.`}
            >
              · via {managedBy} connection
            </span>
          )}
          {viaShipIt && <span className="text-xs text-(--color-text-tertiary)">· through ShipIt</span>}
          {!server.enabled && (
            <span className="text-xs text-(--color-text-tertiary)">(disabled)</span>
          )}
          {offersSignIn && <SignInBadge signIn={signIn} />}
          {!signIn?.needsReconnect && <StatusBadge name={server.name} />}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1 ml-auto">
          {offersSignIn && (
            <SignInButtons
              name={server.name}
              signIn={signIn}
              step={step}
              authRequired={isAuthRequired(status)}
              disabled={isDeleting}
              onConnect={() => void connect()}
              onDisconnect={() => void disconnect()}
            />
          )}
          <Button
            size="md"
            variant="ghost"
            onClick={onToggle}
            disabled={isToggling || isDeleting}
            aria-label={`${server.enabled ? "Disable" : "Enable"} ${server.name}`}
          >
            {isToggling ? "…" : server.enabled ? "Disable" : "Enable"}
          </Button>
          <Button
            size="md"
            variant="ghost"
            onClick={onTest}
            disabled={!canTest || isTesting || isDeleting}
            title={canTest ? undefined : "Start a session to test"}
            aria-label={isTesting ? "Testing…" : "Test"}
          >
            {isTesting ? "Testing…" : "Test"}
          </Button>
          {viaShipIt && (
            <Button
              size="md"
              variant="ghost"
              onClick={onNewKey}
              disabled={isTesting || isDeleting}
              title="Makes a new key. ShipIt stops using the old one at once."
              aria-label={`New key for ${server.name}`}
            >
              New key
            </Button>
          )}
          {/* OAuth connections own their server configuration. */}
          {!managedBy && (
            <Button
              size="md"
              variant="ghost"
              onClick={onEdit}
              disabled={isDeleting}
              aria-label={`Edit ${server.name}`}
            >
              Edit
            </Button>
          )}
          <Button
            size="md"
            variant="ghost"
            onClick={onDelete}
            disabled={isDeleting}
            aria-label={`${isDeleting ? "Deleting" : "Delete"} ${server.name}`}
          >
            {isDeleting ? "Deleting…" : "Delete"}
          </Button>
        </div>
      </div>
      <p className="text-xs text-(--color-text-tertiary) truncate">
        {server.type === "stdio"
          ? `${server.command} ${(server.args ?? []).join(" ")}`
          : server.url}
      </p>
      {offersSignIn && (
        <SignInStepPanel
          name={server.name}
          step={step}
          onProceed={(request) => void proceed(request)}
          onFinishFromAddress={(address) => void finishFromAddress(address)}
          onCancel={cancel}
        />
      )}
      {newRelayKey !== undefined && (
        <RelayKeyPanel name={server.name} relayKey={newRelayKey} onDone={() => forgetRelayKey(server.name)} />
      )}
      <McpTestResult result={result} />
    </li>
  );
}
