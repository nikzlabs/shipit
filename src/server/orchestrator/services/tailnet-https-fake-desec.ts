import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Stand-in for the parts of deSEC's API that deployment/vps/tailnet-https.sh and lego use, with
 * deSEC's own rules for tokens: any token reads, each write is checked per record, the default
 * policy must be the first one, and only a token with `manage` reaches /auth/tokens/.
 */

interface Policy { domain: string | null; subname: string | null; type: string | null; perm_write: boolean }
interface Token { id: string; name: string; token: string; manage: boolean; policies: Policy[] }
interface RRset { subname: string; type: string; ttl: number; records: string[] }

export interface FakeDesec {
  handler: http.RequestListener;
  zones: Map<string, RRset[]>;
  tokens: Token[];
  records(name: string, type: string): string[];
}

export const FULL_TOKEN = "full-account-token";
const MINIMUM_TTL = 900;

export function createFakeDesec(zones: string[]): FakeDesec {
  const state = new Map<string, RRset[]>();
  const addZone = (name: string) => state.set(name, [
    { subname: "", type: "NS", ttl: 3600, records: ["ns1.desec.io.", "ns2.desec.org."] },
  ]);
  for (const zone of zones) addZone(zone);
  const tokens: Token[] = [{ id: "owner", name: "owner", token: FULL_TOKEN, manage: true, policies: [] }];
  let counter = 0;
  let writes: number[] = [];

  const mayWrite = (token: Token, domain: string, set: { subname: string; type: string }) => {
    if (token.policies.length === 0) return true;
    const ranked = [...token.policies]
      .filter((p) => (p.domain === null || p.domain === domain)
        && (p.subname === null || p.subname === set.subname)
        && (p.type === null || p.type === set.type))
      .sort((a, b) => weight(b) - weight(a));
    return ranked[0]?.perm_write ?? false;
  };
  const weight = (p: Policy) =>
    (p.domain === null ? 0 : 4) + (p.subname === null ? 0 : 2) + (p.type === null ? 0 : 1);

  const store = (sets: RRset[], next: RRset) => {
    const at = sets.findIndex((s) => s.subname === next.subname && s.type === next.type);
    if (at >= 0) sets.splice(at, 1);
    if (next.records.length > 0) sets.push(next);
  };
  const show = (domain: string, set: RRset) =>
    ({ ...set, domain, name: `${set.subname ? `${set.subname}.` : ""}${domain}.` });

  const respond = (method: string, url: URL, auth: string | undefined, raw: string): [number, unknown] => {
    const token = tokens.find((t) => `Token ${t.token}` === auth);
    if (!token) return [401, { detail: "Invalid token." }];
    const body = raw ? JSON.parse(raw) as unknown : undefined;
    const path = url.pathname.replace("/api/v1", "");

    if (path.startsWith("/auth/tokens/")) {
      if (!token.manage) return [403, { detail: "You do not have permission to perform this action." }];
      const [id, sub] = path.slice("/auth/tokens/".length).split("/");
      if (!id && method === "GET") return [200, tokens.map((t) => ({ id: t.id, name: t.name }))];
      if (!id && method === "POST") {
        const wanted = body as { name: string; auto_policy?: boolean };
        if (wanted.name.length > 64) {
          return [400, { name: ["Ensure this field has no more than 64 characters."] }];
        }
        counter += 1;
        const made: Token = {
          id: `id-${counter}`, name: wanted.name, token: `limited-${counter}`, manage: false,
          policies: wanted.auto_policy ? [{ domain: null, subname: null, type: null, perm_write: false }] : [],
        };
        tokens.push(made);
        return [201, { id: made.id, name: made.name, token: made.token }];
      }
      if (method === "DELETE") {
        const at = tokens.findIndex((t) => t.id === id);
        if (at >= 0) tokens.splice(at, 1);
        return [204, undefined];
      }
      if (sub === "policies" && method === "POST") {
        const target = tokens.find((t) => t.id === id);
        const policy = body as Policy;
        const isDefault = policy.domain === null && policy.subname === null && policy.type === null;
        if (!target) return [404, { detail: "Not found." }];
        if (target.policies.length === 0 && !isDefault) {
          return [400, { non_field_errors: ["Policy precedence: The first policy must be the default policy."] }];
        }
        target.policies.push(policy);
        return [201, policy];
      }
    }

    if (path === "/domains/" && method === "GET") {
      const qname = url.searchParams.get("owns_qname") ?? "";
      const zone = [...state.keys()]
        .filter((z) => qname === z || qname.endsWith(`.${z}`)).sort((a, b) => b.length - a.length)[0];
      return [200, zone ? [{ name: zone, minimum_ttl: MINIMUM_TTL }] : []];
    }
    if (path === "/domains/" && method === "POST") {
      const { name } = body as { name: string };
      if (token.policies.length > 0) return [403, { detail: "Insufficient token permissions." }];
      if (name.endsWith(".dedyn.io")) {
        return [400, { name: ["Domain registration under dedyn.io is currently suspended."] }];
      }
      addZone(name);
      return [201, { name, minimum_ttl: MINIMUM_TTL }];
    }

    const [, , domain, kind, subname, type] = path.split("/");
    const sets = domain ? state.get(domain) : undefined;
    if (!domain || !sets) return [404, { detail: "Not found." }];
    if (!kind) return [200, { name: domain, minimum_ttl: MINIMUM_TTL, keys: [{ ds: ["6006 13 2 f34b75"] }] }];

    if (subname && type) {
      const key = subname === "@" ? "" : decodeURIComponent(subname);
      const found = sets.find((s) => s.subname === key && s.type === type);
      if (!found) return [404, { detail: "Not found." }];
      if (method === "GET") return [200, show(domain, found)];
      if (!mayWrite(token, domain, found)) return [403, { detail: "Insufficient token permissions." }];
      const next = { ...found, ...(body as Partial<RRset> | undefined) };
      store(sets, method === "DELETE" ? { ...found, records: [] } : next);
      return next.records.length > 0 ? [200, show(domain, next)] : [204, undefined];
    }
    if (method === "GET") {
      return [200, sets
        .filter((s) => (!url.searchParams.has("subname") || s.subname === url.searchParams.get("subname"))
          && (!url.searchParams.has("type") || s.type === url.searchParams.get("type")))
        .map((s) => show(domain, s))];
    }
    writes = writes.filter((at) => at > Date.now() - 1000);
    if (writes.length >= 2) return [429, { detail: "Request was throttled." }];
    writes.push(Date.now());
    const wanted = (Array.isArray(body) ? body : [body]) as RRset[];
    if (wanted.some((s) => !mayWrite(token, domain, s))) {
      return [403, { detail: "Insufficient token permissions." }];
    }
    if (wanted.some((s) => s.ttl < MINIMUM_TTL)) {
      return [400, { ttl: ["Ensure this value is greater than or equal to 900."] }];
    }
    for (const set of wanted) store(sets, set);
    return [method === "POST" ? 201 : 200, Array.isArray(body) ? wanted : wanted[0]];
  };

  return {
    zones: state,
    tokens,
    records: (name, type) => {
      for (const [zone, sets] of state) {
        if (name !== zone && !name.endsWith(`.${zone}`)) continue;
        const sub = name === zone ? "" : name.slice(0, -(zone.length + 1));
        return sets.find((s) => s.subname === sub && s.type === type)?.records ?? [];
      }
      return [];
    },
    handler: (req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
      req.on("end", () => {
        const [status, body] = respond(
          req.method ?? "GET", new URL(req.url ?? "/", "http://desec"), req.headers.authorization, raw,
        );
        res.writeHead(status, {
          "Content-Type": "application/json", ...(status === 429 ? { "Retry-After": "1" } : {}),
        });
        res.end(body === undefined ? "" : JSON.stringify(body));
      });
    },
  };
}

export async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return (server.address() as AddressInfo).port;
}
