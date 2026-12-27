export const NOTION_MCP = "https://mcp.notion.com/mcp";

export function fakeNotionDiscovery(opts: {
  noChallenge?: boolean;
  authServers?: string[];
  asMeta?: Record<string, unknown>;
  rfc8414Status?: number;
} = {}): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const asMeta = JSON.stringify(opts.asMeta ?? {
    issuer: "https://mcp.notion.com",
    authorization_endpoint: "https://mcp.notion.com/authorize",
    token_endpoint: "https://mcp.notion.com/token",
    registration_endpoint: "https://mcp.notion.com/register",
    code_challenge_methods_supported: ["plain", "S256"],
  });
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    urls.push(url);
    if (url === NOTION_MCP && init?.method === "POST") {
      if (opts.noChallenge) return new Response("ok", { status: 200 });
      return new Response("unauthorized", {
        status: 401,
        headers: {
          "WWW-Authenticate":
            'Bearer realm="OAuth", resource_metadata="https://mcp.notion.com/.well-known/oauth-protected-resource/mcp", error="invalid_token"',
        },
      });
    }
    if (url === "https://mcp.notion.com/.well-known/oauth-protected-resource/mcp") {
      return new Response(
        JSON.stringify({
          resource: "https://mcp.notion.com",
          authorization_servers: opts.authServers ?? ["https://mcp.notion.com"],
        }),
        { status: 200 },
      );
    }
    if (url === "https://mcp.notion.com/.well-known/oauth-authorization-server") {
      return opts.rfc8414Status
        ? new Response("not found", { status: opts.rfc8414Status })
        : new Response(asMeta, { status: 200 });
    }
    if (url === "https://mcp.notion.com/.well-known/openid-configuration") {
      return new Response(asMeta, { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  };
  return { fetchImpl, urls };
}
