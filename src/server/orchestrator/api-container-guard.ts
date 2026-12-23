// Unknown IPs are trusted as browser/host callers. Register networks for untrusted
// containers before they start; registering individual IPs afterward leaves a gap.

import os from "node:os";
import type { FastifyInstance } from "fastify";
import { parsePreviewSubdomain } from "./preview-proxy.js";
import {
  isEgressDecisionPath,
  presentedEgressDecisionToken,
  verifyEgressDecisionToken,
} from "./egress-decision-auth.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Allows the owning session's agent container, subject to the global deny list. */
    containerAccessible?: boolean;
  }

  interface FastifyInstance {
    containerAccessibleRoutes: Set<string>;
  }
}

const HARD_DENY_PREFIXES = [
  "/api/secrets",
  "/api/mcp-servers",
  "/api/provider-accounts",
  "/api/credential-routes",
  "/api/trackers",
  "/api/updates",
  // docs/305 — the SSH registry. Its reads are public projections, but a
  // container has no business editing destinations or reading the list.
  "/api/ssh-hosts",
] as const;

export function isHardDeniedGlobal(pathname: string): boolean {
  return HARD_DENY_PREFIXES.some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );
}

// Use the socket peer; a container can forge X-Forwarded-For.
export function normalizeRemoteIp(remoteAddress: string | undefined): string | null {
  if (!remoteAddress) return null;
  return remoteAddress.replace(/^::ffff:/, "");
}

// planning#668: an orchestrator-side git on a session tree runs repo-controlled
// hooks/filters/fsmonitor/helpers as a child in the orchestrator's OWN network
// namespace, so loopback and the orchestrator's own addresses reach the API. A
// legitimate caller never sources from them: the browser arrives through the
// published port (translated to a host/gateway address) and a session worker
// from its own container IP.
export function isLoopbackAddress(ip: string): boolean {
  return ip === "::1" || ip.startsWith("127.");
}

// Read FRESH from the process's own netns (the orchestrator's), never cached: the
// orchestrator joins session networks at runtime (service-manager-setup.ts), so a
// snapshot would miss the addresses it gains and reopen the bridge-IP pivot. It is
// a local syscall, and the git child shares this exact namespace, so these are
// precisely the addresses it could aim at. Loopback is handled separately.
export function orchestratorOwnAddresses(): string[] {
  const out: string[] = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs ?? []) out.push(addr.address);
  }
  return out;
}

/** Who refuses each range. Docker reuses ranges, so two owners can name the same one for a moment. */
const untrustedCidrs = new Map<string, Set<string>>();

export function registerUntrustedContainerNetwork(cidr: string, owner = "permanent"): boolean {
  if (!parseCidr(cidr)) return false;
  untrustedCidrs.set(cidr, (untrustedCidrs.get(cidr) ?? new Set()).add(owner));
  return true;
}

/** For a range whose containers are gone: Docker can give it to a network the browser arrives through. */
export function unregisterUntrustedContainerNetwork(cidr: string, owner: string): void {
  const owners = untrustedCidrs.get(cidr);
  owners?.delete(owner);
  if (owners?.size === 0) untrustedCidrs.delete(cidr);
}

export function clearUntrustedContainerNetworks(): void {
  untrustedCidrs.clear();
}

export function isUntrustedContainerIp(ip: string): boolean {
  const addr = ipv4ToInt(ip);
  if (addr === null) return false;
  for (const cidr of untrustedCidrs.keys()) {
    const parsed = parseCidr(cidr);
    if (parsed && (addr & parsed.mask) === (parsed.base & parsed.mask)) return true;
  }
  return false;
}

function parseCidr(cidr: string): { base: number; mask: number } | null {
  const [addr, bitsRaw] = cidr.split("/");
  const base = addr ? ipv4ToInt(addr) : null;
  const bits = Number.parseInt(bitsRaw ?? "", 10);
  if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;
  // JS masks shift counts to five bits; /0 needs an explicit zero mask.
  const mask = bits === 0 ? 0 : (-1 << (32 - bits)) >>> 0;
  return { base, mask };
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = (value * 256) + n;
  }
  return value >>> 0;
}

function sessionSegment(pathname: string): string | null {
  const parts = pathname.split("/");
  if (parts[1] === "api" && parts[2] === "sessions" && parts[3]) {
    return decodeURIComponent(parts[3]);
  }
  return null;
}

export interface ContainerGuardDeps {
  containerManager?: {
    getSessionByContainerIp(ip: string): { sessionId: string } | undefined;
    getSessionByAnyContainerIp?(ip: string): Promise<{ sessionId: string; uncertain?: true } | undefined>;
    isLikelySessionContainerIp?(ip: string): boolean;
  };
  /**
   * Skip the own-container denial (planning#668 req 16). Set only where ShipIt's
   * own UI legitimately calls the API over the orchestrator's loopback — the
   * single-container dev stack and local/test mode — never on a real deployment.
   */
  trustOwnContainerLoopback?: boolean;
  /** Test seam for the orchestrator's own-netns addresses; defaults to a live read. */
  ownAddresses?: () => string[];
}

const NOT_FOR_CONTAINERS = "This endpoint is not available to session containers.";
const UNVERIFIED_CONTAINER = "Container origin could not be verified.";

