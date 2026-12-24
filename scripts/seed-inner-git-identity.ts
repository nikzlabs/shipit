// Turn commits need an identity, which otherwise comes only from a connected GitHub account.
import { api, waitForOrch, type FetchImpl } from "./seed-inner-credentials.js";

const DEFAULT_BASE_URL = "http://127.0.0.1:4000";
export const SEED_IDENTITY = { name: "ShipIt Dogfood", email: "dogfood@shipit.invalid" };

const log = (msg: string): void => { console.log(`git-identity: ${msg}`); };

export async function seedGitIdentity(
  deps: { fetchImpl?: FetchImpl; baseUrl?: string; env?: NodeJS.ProcessEnv } = {},
  opts: { timeoutMs?: number; pollIntervalMs?: number; now?: () => number } = {},
): Promise<"seeded" | "already-set" | "skipped"> {
  const env = deps.env ?? process.env;
  if (env.DOGFOOD_SEED === "0") return "skipped";
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const baseUrl = deps.baseUrl ?? env.SEED_ORCH_URL ?? DEFAULT_BASE_URL;

  await waitForOrch(fetchImpl, baseUrl, opts);
  const boot = await api(fetchImpl, baseUrl, "GET", "/api/bootstrap");
  const identity = (boot.body as { settings?: { gitIdentity?: { name?: string; email?: string } } } | null)
    ?.settings?.gitIdentity;
  if (!boot.ok || !identity) {
    log("could not read the current one — leaving it alone");
    return "skipped";
  }
  if (identity.name || identity.email) {
    log("already set — leaving it alone");
    return "already-set";
  }
  const res = await api(fetchImpl, baseUrl, "POST", "/api/settings/git-identity", SEED_IDENTITY);
  if (!res.ok) {
    log(`could not set it — ${res.body?.error ?? `HTTP ${res.status}`}`);
    return "skipped";
  }
  log(`set to ${SEED_IDENTITY.name}`);
  return "seeded";
}
