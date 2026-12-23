import vm from "node:vm";
import { beforeEach, describe, expect, it } from "vitest";
import { WEBRTC_RELAY_SOURCE, buildWebrtcRelayScript, type WebrtcRelayForPage } from "./bootstrap.js";

const PAGE_HOST = "11111111-1111-1111-1111-111111111111--3000.localhost";
const RELAY: WebrtcRelayForPage = {
  port: 4125, hosts: ["100-64-0-7.sslip.io"], username: "session", credential: "secret",
};

class FakeConnection {
  static generateCertificate = (): string => "certificate";
  config: RTCConfiguration | undefined;
  constructor(config?: RTCConfiguration) { this.config = config; }
  setConfiguration(config?: RTCConfiguration): void { this.config = config; }
  getConfiguration(): RTCConfiguration | undefined { return this.config; }
}

function install(attribute: string | null): void {
  vm.runInNewContext(WEBRTC_RELAY_SOURCE, {
    window: page,
    document: { currentScript: { getAttribute: (name: string) => (name === "data-shipit-webrtc" ? attribute : null) } },
    location: { hostname: PAGE_HOST },
  });
}

type Connection = new (config?: RTCConfiguration) => FakeConnection;
let page: { RTCPeerConnection: Connection };

const relayServer = (hosts: string[]): RTCIceServer => ({
  urls: hosts.flatMap((h) => [`turn:${h}:4125?transport=udp`, `turn:${h}:4125?transport=tcp`]),
  username: "session",
  credential: "secret",
});
const expected = relayServer([PAGE_HOST, "100-64-0-7.sslip.io"]);

describe("preview WebRTC relay script", () => {
  beforeEach(() => {
    // The script patches the prototype, so every test needs a class of its own.
    page = { RTCPeerConnection: class extends FakeConnection {
      override setConfiguration(config?: RTCConfiguration): void { this.config = config; }
    } };
  });

  it("adds the relay under the page's own name and the tailnet name, over UDP and TCP", () => {
    install(JSON.stringify(RELAY));
    expect(new page.RTCPeerConnection().config).toEqual({ iceServers: [expected] });
  });

  it("keeps the app's servers and settings", () => {
    install(JSON.stringify(RELAY));
    const own = { urls: "stun:stun.example.com" };
    const config: RTCConfiguration = { iceServers: [own], bundlePolicy: "max-bundle" };
    expect(new page.RTCPeerConnection(config).config).toEqual({ bundlePolicy: "max-bundle", iceServers: [own, expected] });
    expect(config.iceServers).toEqual([own]);
  });

  it("stays in place when the app sets a new configuration, and once when it hands ours back", () => {
    install(JSON.stringify(RELAY));
    const connection = new page.RTCPeerConnection();
    connection.setConfiguration({ iceServers: [] });
    expect(connection.config?.iceServers).toEqual([expected]);
    connection.setConfiguration(connection.getConfiguration());
    expect(connection.config?.iceServers).toEqual([expected]);
  });

  it("keeps instanceof, subclasses and static members working", () => {
    install(JSON.stringify(RELAY));
    const Wrapped = page.RTCPeerConnection;
    class Own extends Wrapped {}
    const connection = new Own();
    expect(connection).toBeInstanceOf(Own);
    expect(connection).toBeInstanceOf(Wrapped);
    expect(connection.config?.iceServers).toEqual([expected]);
    expect((Wrapped as unknown as typeof FakeConnection).generateCertificate()).toBe("certificate");
  });

  it("changes nothing without usable values", () => {
    const before = page.RTCPeerConnection;
    install(null);
    install("not json");
    expect(page.RTCPeerConnection).toBe(before);
  });

  it("carries the values in the attribute, escaped, and leaves the body constant", () => {
    const html = buildWebrtcRelayScript({ ...RELAY, credential: '"><script>' });
    const [, attribute, body] = /^<script data-shipit-webrtc="([^"<]*)">([\s\S]*)<\/script>$/.exec(html)!;
    expect(attribute).toContain("&quot;credential&quot;:&quot;\\&quot;>&lt;script>&quot;");
    expect(body).toBe(WEBRTC_RELAY_SOURCE);
  });
});
