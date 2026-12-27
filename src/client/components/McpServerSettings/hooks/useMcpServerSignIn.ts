// eslint-disable-next-line no-restricted-imports -- useEffect: ends the step on a sign-in from another origin (external state)
import { useEffect, useRef, useState } from "react";
import { useMcpStore, type McpSignInRequest } from "../../../stores/mcp-store.js";

export type SignInStep =
  | { kind: "starting" }
  | { kind: "confirm"; request: McpSignInRequest }
  | { kind: "waiting"; loginHost: string }
  | { kind: "paste"; loginHost: string; source: string; finishing: boolean; error?: string; wasSignedIn: boolean }
  | { kind: "disconnecting" }
  | { kind: "failed"; message: string };

const getErrorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function useMcpServerSignIn(name: string) {
  const requestSignIn = useMcpStore((s) => s.requestSignIn);
  const completeSignIn = useMcpStore((s) => s.completeSignIn);
  const finishSignInFromAddress = useMcpStore((s) => s.finishSignInFromAddress);
  const clearStatus = useMcpStore((s) => s.clearStatus);
  const signIn = useMcpStore((s) => s.signIns[name]);
  const signedIn = !!signIn && !signIn.needsReconnect;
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
      ? { kind: "paste", loginHost, source: request.source, finishing: false, wasSignedIn: signedIn }
      : { kind: "waiting", loginHost });
    const result = await completeSignIn(name, request, controller.signal);
    // Whoever aborted has set the step, and the next sign-in may have started since.
    if (controller.signal.aborted) return;
    setStep(result.ok
      ? null
      : { kind: "failed", message: result.message ?? "The sign-in did not finish." });
  }

  // A sign-in that lands elsewhere ends the paste step: its callback page is on another origin, so no message reaches this one.
  const pasteEnded = step?.kind === "paste" && !step.wasSignedIn && signedIn;
  // eslint-disable-next-line no-restricted-syntax -- the sign-in state is account-level external state
  useEffect(() => {
    if (!pasteEnded) return;
    cancelled.current?.abort();
    clearStatus(name);
    setStep(null);
  }, [pasteEnded, clearStatus, name]);

  async function finishFromAddress(address: string) {
    const current = step;
    if (current?.kind !== "paste") return;
    setStep({ ...current, finishing: true, error: undefined });
    try {
      await finishSignInFromAddress(name, current.source, address);
      // The paste's own answer decides, also after the wait gave up at its time limit.
      cancelled.current?.abort();
      setStep(null);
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
