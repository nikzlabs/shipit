// eslint-disable-next-line no-restricted-imports -- useEffect: drives the router from store state (external system sync)
import { useEffect } from "react";
import { handleSessionResume } from "../stores/actions/session-actions.js";
import { useUiStore } from "../stores/ui-store.js";

/** Opens the session that an agent-authored link names (docs/258-agent-authored-links req 17). */
export function useSessionLinkTarget(navigate: (path: string) => void): void {
  const target = useUiStore((s) => s.sessionLinkTarget);

  // eslint-disable-next-line no-restricted-syntax -- the click action is a plain function without the router
  useEffect(() => {
    if (!target) return;
    useUiStore.getState().setSessionLinkTarget(null);
    handleSessionResume(target, navigate);
  }, [target, navigate]);
}
