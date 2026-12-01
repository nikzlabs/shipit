import { Button } from "../ui/button.js";
import type { McpServerSignIn as McpServerSignInState } from "../../../server/shared/types.js";
import type { SignInStep } from "./hooks/useMcpServerSignIn.js";
import type { McpSignInRequest } from "../../stores/mcp-store.js";

export function SignInBadge({ signIn }: { signIn: McpServerSignInState | undefined }) {
  if (!signIn) return null;
  return signIn.needsReconnect ? (
    <span className="text-xs text-(--color-error)">● Sign-in ended — reconnect</span>
  ) : (
    <span className="text-xs text-(--color-success)" title={`Signed in through ${signIn.issuer}`}>
      ● Signed in
    </span>
  );
}

export function SignInButtons({
  name,
  signIn,
  step,
  authRequired,
  disabled,
  onConnect,
  onDisconnect,
}: {
  name: string;
  signIn: McpServerSignInState | undefined;
  step: SignInStep | null;
  /** The agent reported that the server asks for a sign-in. */
  authRequired: boolean;
  disabled: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
}) {
  const busy = disabled || (step !== null && step.kind !== "failed");
  const action = signIn ? "Reconnect" : "Connect";
  const needed = signIn ? signIn.needsReconnect || authRequired : authRequired;
  return (
    <>
      <Button
        size="md"
        variant={needed ? "primary" : "ghost"}
        onClick={onConnect}
        disabled={busy}
        aria-label={`${action} ${name}`}
      >
        {step?.kind === "starting" ? "Connecting…" : action}
      </Button>
      {signIn && (
        <Button
          size="md"
          variant="ghost"
          onClick={onDisconnect}
          disabled={busy}
          aria-label={`Disconnect ${name}`}
        >
          {step?.kind === "disconnecting" ? "…" : "Disconnect"}
        </Button>
      )}
    </>
  );
}

/** The step between the click and the login page (docs/344-mcp-server-sign-in req 2). */
export function SignInStepPanel({
  name,
  step,
  onProceed,
  onCancel,
}: {
  name: string;
  step: SignInStep | null;
  onProceed: (request: McpSignInRequest) => void;
  onCancel: () => void;
}) {
  if (step?.kind === "failed") {
    return <p role="alert" className="text-xs text-(--color-error)">{step.message}</p>;
  }
  if (step?.kind === "waiting") {
    return (
      <div className="flex items-center justify-between gap-2" role="status">
        <p className="text-xs text-(--color-text-secondary)">
          Finish the sign-in in the window that opened on {step.loginHost}.
        </p>
        <Button size="md" variant="ghost" onClick={onCancel} aria-label={`Cancel the sign-in to ${name}`}>
          Cancel
        </Button>
      </div>
    );
  }
  if (step?.kind !== "confirm") return null;
  const { serverHost, loginHost, tokenHost, scopes } = step.request.prompt;
  return (
    <div
      className="rounded-md border border-(--color-border-secondary) bg-(--color-bg-tertiary) p-3 flex flex-col gap-2"
      data-testid={`mcp-sign-in-${name}`}
    >
      <p className="text-sm text-(--color-text-primary)">
        You will sign in on <strong className="wrap-anywhere">{loginHost}</strong> to give ShipIt access
        to <strong className="wrap-anywhere">{serverHost}</strong>.
      </p>
      <p className="text-xs text-(--color-text-secondary)">
        The MCP server chose this login page. Continue only if you expect it.
        {tokenHost !== loginHost && <> The sign-in is stored with <strong className="wrap-anywhere">{tokenHost}</strong>.</>}
      </p>
      {scopes.length > 0 && (
        <p className="text-xs text-(--color-text-secondary)">
          It asks for: <span className="font-mono break-words">{scopes.join(", ")}</span>
        </p>
      )}
      <div className="flex gap-2">
        <Button
          size="md"
          variant="primary"
          onClick={() => onProceed(step.request)}
          aria-label={`Continue to ${loginHost}`}
        >
          Continue
        </Button>
        <Button size="md" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}
