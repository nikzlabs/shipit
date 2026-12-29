import http from "node:http";
import { createHash } from "node:crypto";
import { pipeline, type Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { SessionContainerManager } from "./session-container.js";
import type { ServiceManager } from "./service-manager.js";
import type { SessionRunnerRegistry } from "./session-runner.js";
import {
  AGENT_INTERFACE_SDK_MARKER,
  AGENT_INTERFACE_SDK_SCRIPT,
} from "../shared/agent-interface-sdk/bootstrap.js";
import {
  EMBED_RESOLVER_MARKER,
  EMBED_RESOLVER_SOURCE,
  buildEmbedResolverScript,
} from "../shared/preview-embed/bootstrap.js";
import {
  WEBRTC_RELAY_MARKER,
  WEBRTC_RELAY_SOURCE,
  buildWebrtcRelayScript,
  type WebrtcRelayForPage,
} from "../shared/preview-webrtc/bootstrap.js";
import type { LogSource } from "../shared/types.js";
import { isRelayedRequest, RELAY_REFUSED } from "./mcp-relay-mark.js";
import { isTrustedRequestHost, readOriginPolicyFromEnv, type OriginPolicy } from "./api-origin-guard.js";
import { appendAgentLog } from "./log-emit.js";
import { markPreviewReachable } from "./preview-timing.js";

export function parsePreviewSubdomain(
  host: string | undefined,
): { sessionId: string; port: number } | null {
  if (!host) return null;
  const hostname = host.split(":")[0];
  const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})--(\d+)\./i.exec(hostname);
  if (!match) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { sessionId: match[1], port };
}

// Request separate renderers to avoid shared WebGL limits. Browsers may decline.
// Include on the first document (even a connecting page), on a trustworthy origin.
const ORIGIN_AGENT_CLUSTER = "origin-agent-cluster";

export function withOriginIsolation(
  headers: http.OutgoingHttpHeaders,
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  // Duplicate header values invalidate the isolation request.
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== ORIGIN_AGENT_CLUSTER) out[k] = v;
  }
  out[ORIGIN_AGENT_CLUSTER] = "?1";
  return out;
}

