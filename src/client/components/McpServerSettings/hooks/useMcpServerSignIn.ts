import { useRef, useState } from "react";
import { useMcpStore, type McpSignInRequest } from "../../../stores/mcp-store.js";

export type SignInStep =
  | { kind: "starting" }
  | { kind: "confirm"; request: McpSignInRequest }
  | { kind: "waiting"; loginHost: string }
  | { kind: "paste"; loginHost: string; source: string; finishing: boolean; error?: string }
  | { kind: "disconnecting" }
  | { kind: "failed"; message: string };

const getErrorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function useMcpServerSignIn(name: string) {
  const requestSignIn = useMcpStore((s) => s.requestSignIn);
  const completeSignIn = useMcpStore((s) => s.completeSignIn);
  const finishSignInFromAddress = useMcpStore((s) => s.finishSignInFromAddress);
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
    const { loginHost } = request.prompt;
    setStep(request.pasteBack
      ? { kind: "paste", loginHost, source: request.source, finishing: false }
      : { kind: "waiting", loginHost });
    const result = await completeSignIn(name, request, controller.signal);
    setStep(result.ok || controller.signal.aborted
      ? null
      : { kind: "failed", message: result.message ?? "The sign-in did not finish." });
  }

  async function finishFromAddress(address: string) {
    const current = step;
    if (current?.kind !== "paste") return;
    setStep({ ...current, finishing: true, error: undefined });
    try {
      // On success the channel resolves `proceed`, which ends the step.
      await finishSignInFromAddress(name, current.source, address);
    } catch (err) {
      setStep((now) => (now?.kind === "paste" ? { ...now, finishing: false, error: getErrorMessage(err) } : now));
    }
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

  return { step, connect, proceed, finishFromAddress, cancel, disconnect };
}
