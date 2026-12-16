import { useState } from "react";
import { Button } from "../ui/button.js";
import { inputClass } from "./shared.js";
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
  onFinishFromAddress,
  onCancel,
}: {
  name: string;
  step: SignInStep | null;
  onProceed: (request: McpSignInRequest) => void;
  onFinishFromAddress: (address: string) => void;
  onCancel: () => void;
}) {
  if (step?.kind === "paste") {
    return <PasteBackStep name={name} step={step} onFinish={onFinishFromAddress} onCancel={onCancel} />;
  }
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
      {step.request.pasteBack && (
        <p className="text-xs text-(--color-text-secondary)">
          This server does not accept ShipIt&apos;s plain-HTTP address for a sign-in, so the login opens in a new
          tab. After you approve, that tab ends on a page that does not load: you paste its address here.
        </p>
      )}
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

/** docs/344-mcp-server-sign-in req 10. */
function PasteBackStep({
  name,
  step,
  onFinish,
  onCancel,
}: {
  name: string;
  step: Extract<SignInStep, { kind: "paste" }>;
  onFinish: (address: string) => void;
  onCancel: () => void;
}) {
  const [address, setAddress] = useState("");
  return (
    <form
      className="rounded-md border border-(--color-border-secondary) bg-(--color-bg-tertiary) p-3 flex flex-col gap-2"
      data-testid={`mcp-sign-in-paste-${name}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (address.trim()) onFinish(address.trim());
      }}
    >
      <p className="text-sm text-(--color-text-primary)">
        Approve on <strong className="wrap-anywhere">{step.loginHost}</strong> in the new tab. It then ends on a page
        at 127.0.0.1 that does not load. Copy that page&apos;s whole address and paste it here.
      </p>
      <input
        className={inputClass}
        value={address}
        placeholder="http://127.0.0.1/api/mcp-servers/oauth/callback?code=…"
        aria-label={`Address the sign-in to ${name} ended on`}
        onChange={(e) => setAddress(e.target.value)}
      />
      {step.error && <p role="alert" className="text-xs text-(--color-error)">{step.error}</p>}
      <div className="flex gap-2">
        <Button size="md" variant="primary" type="submit" disabled={step.finishing || !address.trim()}>
          {step.finishing ? "Finishing…" : "Finish sign-in"}
        </Button>
        <Button size="md" variant="ghost" type="button" onClick={onCancel} disabled={step.finishing}>Cancel</Button>
      </div>
    </form>
  );
}
