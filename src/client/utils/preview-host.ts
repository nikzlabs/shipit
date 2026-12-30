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
 * ShipIt's address on the preview's own site, or `null` when the pane can keep cookies as it is.
 * On a plain http `*.ts.net` page the sslip preview is a frame of another site, which gets only
 * `SameSite=None; Secure` cookies, and http refuses those (nikzlabs/shipit#3709).
 */
export function cookieSafeShipitUrl(pageHref: string, previewHost: string): string | null {
  const url = new URL(pageHref);
  if (url.protocol !== "http:" || !url.hostname.endsWith(".ts.net")) return null;
  if (!previewHost.split(":")[0].endsWith(".sslip.io")) return null;
  return `http://${previewHost}${url.pathname}${url.search}${url.hash}`;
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