// Route loopback HMR URLs through the preview origin to reach the container.
const HMR_WS_PATCH = `<script>(function(){` +
  `var O=WebSocket;` +
  `window.WebSocket=function(u,p){` +
    `try{var a=new URL(u);` +
    `var own=(a.hostname==="localhost"||a.hostname==="127.0.0.1")&&a.host!==location.host;` +
    `if(own){a.hostname=location.hostname;a.port=location.port}` +
    // An https page may not open an insecure socket, and only ShipIt made this page an https one.
    `if(location.protocol==="https:"&&a.host===location.host&&/^(ws|http):$/.test(a.protocol)){` +
      `a.protocol="wss:";own=true}` +
    `if(own)u=a.toString()` +
    `}catch(e){}` +
    `return new O(u,p)};` +
  `window.WebSocket.prototype=O.prototype;` +
  `window.WebSocket.CONNECTING=0;window.WebSocket.OPEN=1;` +
  `window.WebSocket.CLOSING=2;window.WebSocket.CLOSED=3;` +
  // The parent uses this signal to detect auth-blocked frames.
  `if(window.parent!==window){` +
    `window.parent.postMessage({source:"shipit-preview",type:"loaded"},"*");` +
    // Legacy history traverses the joint tab history. Never fall back to it:
    // Navigation API entries keep traversal inside this frame.
    `var nav=window.navigation;` +
    `var swallow=function(){};` +
    // Warn once in devtools, without posting an app error that could trigger auto-fix.
    // Keep injected text ASCII for pages without a charset.
    `var warned=false;` +
    `var refuse=function(){if(warned)return;warned=true;try{console.warn(` +
      `"[ShipIt preview] Ignored a history traversal this preview cannot make on its own. "+` +
      `"The frame has no entry of its own to move to, so the platform would have traversed "+` +
      `"the ShipIt page instead, switching the user out of their session.")}catch(e5){}};` +
    `var travel=function(dir){` +
      `if(!nav){refuse();return}` +
      `if(dir==="back"?!nav.canGoBack:!nav.canGoForward){refuse();return}` +
      `var r=nav[dir]();` +
      `r.committed.catch(swallow);r.finished.catch(swallow)` +
    `};` +
    `var jump=function(d){` +
      // Match History.go's Web IDL long conversion, including overflow and BigInt rejection.
      `d=d|0;` +
      `if(!d){location.reload();return}` +
      `if(d===-1){travel("back");return}` +
      `if(d===1){travel("forward");return}` +
      // Count frame-local entries, not joint-history steps that include nested frames.
      `if(!nav||!nav.entries||!nav.traverseTo){refuse();return}` +
      `try{var es=nav.entries();var ce=nav.currentEntry;` +
        `if(!es||!ce){refuse();return}` +
        `var t=es[ce.index+d];if(!t){refuse();return}` +
        `var r=nav.traverseTo(t.key);` +
        `r.committed.catch(swallow);r.finished.catch(swallow)` +
      `}catch(e3){}` +
    `};` +
    // Patch the prototype to cover direct prototype calls and later router wrappers.
    `try{var hp=(window.History&&window.History.prototype)||history;` +
      `hp.back=function(){travel("back")};` +
      `hp.forward=function(){travel("forward")};` +
      `hp.go=function(d){jump(d)};` +
      // App back-button guards also need the frame-local length.
      `if(nav&&nav.entries)Object.defineProperty(hp,"length",{configurable:true,` +
        `get:function(){try{return nav.entries().length}catch(e6){return 1}}})` +
    `}catch(e4){}` +
    `var fire=function(C,n,i){try{window.dispatchEvent(new C(n,i))}catch(e2){}};` +
    // Same-path pointers update page state without reloading the app.
    `var go=function(u){try{` +
      `if(typeof u!=="string")return;` +
      `var c=new URL(location.href);var t=new URL(u,c);` +
      `if(t.origin!==c.origin||t.href===c.href)return;` +
      `if(t.pathname===c.pathname){` +
        `if(t.search===c.search&&t.hash){location.hash=t.hash;return}` +
        `history.pushState(history.state,"",t.href);` +
        // Query changes notify routers; pages that read the query only at load will not update.
        `if(t.search!==c.search)fire(PopStateEvent,"popstate",{state:history.state});` +
        `if(t.hash!==c.hash)fire(HashChangeEvent,"hashchange",{oldURL:c.href,newURL:t.href});` +
        `return` +
      `}` +
      // Do not fall back after rejection: the app may have cancelled navigation.
      `if(nav&&nav.navigate){var r=nav.navigate(t.href);` +
        `r.committed.catch(swallow);r.finished.catch(swallow);return}` +
      `location.assign(t.href)` +
    `}catch(e){}};` +
    `window.addEventListener("message",function(e){` +
      `var d=e.data;if(!d||d.source!=="shipit-toolbar")return;` +
      `if(e.source!==window.parent)return;` +
      `if(d.type==="back")travel("back");` +
      `else if(d.type==="forward")travel("forward");` +
      `else if(d.type==="navigate")go(d.url);` +
      // Reassigning the iframe src would lose its current client-side route.
      `else if(d.type==="reload")location.reload()` +
    `});` +
    `var rp=function(){try{window.parent.postMessage({source:"shipit-preview",` +
      `type:"path",path:location.pathname+location.search+location.hash,` +
      `canGoBack:nav?nav.canGoBack:false},"*")}catch(e){}};` +
    `rp();` +
    `var wrap=function(n){var o=history[n];if(typeof o!=="function")return;` +
      `history[n]=function(){var r=o.apply(this,arguments);rp();return r}};` +
    `wrap("pushState");wrap("replaceState");` +
    `window.addEventListener("popstate",rp);` +
    `window.addEventListener("hashchange",rp);` +
    // Direct Navigation API calls bypass the History wrappers.
    `if(nav)nav.addEventListener("currententrychange",rp);` +
    // Focus arriving with no gesture in this frame was taken by page script;
    // the parent hands it back so the user's typing stays in ShipIt.
    `var g=0;var mark=function(){g=Date.now()};` +
    `["pointerdown","pointerup","mousedown","touchstart","touchend","keydown"].forEach(function(t){` +
      `window.addEventListener(t,mark,true)});` +
    `window.addEventListener("blur",function(){g=0});` +
    `window.addEventListener("focus",function(){if(Date.now()-g<500)return;` +
      `try{window.parent.postMessage({source:"shipit-preview",type:"focus_taken"},"*")}catch(e7){}});` +
    // Say what the page asks for, so ShipIt can ask the user; the call itself runs unchanged.
    // Read data properties only: running the page's getters here would change what the call sees.
    `try{var md=window.MediaDevices&&window.MediaDevices.prototype;` +
      `var tell=function(n,kinds){var o=md[n];if(typeof o!=="function")return;` +
        `md[n]=function(c){try{var k=kinds(c);if(k.length)window.parent.postMessage(` +
          `{source:"shipit-preview",type:"media_request",kinds:k},"*")}catch(e8){}` +
          `return o.apply(this,arguments)}};` +
      `var has=function(c,n){var d=c&&Object.getOwnPropertyDescriptor(c,n);return !!(d&&d.value)};` +
      `if(md){tell("getUserMedia",function(c){var k=[];if(has(c,"video"))k.push("camera");` +
        `if(has(c,"audio"))k.push("microphone");return k});` +
        `tell("getDisplayMedia",function(){return ["screenCapture"]})}` +
    `}catch(e9){}` +
  `}` +
  `})()</script>`;