/** `user` is every address ShipIt does not know: the browser, direct or through a forwarder. */
type Caller =
  | { kind: "user" }
  | { kind: "agent" | "service"; sessionId: string; uncertain?: true }
  | { kind: "refused"; error: string };

function createCallerCheck(
  deps: ContainerGuardDeps,
): (remoteAddress: string | undefined) => Promise<Caller> {
  const { containerManager } = deps;
  const ownAddresses = deps.ownAddresses ?? orchestratorOwnAddresses;

  // planning#668 req 16: refuse a request from inside the orchestrator's own netns
  // — a git subprocess running repo-controlled hooks/filters/config. Read the
  // address set fresh each time, since the orchestrator joins session networks at
  // runtime. A real caller never sources from the orchestrator itself.
  const isOrchestratorOwnAddress = (ip: string): boolean => {
    if (isLoopbackAddress(ip)) return true;
    for (const addr of ownAddresses()) {
      if (normalizeRemoteIp(addr) === ip) return true;
    }
    return false;
  };

  return async (remoteAddress) => {
    const ip = normalizeRemoteIp(remoteAddress);
    // A peer that resets after it sends has no address, and its request still arrives.
    if (!ip) return { kind: "refused", error: "Request origin could not be verified." };

    if (isUntrustedContainerIp(ip)) return { kind: "refused", error: NOT_FOR_CONTAINERS };

    if (!deps.trustOwnContainerLoopback && isOrchestratorOwnAddress(ip)) {
      return { kind: "refused", error: "This endpoint is not available to the orchestrator's own processes." };
    }

    if (!containerManager) return { kind: "user" };

    try {
      const agent = containerManager.getSessionByContainerIp(ip);
      if (agent) return { kind: "agent", sessionId: agent.sessionId };
      const service = await containerManager.getSessionByAnyContainerIp?.(ip);
      if (service) return { kind: "service", ...service };
    } catch {
      if (containerManager.isLikelySessionContainerIp?.(ip)) {
        return { kind: "refused", error: UNVERIFIED_CONTAINER };
      }
    }
    return { kind: "user" };
  };
}

function previewRefusal(caller: Caller, previewSessionId: string): string | undefined {
  if (caller.kind === "user") return undefined;
  if (caller.kind === "refused") return caller.error;
  if (caller.uncertain) return UNVERIFIED_CONTAINER;
  return caller.sessionId.toLowerCase() === previewSessionId.toLowerCase() ? undefined : NOT_FOR_CONTAINERS;
}

/** Why a caller may not open a session's preview, or undefined when it may. For upgrades, which no Fastify hook sees. */
export function createPreviewCallerCheck(
  deps: ContainerGuardDeps,
): (remoteAddress: string | undefined, previewSessionId: string) => Promise<string | undefined> {
  const identifyCaller = createCallerCheck(deps);
  return async (remoteAddress, previewSessionId) =>
    previewRefusal(await identifyCaller(remoteAddress), previewSessionId);
}

// Register before domain routes so onRoute observes every opt-in.
export function registerContainerOriginGuard(
  app: FastifyInstance,
  deps: ContainerGuardDeps,
): void {
  const containerAccessibleRoutes = new Set<string>();
  app.decorate("containerAccessibleRoutes", containerAccessibleRoutes);

  app.addHook("onRoute", (routeOptions) => {
    if (!routeOptions.config?.containerAccessible) return;
    const methods = Array.isArray(routeOptions.method)
      ? routeOptions.method
      : [routeOptions.method];
    for (const method of methods) {
      if (method === "HEAD") continue;
      containerAccessibleRoutes.add(`${method} ${routeOptions.url}`);
    }
  });

  const identifyCaller = createCallerCheck(deps);

  app.addHook("onRequest", async (request, reply) => {
    const caller = await identifyCaller(request.socket.remoteAddress);
    if (caller.kind === "refused") return reply.code(403).send({ error: caller.error });
    if (caller.kind === "user") return;

    const pathname = (request.url ?? "/").split("?")[0];

    // Safe only while the preview proxy hijacks every matching host before API routing.
    const preview = parsePreviewSubdomain(request.headers.host);
    if (preview) {
      const refusal = previewRefusal(caller, preview.sessionId);
      return refusal === undefined ? undefined : reply.code(403).send({ error: refusal });
    }

    // The egress sidecar shares the service's IP; require its session-scoped secret.
    if (caller.kind === "service") {
      if (isEgressDecisionPath(pathname)) {
        const token = presentedEgressDecisionToken(request.headers);
        const scoped = new URLSearchParams((request.url ?? "").split("?")[1] ?? "").get("session");
        if (token && scoped === caller.sessionId
          && await verifyEgressDecisionToken(caller.sessionId, token)) {
          return;
        }
      }
      return reply
        .code(403)
        .send({ error: NOT_FOR_CONTAINERS });
    }

    if (isHardDeniedGlobal(pathname)) {
      return reply
        .code(403)
        .send({ error: NOT_FOR_CONTAINERS });
    }

    if (request.routeOptions?.config?.containerAccessible !== true) {
      return reply
        .code(403)
        .send({ error: NOT_FOR_CONTAINERS });
    }

    const scoped =
      sessionSegment(pathname) ??
      new URLSearchParams((request.url ?? "").split("?")[1] ?? "").get("session");
    if (scoped !== caller.sessionId) {
      return reply
        .code(403)
        .send({ error: "Session containers may only act on their own session." });
    }
  });
}
