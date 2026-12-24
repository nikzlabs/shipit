import { useSettingsStore } from "../stores/settings-store.js";

/** docs/257 req 11 — only a first run blocks on GitHub; a lost connection never does. */
export function useGitHubGateVisible(): boolean {
  return useSettingsStore((s) => s.githubOnboarded === false && !s.githubStatus.authenticated);
}

/** docs/257 req 12 — set up before, not connected now. */
export function useGitHubDisconnected(): boolean {
  return useSettingsStore((s) => s.githubOnboarded === true && !s.githubStatus.authenticated);
}