const BEFORE_HEAD = [/<!doctype[^>]*>/iy, startTag("html"), startTag("head")];
// UTF-8's, read as latin1.
const BYTE_ORDER_MARK = /\u00EF\u00BB\u00BF/y;
// Not \s, which also takes the byte 0xA0: a part of a character in some charsets.
const COMMENTS_AND_SPACE = /(?:[ \t\n\f\r]+|<!--(?:-?>|[^]*?--!?>)|<\?[^>]*>)*/y;

function startTag(name: string): RegExp {
  return new RegExp(`<${name}(?=[\\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>`, "iy");
}

/**
 * Where the head's content starts. Each part counts only in its place at the start of the document: a
 * `<head>` further on can be text in a script. The browser opens a missing head at the first script.
 * Never before the doctype, which would put the page in quirks mode.
 */
function endOfHeadStart(html: string): number {
  let at = 0;
  const take = (pattern: RegExp): void => {
    pattern.lastIndex = at;
    if (pattern.test(html)) at = pattern.lastIndex;
  };
  take(BYTE_ORDER_MARK);
  for (const part of BEFORE_HEAD) {
    take(COMMENTS_AND_SPACE);
    take(part);
  }
  return at;
}

/**
 * `servicePorts` is the session's declared service→port map, which turns
 * `shipit-preview://<service>/<path>` into a real URL inside the page
 * (docs/313-embedded-preview-services). Omitted — or empty — and the resolver is
 * not injected: with nothing to resolve against it could only warn.
 */
export function injectPreviewBootstrap(
  html: string,
  servicePorts?: Record<string, number>,
  webrtc?: WebrtcRelayForPage,
): string {
  let scripts = html.includes(AGENT_INTERFACE_SDK_MARKER)
    ? HMR_WS_PATCH
    : HMR_WS_PATCH + AGENT_INTERFACE_SDK_SCRIPT;
  if (servicePorts && Object.keys(servicePorts).length > 0 && !html.includes(EMBED_RESOLVER_MARKER)) {
    scripts += buildEmbedResolverScript(servicePorts);
  }
  if (webrtc && !html.includes(WEBRTC_RELAY_MARKER)) scripts += buildWebrtcRelayScript(webrtc);
  const insertAt = endOfHeadStart(html);
  return html.slice(0, insertAt) + scripts + html.slice(insertAt);
}

function scriptBody(script: string): string {
  return script.replace(/^<script[^>]*>/, "").replace(/<\/script>$/, "");
}

// The embed resolver's map and the relay's values ride as attributes, so each BODY is
// constant and hashes once here — see `buildEmbedResolverScript`.
const INJECTED_SCRIPT_HASHES = [
  scriptBody(HMR_WS_PATCH),
  scriptBody(AGENT_INTERFACE_SDK_SCRIPT),
  EMBED_RESOLVER_SOURCE,
].map(scriptHash);
const WEBRTC_RELAY_HASH = scriptHash(WEBRTC_RELAY_SOURCE);

function scriptHash(body: string): string {
  return `'sha256-${createHash("sha256").update(body).digest("base64")}'`;
}

/** A nonce, a hash or 'strict-dynamic' makes the browser ignore 'unsafe-inline'. */
function inlineScriptsRun(sources: string[]): boolean {
  const lower = sources.map((source) => source.toLowerCase());
  return lower.includes("'unsafe-inline'")
    && !lower.some((source) => /^'(?:(?:nonce|sha256|sha384|sha512)-[\w+/-]+={0,2}|strict-dynamic)'$/.test(source));
}

export function allowPreviewBootstrapInCsp(csp: string, opts: { webrtc?: boolean } = {}): string {
  const hashes = opts.webrtc ? [...INJECTED_SCRIPT_HASHES, WEBRTC_RELAY_HASH] : INJECTED_SCRIPT_HASHES;
  return csp.split(",").map((policy) => {
    const directives = policy.split(";").map((part) => part.trim()).filter(Boolean);
    const find = (name: string) => directives.findIndex((part) => part.split(/\s+/)[0].toLowerCase() === name);
    const allow = (index: number) => {
      const [name, ...sources] = directives[index].split(/\s+/);
      if (inlineScriptsRun(sources)) return;
      const kept = sources.filter((source) => source.toLowerCase() !== "'none'");
      directives[index] = [name, ...new Set([...kept, ...hashes])].join(" ");
    };
    const scriptSrc = find("script-src");
    const defaultSrc = find("default-src");
    if (scriptSrc !== -1) {
      allow(scriptSrc);
    } else if (defaultSrc !== -1) {
      // Scripts fall back to default-src, so a script-src of their own must keep its sources.
      const sources = directives[defaultSrc].split(/\s+/).slice(1);
      if (!inlineScriptsRun(sources)) allow(directives.push(["script-src", ...sources].join(" ")) - 1);
    }
    // An explicit script-src-elem, not script-src, governs inline <script> elements.
    const scriptSrcElem = find("script-src-elem");
    if (scriptSrcElem !== -1) allow(scriptSrcElem);
    return directives.join("; ");
  }).join(", ");
}

