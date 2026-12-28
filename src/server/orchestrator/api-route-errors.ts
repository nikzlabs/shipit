import type { FastifyReply } from "fastify";
import { ServiceError } from "./services/types.js";
import { getErrorMessage } from "../shared/utils.js";

/** A ServiceError answers with its own status and text; anything else is a 500 that starts with `fallback`. */
export function sendServiceError(reply: FastifyReply, err: unknown, fallback: string): void {
  if (err instanceof ServiceError) {
    reply.code(err.statusCode).send({ error: err.message });
    return;
  }
  reply.code(500).send({ error: `${fallback}: ${getErrorMessage(err)}` });
}
