import type { FastifyInstance } from "fastify";
import { requestRestart, requestUpdate } from "./services/updates.js";
import { applyReleaseChannel } from "./services/settings-apply.js";
import {
  checkUpdatesAndRecord,
  dismissUpdateNotice,
  updateNoticeDeps,
  type UpdateNoticeSource,
} from "./services/update-notice.js";
import { readChannelOutcome } from "./release-channel.js";
import { ServiceError } from "./services/types.js";
import { getErrorMessage } from "./validation.js";

export async function registerUpdateRoutes(app: FastifyInstance, deps: UpdateNoticeSource): Promise<void> {
  app.post("/api/updates/check", async (_request, reply) => {
    try {
      // Records the day's check and refreshes the banner, so a manual check and
      // the daily one are the same act (docs/304).
      return await checkUpdatesAndRecord(updateNoticeDeps(deps));
    } catch (err) {
      if (err instanceof ServiceError) {
        reply.code(err.statusCode).send({ error: err.message });
        return;
      }
      reply.code(500).send({ error: `Failed to check for updates: ${getErrorMessage(err)}` });
    }
  });

  app.post("/api/updates/dismiss", async (_request, reply) => {
    try {
      return { notice: dismissUpdateNotice(updateNoticeDeps(deps)) };
    } catch (err) {
      reply.code(500).send({ error: `Failed to dismiss update notice: ${getErrorMessage(err)}` });
    }
  });

  // The settings dialog reads this through the path in the `advanced.releaseChannel`
  // declaration, so no client code names it. An unreadable file is an error: the default is a real
  // channel, so answering it could tell a `stable` install it is on `edge`.
  app.get("/api/updates/channel", async (_request, reply) => {
    const read = await readChannelOutcome();
    if (!read.ok) {
      reply.code(500).send({ error: `Failed to read the release channel: ${getErrorMessage(read.error)}` });
      return;
    }
    return { channel: read.channel };
  });

  app.post<{ Body: { channel?: unknown } }>("/api/updates/channel", async (request, reply) => {
    const channel = request.body?.channel;
    if (channel !== "stable" && channel !== "edge") {
      reply.code(400).send({ error: "channel must be 'stable' or 'edge'" });
      return;
    }
    try {
      const { status, outcome, checkError } = await applyReleaseChannel(deps, channel);
      if (outcome.status !== "applied") {
        reply.code(500).send({ error: outcome.detail ?? "Failed to set channel", outcome });
        return;
      }
      // The channel is stored by now, and the settings writer reads the status code as "did the
      // write land". So a check that could not run is reported in the body, not as an error:
      // "saved" has to mean saved (docs/308-data-driven-settings plan.md, slice 2).
      if (!status) {
        return { channel, checkError: getErrorMessage(checkError ?? "the check did not run") };
      }
      return status;
    } catch (err) {
      if (err instanceof ServiceError) {
        reply.code(err.statusCode).send({ error: err.message });
        return;
      }
      reply.code(500).send({ error: `Failed to set channel: ${getErrorMessage(err)}` });
    }
  });

  app.post("/api/updates/apply", async (_request, reply) => {
    try {
      await requestUpdate();
      return { status: "update_requested" };
    } catch (err) {
      if (err instanceof ServiceError) {
        reply.code(err.statusCode).send({ error: err.message });
        return;
      }
      reply.code(500).send({ error: `Failed to apply update: ${getErrorMessage(err)}` });
    }
  });

  app.post("/api/updates/restart", async (_request, reply) => {
    try {
      await requestRestart();
      return { status: "restart_requested" };
    } catch (err) {
      if (err instanceof ServiceError) {
        reply.code(err.statusCode).send({ error: err.message });
        return;
      }
      reply.code(500).send({ error: `Failed to request restart: ${getErrorMessage(err)}` });
    }
  });
}