/**
 * Whether a page may carry the session's relay password (docs/352-preview-webrtc). The proxy
 * answers to any name, so another website could point one of its own here and read the page as
 * its own; and a dev server can let every origin read its pages. A document the user opens
 * sends no Origin. Without the preview label a registered name can be left with one word
 * (`<label>.com`), which the API guard takes for a local name.
 */
export function mayCarryRelayPassword(headers: http.IncomingHttpHeaders, policy: OriginPolicy): boolean {
  const ownName = headers.host?.replace(/^[^.]*\./, "").toLowerCase();
  if (headers.origin !== undefined || !ownName) return false;
  const name = ownName.replace(/:\d+$/, "").replace(/\.$/, "");
  return (name === "localhost" || name.includes(".")) && isTrustedRequestHost(ownName, policy);
}

/** Loopback Host passes dev-server checks; forwarded headers retain the public URL. */
export function buildUpstreamHeaders(
  headers: http.IncomingHttpHeaders,
  targetPort: number,
): http.IncomingHttpHeaders {
  const browserHost = headers["x-forwarded-host"] ?? headers.host;
  const proto = headers["x-forwarded-proto"] ?? "http";

  const out: http.IncomingHttpHeaders = {
    ...headers,
    host: `localhost:${targetPort}`,
    "x-forwarded-proto": proto,
  };
  if (browserHost !== undefined) {
    out["x-forwarded-host"] = browserHost;
  }
  return out;
}

interface PreviewErrorReporter {
  (sessionId: string, port: number, message: string, upgrade: boolean): void;
  success(sessionId: string, port: number): void;
}

function limitConnectTime(proxyReq: http.ClientRequest, limitMs: number): void {
  proxyReq.on("socket", (socket) => {
    if (!socket.connecting) return;
    const timer = setTimeout(() => {
      socket.destroy(Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" }));
    }, limitMs);
    timer.unref?.();
    const clear = () => clearTimeout(timer);
    socket.once("connect", clear);
    socket.once("close", clear);
    socket.once("error", clear);
  });
}

/** Leave the response untouched on connect failure so the caller can retry. */
function proxyHttpAttempt(
  containerIp: string,
  targetPort: number,
  targetPath: string,
  method: string,
  headers: http.IncomingHttpHeaders,
  rawReq: http.IncomingMessage,
  rawRes: http.ServerResponse,
  hasBody: boolean,
  servicePorts: Record<string, number>,
  webrtc: { relay?: WebrtcRelayForPage } | undefined,
  onUnreachable: (err: NodeJS.ErrnoException) => void,
  onSuccess?: () => void,
): http.ClientRequest {
  // Bootstrap injection needs uncompressed HTML.
  const fwdHeaders = buildUpstreamHeaders(headers, targetPort);
  delete fwdHeaders["accept-encoding"];
  if (webrtc && wantsHtmlDocument(method, headers)) {
    // The app would answer "not modified" for a page whose relay values have changed.
    delete fwdHeaders["if-none-match"];
    delete fwdHeaders["if-modified-since"];
  }

  // One reset can reach both the request and its response.
  let failed = false;
  const fail = (err: NodeJS.ErrnoException): void => {
    if (failed || rawRes.writableEnded) return;
    failed = true;
    if (rawRes.headersSent) rawRes.destroy();
    else onUnreachable(err);
  };

  const proxyReq = http.request(
    {
      hostname: containerIp,
      port: targetPort,
      path: targetPath,
      method,
      headers: fwdHeaders,
    },
    (proxyRes) => {
      // `pipeline` throws on a destroyed target.
      if (rawRes.destroyed) {
        proxyRes.destroy();
        return;
      }

      const ct = proxyRes.headers["content-type"] || "";
      const isHtml = method === "GET" && ct.includes("text/html");

      if (isHtml) {
        const chunks: Buffer[] = [];
        proxyRes.on("data", (chunk: Buffer) => chunks.push(chunk));
        proxyRes.on("end", () => {
          onSuccess?.();
          // Latin1 keeps every byte in any charset, and the injected scripts are ASCII.
          const html = Buffer.from(
            injectPreviewBootstrap(Buffer.concat(chunks).toString("latin1"), servicePorts, webrtc?.relay),
            "latin1",
          );
          const outHeaders = { ...proxyRes.headers };
          if (webrtc) {
            outHeaders.vary = [outHeaders.vary, "Origin"].filter(Boolean).join(", ");
            // No cache may give the page with the password to a request that may not have it.
            if (webrtc.relay) outHeaders["cache-control"] = "no-store";
          }
          const csp = outHeaders["content-security-policy"];
          const allowed = { webrtc: webrtc?.relay !== undefined };
          if (typeof csp === "string") {
            outHeaders["content-security-policy"] = allowPreviewBootstrapInCsp(csp, allowed);
          } else if (Array.isArray(csp)) {
            outHeaders["content-security-policy"] = csp.map((policy) => allowPreviewBootstrapInCsp(policy, allowed));
          }
          delete outHeaders["content-encoding"];
          delete outHeaders["transfer-encoding"];
          outHeaders["content-length"] = String(html.length);
          rawRes.writeHead(proxyRes.statusCode ?? 200, withOriginIsolation(outHeaders));
          rawRes.end(html);
        });
        // The server died before the end of the page; nothing of it was sent yet.
        proxyRes.on("error", fail);
      } else {
        onSuccess?.();
        rawRes.writeHead(proxyRes.statusCode ?? 502, withOriginIsolation(proxyRes.headers));
        // Closes the browser's side too when the server dies, so a cut response reads as a failed load.
        pipeline(proxyRes, rawRes, () => {});
      }
    },
  );

  limitConnectTime(proxyReq, PREVIEW_CONNECT_TIMEOUT_MS);

  proxyReq.on("error", fail);

  if (hasBody) rawReq.pipe(proxyReq);
  else proxyReq.end();
  return proxyReq;
}

// Keep the initial blank wait below the frame's 5s auth timeout; longer boots use the page.
const PREVIEW_CONNECT_RETRY_MS = 1_000;

// Bound dropped SYNs, not slow responses from a dev server compiling a route.
const PREVIEW_CONNECT_TIMEOUT_MS = 3_000;

// Chrome opens WebSockets to one address one at a time, so an unanswered upgrade
// blocks every other one. Keep this above a dev server's busiest moment: Vite's
// client stops trying when a page's first handshakes fail.
const PREVIEW_UPGRADE_ANSWER_TIMEOUT_MS = 10_000;

// Time for the service to read what is still on its way, and to close its own side.
const PREVIEW_UPGRADE_CLOSE_TIMEOUT_MS = 10_000;

const PREVIEW_CONNECT_RETRY_STEP_MS = 250;

const CONNECTING_PAGE_POLL_MS = 1_000;

const CONNECTING_PAGE_DETAIL_MS = 30_000;

const CONNECT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
]);

