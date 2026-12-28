import type { FastifyInstance } from "fastify";
import type { IncomingHttpHeaders } from "node:http";

/**
 * docs/358-private-mcp-servers — every request that ShipIt passes on for an agent carries
 * this mark twice, and ShipIt refuses it. A server address that leads back to ShipIt would
 * otherwise give an agent the user's access. Twice, because some proxies drop unknown headers.
 */
export const RELAY_MARK_HEADER = "x-shipit-relay";
export const RELAY_MARK_QUERY = "shipit-relay";
/** On the refusal, so that the relay can name the reason. */
export const RELAY_REFUSED_HEADER = "x-shipit-relay-refused";
export const RELAY_REFUSED = "ShipIt does not accept a request that it passed on for an agent.";

export function isRelayedRequest(rawUrl: string | undefined, headers: IncomingHttpHeaders): boolean {
  if (headers[RELAY_MARK_HEADER] !== undefined) return true;
  const url = rawUrl ?? "";
  const query = url.indexOf("?");
  return query !== -1 && new URLSearchParams(url.slice(query + 1)).has(RELAY_MARK_QUERY);
}

/** Register before every other hook. */
export function registerRelayRefusal(app: FastifyInstance): void {
  app.addHook("onRequest", (request, reply, done) => {
    if (!isRelayedRequest(request.url, request.headers)) {
      done();
      return;
    }
    void reply.code(403).header(RELAY_REFUSED_HEADER, "1").send({ error: RELAY_REFUSED });
  });
}
