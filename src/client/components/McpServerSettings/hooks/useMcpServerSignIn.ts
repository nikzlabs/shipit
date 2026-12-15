import { useRef, useState } from "react";
import { useMcpStore, type McpSignInRequest } from "../../../stores/mcp-store.js";

export type SignInStep =
  | { kind: "starting" }
  | { kind: "confirm"; request: McpSignInRequest }
  | { kind: "waiting"; loginHost: string }
  | { kind: "disconnecting" }
  | { kind: "failed"; message: string };

const getErrorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function useMcpServerSignIn(name: string) {
  const requestSignIn = useMcpStore((s) => s.requestSignIn);
  const completeSignIn = useMcpStore((s) => s.completeSignIn);
  const disconnectServer = useMcpStore((s) => s.disconnectServer);
  const [step, setStep] = useState<SignInStep | null>(null);
  const cancelled = useRef<AbortController | null>(null);

  async function connect() {
    setStep({ kind: "starting" });
    try {
      setStep({ kind: "confirm", request: await requestSignIn(name) });
    } catch (err) {
      setStep({ kind: "failed", message: getErrorMessage(err) });
    }
  }

  async function proceed(request: McpSignInRequest) {
    const controller = new AbortController();
    cancelled.current = controller;
    setStep({ kind: "waiting", loginHost: request.prompt.loginHost });
    const result = await completeSignIn(name, request, controller.signal);
    setStep(result.ok || controller.signal.aborted
      ? null
      : { kind: "failed", message: result.message ?? "The sign-in did not finish." });
  }

  function cancel() {
    cancelled.current?.abort();
    setStep(null);
  }

  async function disconnect() {
    setStep({ kind: "disconnecting" });
    try {
      await disconnectServer(name);
      setStep(null);
    } catch (err) {
      setStep({ kind: "failed", message: getErrorMessage(err) });
    }
  }

  return { step, connect, proceed, cancel, disconnect };
}