// A streamed body is consumed on the first attempt and cannot be replayed.
export function isRetryablePreviewRequest(
  method: string,
  headers: http.IncomingHttpHeaders,
): boolean {
  const m = method.toUpperCase();
  if (m !== "GET" && m !== "HEAD") return false;
  return headers["content-length"] === undefined && headers["transfer-encoding"] === undefined;
}

export function wantsHtmlDocument(
  method: string,
  headers: http.IncomingHttpHeaders,
): boolean {
  if (method.toUpperCase() !== "GET") return false;
  const accept = headers.accept;
  return typeof accept === "string" && accept.includes("text/html");
}

function toScriptLiteral(value: string): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/** Carries the newest reason to a connecting page that is already open. */
const CONNECT_ERROR_HEADER = "x-shipit-connect-error";

// Poll before reloading to avoid flashing the page throughout a slow boot.
export function buildConnectingPage(port: number, lastError: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connecting to the dev server</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
         background: Canvas; color: CanvasText; }
  .box { text-align: center; max-width: 30rem; padding: 1.5rem; }
  .spinner { width: 20px; height: 20px; margin: 0 auto 0.9rem; border-radius: 50%;
             border: 2px solid currentColor; border-right-color: transparent;
             opacity: 0.5; animation: spin 0.7s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
  .detail { margin-top: 0.75rem; font-size: 12px; opacity: 0.65; word-break: break-word; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
</style>
</head>
<body>
<div class="box">
  <div class="spinner"></div>
  <p>Connecting to the dev server on port <code>${port}</code>&hellip;</p>
  <p class="detail" id="shipit-connect-detail" hidden></p>
</div>
<script>
(function () {
  var started = Date.now();
  var detail = document.getElementById("shipit-connect-detail");
  var lastError = ${toScriptLiteral(lastError)};
  function schedule() {
    if (Date.now() - started > ${CONNECTING_PAGE_DETAIL_MS}) {
      detail.textContent = "The dev server has not answered yet. Last error: " + lastError;
      detail.hidden = false;
    }
    setTimeout(tick, ${CONNECTING_PAGE_POLL_MS});
  }
  function tick() {
    fetch(location.href, { cache: "no-store", headers: { accept: "text/html" } })
      .then(function (res) {
        // 503 is this page again — still unreachable. Anything else is the app.
        if (res.status !== 503) { location.reload(); return; }
        var newest = res.headers.get("${CONNECT_ERROR_HEADER}");
        if (newest) lastError = decodeURIComponent(newest);
        schedule();
      })
      .catch(schedule);
  }
  schedule();
})();
</script>
</body>
</html>
`;
}

interface UpgradeLimits {
  connectMs: number;
  /** From the request to the end of the handshake, refusal body included. */
  answerMs: number;
  /** From the end of the browser's side of an open socket to the end of both. */
  closeMs: number;
}

const UPGRADE_LIMITS: UpgradeLimits = {
  connectMs: PREVIEW_CONNECT_TIMEOUT_MS,
  answerMs: PREVIEW_UPGRADE_ANSWER_TIMEOUT_MS,
  closeMs: PREVIEW_UPGRADE_CLOSE_TIMEOUT_MS,
};

function responseHead(res: http.IncomingMessage, skip?: ReadonlySet<string>): string {
  let head = `HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\n`;
  const raw = res.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) {
    if (!skip?.has(raw[i].toLowerCase())) head += `${raw[i]}: ${raw[i + 1]}\r\n`;
  }
  return head;
}

// Node has already decoded the body's framing, and the socket ends after it.
const REFUSAL_SKIPPED_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding"]);

function refuseUpgrade(socket: Duplex, error: string): void {
  const body = JSON.stringify({ error });
  socket.on("error", () => { socket.destroy(); });
  socket.end(
    "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: application/json\r\n"
    + `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    () => { socket.destroy(); },
  );
}

