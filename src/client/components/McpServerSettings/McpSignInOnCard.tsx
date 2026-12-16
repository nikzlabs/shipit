// eslint-disable-next-line no-restricted-imports -- useEffect: fetch of account-level MCP servers the card names (external system sync)
import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/button.js";
import { useMcpStore } from "../../stores/mcp-store.js";
import { SignInBadge, SignInStepPanel } from "./McpServerSignIn.js";
import { useMcpServerSignIn } from "./hooks/useMcpServerSignIn.js";
import { canSignIn, isAuthRequired, oauthSourceForServer } from "./utils/auth.js";

/** The settings row's Connect step on an applied MCP server card; the state is read live, never stored on the card. */
export function McpSignInOnCard({ name }: { name: string }) {
  const server = useMcpStore((s) => s.servers.find((srv) => srv.name === name));
  const signIn = useMcpStore((s) => s.signIns[name]);
  const status = useMcpStore((s) => s.statuses[name]);
  const loading = useMcpStore((s) => s.loading);
  const { step, connect, proceed, finishFromAddress, cancel } = useMcpServerSignIn(name);
  const fetched = useRef(false);
  const [listError, setListError] = useState<string | null>(null);
  const missing = !server;
  const needed = !signIn || signIn.needsReconnect || isAuthRequired(status);

  // eslint-disable-next-line no-restricted-syntax -- the server list is account-level external state
  useEffect(() => {
    // After any fetch already running, which may predate the Apply that created the server.
    if (!missing || loading || fetched.current) return;
    fetched.current = true;
    const load = async () => setListError(await useMcpStore.getState().fetchServers());
    void load();
  }, [missing, loading]);

  // eslint-disable-next-line no-restricted-syntax -- follows a sign-in finished elsewhere (Settings, another card)
  useEffect(() => {
    if (!needed && step) cancel();
  }, [needed, step, cancel]);

  if (!server) {
    return listError
      ? <p role="alert" className="w-full pl-6 text-xs text-(--color-error)">Could not read the sign-in state: {listError}</p>
      : null;
  }
  if (!canSignIn(server) || oauthSourceForServer(server)) return null;

  const activeStep = needed ? step : null;
  const failed = activeStep?.kind === "failed";
  const action = failed ? "Try again" : signIn ? "Reconnect" : "Connect";
  return (
    <div className="flex w-full flex-col gap-2 pl-6" data-testid={`settings-proposal-sign-in-${name}`}>
      <div className="flex flex-wrap items-center gap-2">
        {signIn
          ? <SignInBadge signIn={signIn} />
          : <span className="text-xs text-(--color-text-tertiary)">● Not signed in</span>}
        {needed && (
          <Button
            size="sm"
            variant="primary"
            onClick={() => void connect()}
            disabled={activeStep !== null && !failed}
            aria-label={failed ? `Try again: sign in to ${name}` : `${action} ${name}`}
          >
            {activeStep?.kind === "starting" ? "Connecting…" : action}
          </Button>
        )}
      </div>
      <SignInStepPanel
        name={name}
        step={activeStep}
        onProceed={(request) => void proceed(request)}
        onFinishFromAddress={(address) => void finishFromAddress(address)}
        onCancel={cancel}
      />
    </div>
  );
}
