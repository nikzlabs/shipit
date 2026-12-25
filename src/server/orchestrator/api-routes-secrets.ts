import type { FastifyInstance } from "fastify";
import type { SecretStore } from "./secret-store.js";
import type { SessionManager } from "./sessions.js";
import type { ServiceManager } from "./service-manager.js";
import { getErrorMessage } from "./validation.js";
import { envValueRefusal } from "./secret-resolver.js";

function isRenameList(value: unknown): value is { from: string; to: string }[] {
  return Array.isArray(value) && value.every((entry: unknown) => {
    const { from, to } = (entry ?? {}) as { from?: unknown; to?: unknown };
    return typeof from === "string" && from !== "" && typeof to === "string" && to !== "";
  });
}

export interface SecretsDeps {
  secretStore: SecretStore;
  sessionManager: SessionManager;
  serviceManagers: Map<string, ServiceManager>;
}

export async function registerSecretsRoutes(
  app: FastifyInstance,
  deps: SecretsDeps,
): Promise<void> {
  const { secretStore, sessionManager, serviceManagers } = deps;

  // Return names only; existing secret values must not reach the browser.
  app.get<{ Querystring: { repoUrl?: string } }>(
    "/api/secrets",
    async (request, reply) => {
      const repoUrl = request.query.repoUrl;
      if (!repoUrl || typeof repoUrl !== "string") {
        return reply.code(400).send({ error: "repoUrl query parameter is required" });
      }
      const keys = secretStore.loadSecretNames(repoUrl);
      return { keys };
    },
  );

  app.put<{ Body: {
    repoUrl: string;
    set?: Record<string, string>;
    keep?: string[];
    rename?: { from: string; to: string }[];
    /** The names the sender believes are stored; the save is refused when they differ. */
    known?: string[];
  } }>(
    "/api/secrets",
    async (request, reply) => {
      const { repoUrl, set, keep, rename = [], known } = request.body ?? {};
      if (!repoUrl || typeof repoUrl !== "string") {
        return reply.code(400).send({ error: "repoUrl is required" });
      }
      if (set !== undefined && (typeof set !== "object" || set === null)) {
        return reply.code(400).send({ error: "set must be an object" });
      }
      if (keep !== undefined && !Array.isArray(keep)) {
        return reply.code(400).send({ error: "keep must be an array" });
      }
      if (known !== undefined && !Array.isArray(known)) {
        return reply.code(400).send({ error: "known must be an array" });
      }
      if (!isRenameList(rename)) {
        return reply.code(400).send({ error: "rename must be an array of { from, to } names" });
      }

      for (const [key, value] of Object.entries(set ?? {})) {
        if (typeof key !== "string" || typeof value !== "string") {
          return reply.code(400).send({ error: "All secret keys and values must be strings" });
        }
        // Refuse here: storing an unpaired surrogate would silently turn it into U+FFFD.
        const refusal = envValueRefusal(value);
        if (refusal) {
          return reply.code(400).send({ error: `Secret "${key}" was not saved: its value ${refusal}.` });
        }
      }
      for (const key of keep ?? []) {
        if (typeof key !== "string") {
          return reply.code(400).send({ error: "All keep entries must be strings" });
        }
      }

      const existing = secretStore.loadSecrets(repoUrl);
      const secrets: Record<string, string> = {};
      const expected = [...(known ?? []), ...(keep ?? []), ...rename.map((r) => r.from)];
      const changed = expected.find((key) => !Object.hasOwn(existing, key))
        ?? (known && Object.keys(existing).find((key) => !known.includes(key)));
      if (changed !== undefined) {
        return reply.code(400).send({
          error: `"${changed}" was added, renamed or deleted since this list was loaded. Close this dialog, open it again and retry.`,
        });
      }
      for (const key of keep ?? []) secrets[key] = existing[key];
      const claimed = new Set([...(keep ?? []), ...Object.keys(set ?? {})]);
      for (const { from, to } of rename) {
        if (claimed.has(to)) {
          return reply.code(400).send({ error: `"${to}" is the name of more than one secret.` });
        }
        claimed.add(to);
        secrets[to] = existing[from];
      }
      for (const [key, value] of Object.entries(set ?? {})) {
        secrets[key] = value;
      }

      secretStore.saveSecrets(repoUrl, secrets);

      const sessions = sessionManager.findAllByRemoteUrl(repoUrl);
      for (const session of sessions) {
        const mgr = serviceManagers.get(session.id);
        if (!mgr) continue;
        mgr.refreshSecrets().catch((err: unknown) => {
          console.warn(
            `[secrets] refresh failed for session ${session.id}:`,
            getErrorMessage(err),
          );
        });
      }

      return { saved: true };
    },
  );
}