function proxyWebSocket(
  containerIp: string,
  targetPort: number,
  targetPath: string,
  headers: http.IncomingHttpHeaders,
  socket: Duplex,
  head: Buffer,
  limits: UpgradeLimits,
  onError?: (message: string) => void,
  onSuccess?: () => void,
): void {
  const proxyReq = http.request({
    hostname: containerIp,
    port: targetPort,
    path: targetPath,
    method: "GET",
    headers: buildUpstreamHeaders(headers, targetPort),
  });

  limitConnectTime(proxyReq, limits.connectMs);

  let settled = false;
  const end = () => {
    settled = true;
    clearTimeout(answerTimer);
    proxyReq.destroy();
    socket.destroy();
  };
  const fail = (message: string) => {
    if (!settled) onError?.(message);
    end();
  };
  const answerTimer = setTimeout(() => fail("no answer to the upgrade"), limits.answerMs);
  answerTimer.unref?.();

  // The HTTP server hands the socket over with no listeners: without these, a
  // browser that leaves is not noticed, and one that resets throws.
  socket.on("error", end);
  socket.on("end", end);
  socket.on("close", end);

  proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
    settled = true;
    clearTimeout(answerTimer);
    socket.off("error", end);
    socket.off("end", end);
    socket.off("close", end);
    if (onSuccess) onSuccess();
    // Preserve the handshake's accept header and negotiated subprotocols.
    socket.write(`${responseHead(proxyRes)}\r\n`, "latin1");
    if (proxyHead.length > 0) socket.write(proxyHead);
    if (head.length > 0) proxySocket.write(head);
    proxySocket.pipe(socket);
    socket.pipe(proxySocket);

    proxySocket.on("error", () => socket.destroy());
    socket.on("error", () => proxySocket.destroy());
    proxySocket.on("close", () => socket.destroy());
    socket.on("close", () => proxySocket.destroy());
    // The pipe only half-closes the service's side, which a service can leave open for good.
    socket.on("end", () => {
      const closeTimer = setTimeout(() => socket.destroy(), limits.closeMs);
      closeTimer.unref?.();
      socket.on("close", () => clearTimeout(closeTimer));
    });
  });

  proxyReq.on("response", (proxyRes) => {
    // `pipeline` throws on a destroyed target, and "close" comes later than `destroyed`.
    if (socket.destroyed) {
      end();
      return;
    }
    settled = true;
    // A refusal is a failed upgrade, even though the service answered.
    onError?.(`upgrade refused: ${proxyRes.statusCode} ${proxyRes.statusMessage}`);
    socket.write(`${responseHead(proxyRes, REFUSAL_SKIPPED_HEADERS)}Connection: close\r\n\r\n`, "latin1");
    pipeline(proxyRes, socket, end);
  });

  proxyReq.on("error", (err) => fail(err.message));

  proxyReq.end();
}

const PREVIEW_ERROR_THROTTLE_MS = 5_000;

const PREVIEW_ERROR_GRACE_MS = 2_000;

