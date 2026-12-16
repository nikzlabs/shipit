// eslint-disable-next-line no-restricted-imports -- useEffect: fetch of account-level MCP servers the card names (external system sync)
import { useEffect } from "react";
import { Button } from "../ui/button.js";
import { useMcpStore } from "../../stores/mcp-store.js";
import { SignInBadge, SignInStepPanel } from "./McpServerSignIn.js";
import { useMcpServerSignIn } from "./hooks/useMcpServerSignIn.js";
import { canSignIn, isAuthRequired, oauthSourceForServer } from "./utils/auth.js";

/**
 * The settings row's Connect step, on an applied card that created or changed an
 * HTTP MCP server (issue #3440). The sign-in state is read live from the server,
 * never stored on the card, so it agrees with Settings and with
 * `mcp.servers[].connection` after a reload.
 */
export function McpSignInOnCard({ name }: { name: string }) {
  const server = useMcpStore((s) => s.servers.find((srv) => srv.name === name));
  const signIn = useMcpStore((s) => s.signIns[name]);
  const status = useMcpStore((s) => s.statuses[name]);
  const { step, connect, proceed, cancel } = useMcpServerSignIn(name);
  const missing = !server;

  // eslint-disable-next-line no-restricted-syntax -- the server list is account-level external state; one fetch when the card's server is not in it
  useEffect(() => {
    // One fetch for every card that mounts together: the first sets `loading`.
    if (missing && !useMcpStore.getState().loading) void useMcpStore.getState().fetchServers();
  }, [name, missing]);

  if (!server || !canSignIn(server) || oauthSourceForServer(server)) return null;

  const failed = step?.kind === "failed";
  const needed = !signIn || signIn.needsReconnect || isAuthRequired(status);
  const action = failed ? "Try again" : signIn ? "Reconnect" : "Connect";
  return (
    <div className="flex w-full flex-col gap-2 pl-6" data-testid={`settings-proposal-sign-in-${name}`}>
      <div className="flex flex-wrap items-center gap-2">
        {signIn
          ? <SignInBadge signIn={signIn} />
          : <span className="text-xs text-(--color-text-tertiary)">● Not signed in</span>}
        {(needed || failed) && (
          <Button
            size="sm"
            variant="primary"
            onClick={() => void connect()}
            disabled={step !== null && !failed}
            aria-label={failed ? `Try again: sign in to ${name}` : `${action} ${name}`}
          >
            {step?.kind === "starting" ? "Connecting…" : action}
          </Button>
        )}
      </div>
      <SignInStepPanel name={name} step={step} onProceed={(request) => void proceed(request)} onCancel={cancel} />
    </div>
  );
}
