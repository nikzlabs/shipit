import { afterEach, describe, expect, it, vi } from "vitest";
import { cookieSafeShipitUrl, resolvePreviewHost, suggestWildcardHost } from "./preview-host.js";

// jsdom defaults window.location.protocol to "http:".
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("resolvePreviewHost (docs/216)", () => {
  it("returns the app host unchanged for a Cloudflare custom domain", () => {

    expect(resolvePreviewHost("shipit.example.com", "100-64-1-2.sslip.io")).toEqual({
      host: "shipit.example.com",
      protocol: "http:",
    });
  });

  it("returns the app host unchanged when browsing sslip.io directly", () => {

    expect(resolvePreviewHost("100-64-1-2.sslip.io", "100-64-1-2.sslip.io")).toEqual({
      host: "100-64-1-2.sslip.io",
      protocol: "http:",
    });
  });

  it("overrides to the sslip host (forced http:) when browsing a MagicDNS .ts.net host", () => {
    expect(resolvePreviewHost("node.tailnet.ts.net", "100-64-1-2.sslip.io")).toEqual({
      host: "100-64-1-2.sslip.io",
      protocol: "http:",
    });
  });

  it("matches .ts.net case-insensitively and strips the port before the suffix check", () => {
    expect(resolvePreviewHost("Node.Tailnet.TS.NET:8443", "100-64-1-2.sslip.io")).toEqual({
      host: "100-64-1-2.sslip.io",
      protocol: "http:",
    });
  });

  it("does not override a .ts.net host when no sslip host is advertised (fallback)", () => {

    expect(resolvePreviewHost("node.tailnet.ts.net", null)).toEqual({
      host: "node.tailnet.ts.net",
      protocol: "http:",
    });
  });

  it("leaves localhost dev untouched", () => {
    expect(resolvePreviewHost("localhost:3000", null)).toEqual({
      host: "localhost:3000",
      protocol: "http:",
    });
  });

  it("VITE_API_HOST takes precedence over the tailnet override", () => {
    vi.stubEnv("VITE_API_HOST", "localhost:3001");
    expect(resolvePreviewHost("node.tailnet.ts.net", "100-64-1-2.sslip.io")).toEqual({
      host: "localhost:3001",
      protocol: "http:",
    });
  });
});

describe("suggestWildcardHost (docs/254-local-bind-and-tailnet-access req 8)", () => {
  it("suggests the dashed sslip.io form for a Tailscale address", () => {

    expect(suggestWildcardHost("100.83.12.47:4123")).toBe("100-83-12-47.sslip.io:4123");
  });

  it("suggests the dashed form for a LAN address, preserving the port", () => {
    expect(suggestWildcardHost("192.168.1.5:3000")).toBe("192-168-1-5.sslip.io:3000");
  });

  it("omits the port suffix when the host carries none", () => {
    expect(suggestWildcardHost("100.83.12.47")).toBe("100-83-12-47.sslip.io");
  });

  it("suggests nothing for loopback, which already works as localhost", () => {

    expect(suggestWildcardHost("127.0.0.1:4123")).toBeNull();
  });

  it("suggests nothing for a host that already works", () => {
    expect(suggestWildcardHost("shipit.example.com")).toBeNull();
    expect(suggestWildcardHost("localhost:4123")).toBeNull();
  });

  it("suggests nothing for IPv6 literals, which have no one-step fix", () => {

    expect(suggestWildcardHost("[2001:db8::1]:4123")).toBeNull();
    expect(suggestWildcardHost("[::1]:4123")).toBeNull();
  });

  it("rejects dotted-quad lookalikes rather than emitting a bogus host", () => {

    expect(suggestWildcardHost("999.1.1.1:4123")).toBeNull();
  });
});

describe("cookieSafeShipitUrl (nikzlabs/shipit#3709)", () => {
  const SSLIP = "100-64-1-2.sslip.io:4123";

  it("keeps the page's place at the preview's own address", () => {
    expect(cookieSafeShipitUrl("http://node.tailnet.ts.net:4123/session/abc?tab=docs#top", SSLIP))
      .toBe("http://100-64-1-2.sslip.io:4123/session/abc?tab=docs#top");
  });

  it.each([
    ["ShipIt is open at the sslip address", "http://100-64-1-2.sslip.io:4123/", SSLIP],
    ["the preview is under the MagicDNS name", "http://node.tailnet.ts.net/", "node.tailnet.ts.net"],
    ["ShipIt is open over https", "https://shipit.example.com/", "shipit.example.com"],
    ["ShipIt is open on localhost", "http://localhost:4123/", "localhost:4123"],
  ])("is null when %s", (_name, page, host) => {
    expect(cookieSafeShipitUrl(page, host)).toBeNull();
  });
});