/** HTTP and HMR share a streak key; successful HTTP can hide failed HMR. */
export function createPreviewErrorReporter(
  runnerRegistry: SessionRunnerRegistry | undefined,
  opts: {
    now?: () => number;
    throttleMs?: number;
    graceMs?: number;
    /** Required in production to retain logs across reloads. */
    broadcastLog?: (sessionId: string, source: LogSource, text: string) => void;
  } = {},
): PreviewErrorReporter {
  const lastEmitAt = new Map<string, number>();
  const streakStartAt = new Map<string, number>();
  const now = opts.now ?? (() => Date.now());
  const throttleMs = opts.throttleMs ?? PREVIEW_ERROR_THROTTLE_MS;
  const graceMs = opts.graceMs ?? PREVIEW_ERROR_GRACE_MS;
  const broadcastLog = opts.broadcastLog;

  const report = ((sessionId, port, message, upgrade) => {
    if (!runnerRegistry) return;
    const runner = runnerRegistry.get(sessionId);
    if (!runner) return;
    const key = `${sessionId}:${port}`;
    const t = now();

    const streakStart = streakStartAt.get(key);
    if (streakStart === undefined) {
      streakStartAt.set(key, t);
      return;
    }
    if (t - streakStart < graceMs) return;

    const last = lastEmitAt.get(key) ?? 0;
    if (t - last < throttleMs) return;
    lastEmitAt.set(key, t);
    const human = upgrade
      ? `Preview HMR unreachable on port ${port} (${message})`
      : `Preview unreachable on port ${port} (${message})`;
    appendAgentLog(broadcastLog, sessionId, runner, "preview", human);
  }) as PreviewErrorReporter;

  report.success = (sessionId, port) => {
    streakStartAt.delete(`${sessionId}:${port}`);
    markPreviewReachable(sessionId, port);
  };

  return report;
}

