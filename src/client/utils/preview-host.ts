export function suggestWildcardHost(locationHost: string): string | null {
  const [hostname, port] = locationHost.includes(":")
    ? (locationHost.split(":") as [string, string])
    : [locationHost, ""];
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return null;
  if (hostname.split(".").some((o) => Number(o) > 255)) return null;

  if (hostname.startsWith("127.")) return null;
  return `${hostname.replace(/\./g, "-")}.sslip.io${port ? `:${port}` : ""}`;
}

/**
 * Host for preview subdomains (docs/216-tailnet-magicdns-preview-host). On a `*.ts.net` page
 * with an advertised sslip host, use that host over `http:`, because it has no wildcard
 * certificate. `VITE_API_HOST` is a dev-only override and must stay unset in production.
 */
export function resolvePreviewHost(
  locationHost: string,
  tailnetPreviewHost: string | null | undefined,
): { host: string; protocol: string } {
  const viteHost = import.meta.env.VITE_API_HOST as string | undefined;
  if (viteHost) {
    return { host: viteHost, protocol: window.location.protocol };
  }
  const hostname = locationHost.split(":")[0].toLowerCase();
  if (tailnetPreviewHost && hostname.endsWith(".ts.net")) {
    return { host: tailnetPreviewHost, protocol: "http:" };
  }
  return { host: locationHost, protocol: window.location.protocol };
}
