import type { FastifyReply } from "fastify";
import { ServiceError } from "./services/types.js";
import { getErrorMessage } from "../shared/utils.js";

export function sendServiceError(reply: FastifyReply, err: unknown, fallback: string): void {
  if (err instanceof ServiceError) {
    reply.code(err.statusCode).send({ error: err.message });
    return;
  }
  reply.code(500).send({ error: `${fallback}: ${getErrorMessage(err)}` });
}