export function registerPreviewProxy(
  app: FastifyInstance,
  opts: {
    containerManager: SessionContainerManager;
    serviceManagers: Map<string, ServiceManager>;
    runnerRegistry?: SessionRunnerRegistry;
    connectRetryMs?: number;
    upgradeLimits?: UpgradeLimits;
    broadcastLog?: (sessionId: string, source: LogSource, text: string) => void;
    webrtcRelay?: { forPage(sessionId: string): WebrtcRelayForPage | undefined };
    /** Why a caller may not open a session's preview; the API guard's hook covers only HTTP. */
    upgradeRefusal: (remoteAddress: string | undefined, sessionId: string) => Promise<string | undefined>;
  },
): void {
  const { containerManager, serviceManagers, runnerRegistry } = opts;
  const originPolicy = readOriginPolicyFromEnv();
  const connectRetryMs = opts.connectRetryMs ?? PREVIEW_CONNECT_RETRY_MS;

  const reportError = createPreviewErrorReporter(runnerRegistry, {
    ...(opts.broadcastLog ? { broadcastLog: opts.broadcastLog } : {}),
  });

  /**
   * The declared service→port map the embed resolver resolves names against
   * (docs/313-embedded-preview-services). Declared, not running: a port comes
   * from the compose file, so a stopped service resolves to the same address it
   * will answer on once it is started (req 5).
   */
  function servicePortsFor(sessionId: string): Record<string, number> {
    const ports: Record<string, number> = {};
    for (const svc of serviceManagers.get(sessionId)?.getServices() ?? []) {
      if (typeof svc.port === "number") ports[svc.name] = svc.port;
    }
    return ports;
  }

  function webrtcFor(
    sessionId: string,
    headers: http.IncomingHttpHeaders,
  ): { relay?: WebrtcRelayForPage } | undefined {
    const relay = opts.webrtcRelay?.forPage(sessionId);
    if (!relay) return undefined;
    return mayCarryRelayPassword(headers, originPolicy) ? { relay } : {};
  }

  function resolveTarget(sessionId: string, port: number): { ip: string; port: number } | null {
    const mgr = serviceManagers.get(sessionId);
    const target = mgr?.resolvePreviewTarget(port);
    if (target) return { ip: target.containerIp, port: target.port };
    const sc = containerManager.get(sessionId);
    return sc?.containerIp ? { ip: sc.containerIp, port } : null;
  }

  // Without a service on the port, the address tried was the agent container's: name the real cause.
  // Not `startError` itself: it can quote the Compose file, and the preview's origin can read this page.
  function connectFailureReason(sessionId: string, port: number, message: string): string {
    const mgr = serviceManagers.get(sessionId);
    if (!mgr?.startError || mgr.resolvePreviewTarget(port)) return message;
    return "ShipIt could not start the Compose services. The Preview pane in ShipIt shows the reason.";
  }

  function proxyPreviewRequest(
    sessionId: string,
    originPort: number,
    rawReq: http.IncomingMessage,
    rawRes: http.ServerResponse,
    url: string,
    method: string,
    headers: http.IncomingHttpHeaders,
  ): void {
    const canRetry = isRetryablePreviewRequest(method, headers);
    const deadline = Date.now() + connectRetryMs;
    // The browser can leave while an earlier hook waits, and then "close" has already fired.
    let abandoned = rawRes.destroyed;
    let inFlight: http.ClientRequest | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    rawRes.on("close", () => {
      abandoned = true;
      if (retryTimer) clearTimeout(retryTimer);
      // Normal completion also closes the response; destroy only on abandonment.
      if (!rawRes.writableEnded && inFlight && !inFlight.destroyed) inFlight.destroy();
    });

    function attempt(): void {
      if (abandoned) return;
      // The container address may change between attempts.
      const target = resolveTarget(sessionId, originPort);
      if (!target) {
        giveUpOrRetry("Session container not found", true);
        return;
      }
      inFlight = proxyHttpAttempt(
        target.ip,
        target.port,
        url,
        method,
        headers,
        rawReq,
        rawRes,
        !canRetry,
        servicePortsFor(sessionId),
        webrtcFor(sessionId, headers),
        (err) => giveUpOrRetry(err.message, CONNECT_ERROR_CODES.has(err.code ?? "")),
        () => reportError.success(sessionId, originPort),
      );
    }

    function giveUpOrRetry(message: string, transient: boolean): void {
      if (abandoned) return;
      if (canRetry && transient && Date.now() < deadline) {
        retryTimer = setTimeout(attempt, PREVIEW_CONNECT_RETRY_STEP_MS);
        retryTimer.unref?.();
        return;
      }
      if (rawRes.headersSent) {
        rawRes.end();
        return;
      }
      // Report only exhausted requests, using the browser-facing port.
      const reason = connectFailureReason(sessionId, originPort, message);
      reportError(sessionId, originPort, reason, false);
      if (wantsHtmlDocument(method, headers)) {
        const body = injectPreviewBootstrap(buildConnectingPage(originPort, reason));
        rawRes.writeHead(503, withOriginIsolation({
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Length": String(Buffer.byteLength(body)),
          [CONNECT_ERROR_HEADER]: encodeURIComponent(reason),
        }));
        rawRes.end(body);
        return;
      }
      rawRes.writeHead(502, withOriginIsolation({ "Content-Type": "application/json" }));
      rawRes.end(JSON.stringify({ error: "Container preview unreachable" }));
    }

    attempt();
  }

  app.addHook("onRequest", (request, reply, done) => {
    const parsed = parsePreviewSubdomain(request.headers.host);
    if (!parsed) {
      done();
      return;
    }

    const { sessionId, port: originPort } = parsed;
    reply.hijack();
    proxyPreviewRequest(
      sessionId,
      originPort,
      request.raw,
      reply.raw,
      request.url,
      request.method,
      request.headers,
    );
    done();
  });

  async function proxyPreviewUpgrade(
    sessionId: string,
    originPort: number,
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    // The socket comes with no listeners, and a reset during the lookup would throw.
    const leave = () => { socket.destroy(); };
    socket.on("error", leave);
    socket.on("end", leave);
    const refusal = await opts.upgradeRefusal(req.socket.remoteAddress, sessionId);
    if (socket.destroyed) return;
    socket.off("error", leave);
    socket.off("end", leave);
    if (refusal !== undefined) {
      refuseUpgrade(socket, refusal);
      return;
    }

    const target = resolveTarget(sessionId, originPort);
    if (!target) {
      reportError(sessionId, originPort, "Container not found for HMR upgrade", true);
      socket.destroy();
      return;
    }
    proxyWebSocket(
      target.ip,
      target.port,
      req.url || "/",
      req.headers,
      socket,
      head,
      opts.upgradeLimits ?? UPGRADE_LIMITS,
      (msg) => reportError(sessionId, originPort, msg, true),
      () => reportError.success(sessionId, originPort),
    );
  }

  // Intercept upgrades before Fastify destroys unmatched preview sockets.
  const originalUpgradeListeners = [
    ...app.server.listeners("upgrade"),
  ] as ((...args: unknown[]) => void)[];
  app.server.removeAllListeners("upgrade");

  app.server.on(
    "upgrade",
    (
      req: http.IncomingMessage,
      socket: Duplex,
      head: Buffer,
    ) => {
      const subdomainParsed = parsePreviewSubdomain(req.headers.host);
      if (subdomainParsed) {
        // Fastify's hooks do not see this upgrade.
        if (isRelayedRequest(req.url, req.headers)) {
          refuseUpgrade(socket, RELAY_REFUSED);
          return;
        }
        const { sessionId, port: originPort } = subdomainParsed;
        proxyPreviewUpgrade(sessionId, originPort, req, socket, head).catch((err: unknown) => {
          console.error("[preview-proxy] upgrade failed:", err);
          socket.destroy();
        });
        return;
      }

      for (const listener of originalUpgradeListeners) {
        listener.call(app.server, req, socket, head);
      }
    },
  );
}
