import { escapeAttribute } from "../preview-embed/bootstrap.js";

/**
 * Tells WebRTC in a previewed page about ShipIt's relay (docs/352-preview-webrtc), so the app and
 * its media server need no setting for it. The app's own servers stay in the list.
 *
 * Keep it dependency-free: the serialized body runs outside the ShipIt bundle.
 */
function installShipItWebrtcRelay(): void {
  const Native = window.RTCPeerConnection as typeof RTCPeerConnection | undefined;
  if (typeof Native !== "function") return;
  let relay: RTCIceServer;
  try {
    const { port, hosts, username, credential } = JSON.parse(
      document.currentScript?.getAttribute("data-shipit-webrtc") ?? "",
    ) as { port: number; hosts: string[]; username: string; credential: string };
    const urls: string[] = [];
    for (const host of new Set([location.hostname, ...hosts])) {
      urls.push(`turn:${host}:${port}?transport=udp`, `turn:${host}:${port}?transport=tcp`);
    }
    relay = { urls, username, credential };
  } catch {
    return;
  }

  const withRelay = (config: RTCConfiguration | null | undefined): RTCConfiguration => {
    const own = [...(config?.iceServers ?? [])]
      // An app can hand back what getConfiguration() gave it.
      .filter((server) => server.username !== relay.username || server.credential !== relay.credential);
    return { ...config, iceServers: [...own, relay] };
  };

  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the connection as `this`
  const setConfiguration = Native.prototype.setConfiguration;
  Native.prototype.setConfiguration = function (this: RTCPeerConnection, config?: RTCConfiguration) {
    setConfiguration.call(this, withRelay(config));
  };
  // A proxy keeps static members, `instanceof` and subclassing as they are.
  const Wrapped = new Proxy(Native, {
    construct: (target, args: unknown[], newTarget): object =>
      Reflect.construct(target, [withRelay(args[0] as RTCConfiguration | undefined), ...args.slice(1)], newTarget) as object,
  });
  window.RTCPeerConnection = Wrapped;
  const legacy = window as unknown as { webkitRTCPeerConnection?: unknown };
  if (legacy.webkitRTCPeerConnection) legacy.webkitRTCPeerConnection = Wrapped;
}

export const WEBRTC_RELAY_MARKER = "data-shipit-webrtc";

// tsx keepNames inserts __name calls, but toString omits the module-level helper.
export const WEBRTC_RELAY_SOURCE =
  `(function(){var __name=function(value){return value};(${installShipItWebrtcRelay.toString()})()})();`;

export interface WebrtcRelayForPage {
  port: number;
  /** Names of this machine beside the page's own. */
  hosts: string[];
  username: string;
  credential: string;
}

/** The values ride as an attribute, so the body and its CSP hash stay constant (`buildEmbedResolverScript`). */
export function buildWebrtcRelayScript(relay: WebrtcRelayForPage): string {
  const attribute = escapeAttribute(JSON.stringify(relay));
  return `<script ${WEBRTC_RELAY_MARKER}="${attribute}">${WEBRTC_RELAY_SOURCE}</script>`;
}
