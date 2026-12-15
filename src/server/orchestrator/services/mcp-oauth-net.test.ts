import { describe, expect, it } from "vitest";
import type { LookupAddress } from "node:dns";
import { createOAuthFetch, createPublicLookup, isPublicAddress, readJsonObject, requirePublicHttpsUrl } from "./mcp-oauth-net.js";

describe("isPublicAddress", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.17.0.1", "192.168.1.1", "169.254.169.254", "100.100.0.1", "0.0.0.0",
    "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001::1", "not-an-ip",
  ])("refuses %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"])("accepts %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe("requirePublicHttpsUrl", () => {
  it.each([
    "http://mcp.example.com/", "javascript:alert(1)", "https://user:pw@mcp.example.com/", "https://127.0.0.1/",
    "https://2130706433/", "https://[::1]/", "https://mcp.example.com/#x", "nonsense",
  ])("refuses %s", (url) => {
    expect(() => requirePublicHttpsUrl(url, "URL")).toThrow();
  });
});

describe("the guarded lookup", () => {
  const resolve = (addresses: LookupAddress[], all: boolean) =>
    new Promise<unknown>((done, fail) => {
      createPublicLookup((_host, cb) => cb(null, addresses))("host.example", { all }, (err, address) => {
        if (err) fail(err);
        else done(address);
      });
    });

  it("gives the checked addresses to the connection", async () => {
    expect(await resolve([{ address: "1.1.1.1", family: 4 }], false)).toBe("1.1.1.1");
    expect(await resolve([{ address: "1.1.1.1", family: 4 }], true)).toEqual([{ address: "1.1.1.1", family: 4 }]);
  });

  it("refuses a host with one private answer among public ones", async () => {
    await expect(resolve([{ address: "1.1.1.1", family: 4 }, { address: "10.0.0.5", family: 4 }], true))
      .rejects.toThrow(/not on the public internet/);
  });

  it("is what the fetch connects through", async () => {
    const guarded = createOAuthFetch(createPublicLookup((_host, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }])));
    await expect(guarded("https://rebinding.example/")).rejects.toThrow(/not on the public internet/);
    await expect(guarded("https://169.254.169.254/latest")).rejects.toThrow(/not on the public internet/);
    await expect(guarded("http://mcp.example.com/")).rejects.toThrow(/https/);
  });
});

describe("readJsonObject", () => {
  it("refuses a body larger than an OAuth document, and one that is not an object", async () => {
    expect(await readJsonObject(new Response(JSON.stringify({ pad: "x".repeat(300_000) })))).toBeNull();
    expect(await readJsonObject(new Response("[1]"))).toBeNull();
    expect(await readJsonObject(new Response('{"a":1}'))).toEqual({ a: 1 });
  });
});
