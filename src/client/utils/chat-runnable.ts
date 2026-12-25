/**
 * docs/257-onboarding-non-blocking: whether this install can run a turn. The server computes it
 * (`computeCanRunTurns`); do not derive it again from `agentList`. Starter prompts must read it
 * too, because a chip fills an input that could not send.
 */

import { useSettingsStore } from "../stores/settings-store.js";
import { useUiStore } from "../stores/ui-store.js";

// Names no location: it shows both beside the onboarding panel and long after it.
export const NO_RUNNABLE_SERVICE_REASON = "Add a model provider to start chatting";

export function chatDisabledReason(state: {
  bootstrapLoaded: boolean;
  canRunTurns: boolean;
}): string | undefined {
  if (!state.bootstrapLoaded) return undefined;
  return state.canRunTurns ? undefined : NO_RUNNABLE_SERVICE_REASON;
}

/**
 * docs/257 req 10 — whether the empty-session starter prompts
 * (`docs/216-onboarding-starter-prompts`) may render.
 *
 * **Both conditions, deliberately.** They coincide in every normal case — a
 * user who has just finished harness onboarding is runnable by definition — and
 * diverge only where onboarding was completed and every credential was later
 * removed. There the prompts are hidden, for the reason in this module's
 * docstring.
 *
 * This is a gate layered *on top of* whatever eligibility docs/216 defines for
 * itself: it only ever removes prompts and never adds them anywhere. docs/216's
 * re-implementation `&&`s this into its own render condition.
 *
 * `harnessOnboardingCompletedAt` is the install-level historical stamp
 * introduced in phase 2 of docs/257; until it exists on the wire, callers pass
 * what they have and the gate is closed, which is the correct reading of "we
 * have no record that onboarding was completed".
 */
export function starterPromptsAllowed(state: {
  harnessOnboardingCompletedAt: string | null | undefined;
  canRunTurns: boolean;
}): boolean {
  const completed =
    state.harnessOnboardingCompletedAt !== null &&
    state.harnessOnboardingCompletedAt !== undefined;
  return completed && state.canRunTurns;
}

/**
 * docs/257-onboarding-non-blocking req 9. Uses the stamp, not `!canRunTurns`: removing every
 * credential does not make a new user. The GitHub gate would cover the panel.
 * Before bootstrap the stamp reads "never completed", so without `bootstrapLoaded` a configured
 * install would show one frame of the panel.
 */
export function harnessOnboardingPanelVisible(state: {
  bootstrapLoaded: boolean;
  harnessOnboardingCompletedAt: string | null;
  githubGateUp: boolean;
}): boolean {
  if (!state.bootstrapLoaded) return false;
  if (state.githubGateUp) return false;
  return state.harnessOnboardingCompletedAt === null;
}

export function useChatDisabledReason(): string | undefined {
  const canRunTurns = useSettingsStore((s) => s.canRunTurns);
  const bootstrapLoaded = useUiStore((s) => s.bootstrapLoaded);
  return chatDisabledReason({ bootstrapLoaded, canRunTurns });
}

export function useHarnessOnboardingPanelVisible(githubGateUp: boolean): boolean {
  const harnessOnboardingCompletedAt = useSettingsStore((s) => s.harnessOnboardingCompletedAt);
  const bootstrapLoaded = useUiStore((s) => s.bootstrapLoaded);
  return harnessOnboardingPanelVisible({
    bootstrapLoaded,
    harnessOnboardingCompletedAt,
    githubGateUp,
  });
}
